import { describe, it, expect } from 'vitest';
import { makeApp, login } from './helpers.js';
import { Scheduler } from '../src/scheduler.js';
import { openDb } from '../src/db.js';
import { hashPassword, verifyPassword } from '../src/password.js';
import { LoginLimiter } from '../src/auth.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('пароль', () => {
  it('хеш проверяется и не равен паролю', async () => {
    const h = await hashPassword('secret-password-1');
    expect(h).not.toContain('secret-password-1');
    expect(await verifyPassword('secret-password-1', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });
});

describe('доступ', () => {
  it('health открыт, остальное закрыто', async () => {
    const { app } = await makeApp();
    expect((await app.inject('/api/health')).statusCode).toBe(200);
    expect((await app.inject('/api/settings')).statusCode).toBe(401);
    expect((await app.inject('/api/system/jobs')).statusCode).toBe(401);
  });
  it('вход выдаёт httpOnly strict cookie и открывает API', async () => {
    const { app } = await makeApp();
    const { res, cookie } = await login(app);
    expect(res.statusCode).toBe(200);
    const c = res.cookies[0]!;
    expect(c.httpOnly).toBe(true);
    expect(String(c.sameSite).toLowerCase()).toBe('strict');
    expect((await app.inject({ url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
  });
  it('неверный пароль отклоняется, после 5 попыток блок 429', async () => {
    const { app } = await makeApp();
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'nope' } });
      expect(r.statusCode).toBe(401);
    }
    const blocked = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'nope' } });
    expect(blocked.statusCode).toBe(429);
    const { res } = await login(app); // даже верный пароль заблокирован
    expect(res.statusCode).toBe(429);
  });
  it('выход уничтожает сессию', async () => {
    const { app } = await makeApp();
    const { cookie } = await login(app);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect((await app.inject({ url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(401);
  });
  it('production: чужой Origin отклоняется', async () => {
    const { app } = await makeApp({ NODE_ENV: 'production', PUBLIC_URL: 'https://leads.example.com' });
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: 'https://evil.example' }, payload: { password: 'x' } });
    expect(r.statusCode).toBe(403);
  });
  it('заголовки безопасности', async () => {
    const { app } = await makeApp();
    const r = await app.inject('/api/health');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe('настройки', () => {
  it('значения по умолчанию безопасные', async () => {
    const { app } = await makeApp();
    const { cookie } = await login(app);
    const s = (await app.inject({ url: '/api/settings', headers: { cookie } })).json();
    expect(s.budget.monthlyEurCap).toBe(15);
    expect(s.senderName).toBe('Aleksejs Berkmans');
    expect(s.defaultLanguage).toBe('lv');
  });
  it('обновляет и валидирует', async () => {
    const { app } = await makeApp();
    const { cookie } = await login(app);
    const ok = await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: { portfolioUrl: 'https://folio.example', push: { leadScoreThreshold: 80, quietFrom: '23:00', quietTo: '07:30', digestAt: '10:00', adsEnabled: true } } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().push.leadScoreThreshold).toBe(80);
    const again = (await app.inject({ url: '/api/settings', headers: { cookie } })).json();
    expect(again.portfolioUrl).toBe('https://folio.example');
    const bad = await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: { push: { leadScoreThreshold: 500 } } });
    expect(bad.statusCode).toBe(400);
  });
});

describe('планировщик', () => {
  const log = { info() {}, error() {} };
  it('выполняет созревшие задачи и переносит срок', async () => {
    const db = openDb(':memory:');
    let t = new Date('2026-01-01T00:00:00Z');
    const s = new Scheduler(db, log, () => t);
    let n = 0;
    s.register({ name: 'a', intervalSeconds: 60, run: () => void n++ });
    expect(await s.tick()).toEqual([]);
    t = new Date('2026-01-01T00:00:10Z');
    expect(await s.tick()).toEqual(['a']);
    expect(n).toBe(1);
    expect(await s.tick()).toEqual([]);
    t = new Date('2026-01-01T00:01:20Z');
    expect(await s.tick()).toEqual(['a']);
  });
  it('ошибка задачи не ломает остальные и сохраняется', async () => {
    const db = openDb(':memory:');
    let t = new Date('2026-01-01T00:00:00Z');
    const s = new Scheduler(db, log, () => t);
    let ok = 0;
    s.register({ name: 'bad', intervalSeconds: 60, run: () => { throw new Error('boom'); } });
    s.register({ name: 'good', intervalSeconds: 60, run: () => void ok++ });
    t = new Date('2026-01-01T00:00:10Z');
    await s.tick();
    expect(ok).toBe(1);
    const rows = s.list() as { name: string; last_status: string; last_error: string | null }[];
    expect(rows.find((r) => r.name === 'bad')).toMatchObject({ last_status: 'error', last_error: 'boom' });
  });
  it('переживает перезапуск: состояние берётся из файла БД, без догоняющих запусков', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-'));
    const file = path.join(dir, 'x.db');
    let t = new Date('2026-01-01T00:00:00Z');
    let db = openDb(file);
    let s = new Scheduler(db, log, () => t);
    let n = 0;
    s.register({ name: 'j', intervalSeconds: 60, run: () => void n++ });
    t = new Date('2026-01-01T00:00:10Z');
    await s.tick();
    db.prepare('UPDATE jobs SET running = 1').run(); // имитация падения посреди задачи
    db.close();
    t = new Date('2026-01-01T05:00:00Z'); // компьютер был выключен 5 часов
    db = openDb(file);
    s = new Scheduler(db, log, () => t);
    s.register({ name: 'j', intervalSeconds: 60, run: () => void n++ });
    s.start(3_600_000);
    expect(await s.tick()).toEqual(['j']);
    expect(await s.tick()).toEqual([]); // один запуск, не 300
    expect(n).toBe(2);
    await s.stop();
    db.close();
  });
});

describe('ограничитель входа', () => {
  it('окно истекает', () => {
    let t = 0;
    const l = new LoginLimiter(2, 1000, () => t);
    l.fail('ip'); l.fail('ip');
    expect(l.blockedFor('ip')).toBeGreaterThan(0);
    t = 1500;
    expect(l.blockedFor('ip')).toBe(0);
  });
});
