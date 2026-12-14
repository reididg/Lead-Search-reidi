import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { jsonResponse } from './helpers.js';
import { setupBot, paired, text, screen, dataOf, GEM } from './botharness.js';
import { ingest, getLead } from '../src/leads.js';
import { latestLetter } from '../src/letters.js';
import { migrate } from '../src/db.js';
import { createBackup, restoreFrom } from '../src/backup.js';
import { SecretStore } from '../src/secrets.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Candidate } from '../src/sources/types.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const REG = { success: true, result: { records: [{ name: 'SIA "KAFE"', name_in_quotes: 'KAFE', type: 'SIA', regcode: 40003123456, terminated: null }] } };
const GEMINI = { candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Mājaslapa', body: 'Labdien! Atgādinu par savu iepriekšējo ziņu, vai paspējāt to apskatīties? Ar prieku nosūtīšu piemērus.' }) }] } }] };
const cand = (o: Partial<Candidate> & { ref: string; name: string }): Candidate => ({ source: 'osm', city: 'Rīga', category: 'cafe', ...o });

function setup(o: Partial<Candidate> = { phone: '+371 26123456' }) {
  const drafts: string[] = [];
  const t = setupBot((url) => {
    if (url.includes('datastore_search')) return jsonResponse(REG);
    if (url.includes('generativelanguage')) return jsonResponse(GEMINI);
    return jsonResponse({}, 404);
  }, { imap: () => ({ connect: async () => {}, list: async () => [{ path: '[Gmail]/Drafts', specialUse: '\\Drafts' }], append: async (_p, content) => { drafts.push(content.toString('utf8')); }, logout: async () => {} }) });
  const r = ingest(t.db, cand({ ref: 'node/1', name: 'Kafe', ...o }), NOW);
  return { ...t, drafts, id: (r as { id: number }).id };
}
type T = ReturnType<typeof setup>;
const pair = async (t: T) => {
  await paired(t); t.update({ portfolioUrl: 'https://example.com/work' });
  t.secrets.set('gemini_api_key', GEM); t.secrets.set('gmail_address', 'me@gmail.com'); t.secrets.set('gmail_app_password', 'abcdabcdabcdabcd');
};
const has = (r: { buttons?: { data?: string }[][] } | undefined, d: string) => (r?.buttons ?? []).flat().some((b) => b.data === d);

describe('миграция воронки', () => {
  it('сохраняет данные, связи и принимает новые статусы', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, 7);
    db.prepare("INSERT INTO leads (city, category, web_state, fp_name, status, created_at, updated_at, name, email) VALUES ('Rīga','cafe','none','fp1','sent','2026-12-01','2026-12-02','Kafe','a@kafe.lv')").run();
    db.prepare("INSERT INTO leads (city, category, web_state, fp_name, status, created_at, updated_at) VALUES ('Rīga','cafe','none','fp2','new','2026-12-01','2026-12-02')").run();
    db.prepare("INSERT INTO letters (lead_id, lang, subject, body, created_at) VALUES (1,'lv','S','B','2026-12-02')").run();
    migrate(db);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT COUNT(*) n FROM leads').get()).toEqual({ n: 2 });
    expect(db.prepare('SELECT COUNT(*) n FROM letters').get()).toEqual({ n: 1 });
    expect((db.prepare('SELECT sent_at FROM leads WHERE id = 1').get() as { sent_at: string }).sent_at).toBe('2026-12-02');
    db.prepare("UPDATE leads SET status = 'reminded' WHERE id = 1").run();
    db.prepare("UPDATE leads SET status = 'noreply' WHERE id = 2").run();
    db.prepare("INSERT INTO letters (lead_id, lang, subject, body, created_at, channel) VALUES (1,'lv','','B','2026-12-03','wa_re')").run();
    expect(() => db.prepare("UPDATE leads SET status = 'wrong' WHERE id = 1").run()).toThrow();
    // связанные записи по-прежнему удаляются вместе с лидом
    db.prepare('DELETE FROM leads WHERE id = 1').run();
    expect(db.prepare('SELECT COUNT(*) n FROM letters').get()).toEqual({ n: 0 });
  });
});

describe('воронка: отправлено, напоминание, ответ', () => {
  it('«Отправил» переносит лид в «Отправленные», напоминание в «Напоминания», ответ в «Выполнено»', async () => {
    const t = setup(); await pair(t);
    const card = screen(await t.cb(`ld:${t.id}:n`));
    expect(has(card, `st:${t.id}:sent:n`)).toBe(true);

    await t.cb(`st:${t.id}:sent:n`);
    const lead = getLead(t.db, t.id)!;
    expect(lead.status).toBe('sent');
    expect(lead.sent_at).toBeTruthy();
    expect(text(await t.cb('l:n'))).toMatch(/Лидов с почтой или WhatsApp пока нет/);

    const sent = screen(await t.cb('l:s'));
    expect(sent.text).toContain('Kafe');
    expect(sent.text).toContain('Отправлено:');
    expect(has(sent, `rw:${t.id}`)).toBe(true);

    // через 3 дня появляется подсказка
    t.db.prepare('UPDATE leads SET sent_at = ? WHERE id = ?').run(new Date(Date.now() - 4 * 86_400_000).toISOString(), t.id);
    expect(screen(await t.cb('l:s')).text).toContain('Пора напомнить');

    const rem = screen(await t.cb(`rw:${t.id}`));
    expect(rem.text).toContain('Напоминание для');
    expect(rem.text).toContain('Aleksejs Berkmans');
    const link = (rem.buttons ?? []).flat().find((b) => b.url?.includes('?text='))!.url!;
    expect(decodeURIComponent(link.split('?text=')[1]!)).toBe(latestLetter(t.db, t.id, 'wa_re')!.body);
    expect(latestLetter(t.db, t.id, 'wa')).toBeUndefined();

    await t.cb(`st:${t.id}:reminded:s`);
    expect(getLead(t.db, t.id)!.status).toBe('reminded');
    expect(text(await t.cb('l:s'))).toMatch(/Отправленных.*пусто/);
    const r = screen(await t.cb('l:r'));
    expect(r.text).toContain('Напоминание:');
    expect(has(r, `st:${t.id}:replied:r`)).toBe(true);
    expect(has(r, `nr:${t.id}`)).toBe(true);

    await t.cb(`st:${t.id}:replied:r`);
    expect(getLead(t.db, t.id)!.status).toBe('replied');
    expect(screen(await t.cb('l:f')).text).toContain('Kafe');
    expect(text(await t.cb('l:r'))).toMatch(/Напоминаний пока нет/);
    expect(screen(await t.say('меню')).text).toContain('ответили 1');
  });

  it('«Ответа нет»: лид стирается, нигде не показывается и не находится снова', async () => {
    const t = setup(); await pair(t);
    await t.cb(`rw:${t.id}`);
    await t.cb(`st:${t.id}:sent:n`);
    await t.cb(`st:${t.id}:reminded:s`);
    const ask = screen(await t.cb(`nr:${t.id}`));
    expect(ask.text).toContain('стёрты');
    expect(getLead(t.db, t.id)!.status).toBe('reminded');
    await t.cb(`nry:${t.id}`);
    const l = getLead(t.db, t.id)!;
    expect(l.status).toBe('noreply');
    expect([l.name, l.phone, l.email, l.whatsapp, l.address, l.website]).toEqual([null, null, null, null, null, null]);
    expect(latestLetter(t.db, t.id, 'wa_re')).toBeUndefined();
    for (const sc of ['n', 'a', 's', 'r', 'f']) expect(text(await t.cb(`l:${sc}`))).not.toContain('Kafe');
    // поиск снова нашёл ту же компанию: данные не возвращаются
    const again = ingest(t.db, cand({ ref: 'node/1', name: 'Kafe', phone: '+371 26123456', email: 'info@kafe.lv' }), NOW);
    expect(again.action).toBe('duplicate');
    const dup = ingest(t.db, cand({ ref: 'node/99', name: 'Kafe', phone: '+371 26123456' }), NOW);
    expect(dup.action).toBe('duplicate');
    expect(getLead(t.db, t.id)).toMatchObject({ status: 'noreply', phone: null, email: null, whatsapp: null });
    const home = screen(await t.say('меню'));
    expect(home.text).toContain('без ответа 1');
    expect(text(await t.cb('su'))).toMatch(/без ответа 1/);
  });

  it('напоминание по почте: тема «Re:», черновик в Gmail, статус не меняется', async () => {
    const t = setup({ email: 'info@kafe.lv' }); await pair(t);
    await t.cb(`lt:${t.id}`);
    const first = latestLetter(t.db, t.id)!;
    await t.cb(`st:${t.id}:sent`);
    const r = screen(await t.cb(`rl:${t.id}`));
    expect(r.text).toContain(`Re: ${first.subject}`);
    expect(has(r, `dr:${t.id}:re`)).toBe(true);
    await t.cb(`dr:${t.id}:re`);
    expect(t.drafts).toHaveLength(1);
    const subj = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(t.drafts[0]!)![1]!;
    expect(Buffer.from(subj, 'base64').toString('utf8')).toBe(`Re: ${first.subject}`);
    expect(getLead(t.db, t.id)!.status).toBe('sent');
    expect(text(await t.cb(`dr:${t.id}:re`))).toMatch(/уже создан/);
    expect(t.drafts).toHaveLength(1);
  });

  it('правка напоминания сохраняется без тире; открытие повторно не генерирует заново', async () => {
    const t = setup(); await pair(t);
    await t.cb(`st:${t.id}:sent`);
    await t.cb(`rw:${t.id}`);
    const n = () => t.fetch.calls.filter((c) => c.url.includes('generativelanguage')).length;
    const calls = n();
    await t.cb(`rw:${t.id}`);
    expect(n()).toBe(calls);
    await t.cb(`ed:${t.id}:rw`);
    expect(text(await t.say('Labdien — atgādinu par sevi'))).toContain('Сохранено');
    expect(latestLetter(t.db, t.id, 'wa_re')!.body).toBe('Labdien, atgādinu par sevi');
  });

  it('отказавшихся статус не перезаписывает, а кнопки раздела работают только для своих лидов', async () => {
    const t = setup(); await pair(t);
    await t.cb(`st:${t.id}:declined`);
    expect(text(await t.cb(`st:${t.id}:sent`))).toMatch(/статус не меняю/);
    expect(getLead(t.db, t.id)!.status).toBe('declined');
    expect(text(await t.cb(`rw:${t.id}`))).toMatch(/больше ничего не предлагаем/);
    expect(text(await t.cb('st:999:sent'))).toMatch(/не найден/);
  });

  it('резервная копия сохраняет воронку', async () => {
    const t = setup(); await pair(t);
    await t.cb(`st:${t.id}:sent`);
    await t.cb(`rw:${t.id}`);
    const file = await createBackup(t.db);
    const u = setup(); await pair(u);
    await restoreFrom(u.db, file);
    expect(getLead(u.db, t.id)!.status).toBe('sent');
    expect(latestLetter(u.db, t.id, 'wa_re')).toBeDefined();
  });

  it('на главной есть три новых раздела', async () => {
    const t = setup(); await pair(t);
    expect(dataOf(screen(await t.say('привет')))).toEqual(expect.arrayContaining(['l:s', 'l:r', 'l:f']));
  });

  it('ключи, которые не расшифровались после смены ключа шифрования, не ломают кнопки, а просят ввести их заново', async () => {
    const t = setup({ email: 'info@kafe.lv' }); await pair(t);
    await t.cb(`lt:${t.id}`);
    // как после перезапуска на пустом диске: ключи в базе есть, а ключ шифрования уже другой
    const other = new SecretStore(t.db, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'k-')), 'k'));
    t.ctx.secrets = other;
    expect(other.unreadable().sort()).toEqual(['gemini_api_key', 'gmail_address', 'gmail_app_password']);
    expect(other.has('gmail_address')).toBe(false);
    expect(text(await t.cb(`dr:${t.id}`))).toMatch(/нужен Gmail/);
    expect(t.drafts).toHaveLength(0);
    // после повторного ввода ключей черновик создаётся
    other.set('gmail_address', 'me@gmail.com'); other.set('gmail_app_password', 'abcdabcdabcdabcd');
    expect(other.unreadable()).toEqual(['gemini_api_key']);
    await t.cb(`dr:${t.id}`);
    expect(t.drafts).toHaveLength(1);
  });
});
