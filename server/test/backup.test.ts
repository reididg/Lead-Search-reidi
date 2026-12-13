import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createBackup, restoreFrom, stateHash } from '../src/backup.js';
import { openDb, MIGRATIONS } from '../src/db.js';
import { SecretStore } from '../src/secrets.js';
import { ingest } from '../src/leads.js';
import { syncTargets } from '../src/targets.js';
import { makeDb } from './helpers.js';

const KEY = randomBytes(32).toString('base64');
const tmpKey = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')), 'k');

describe('резервная копия', () => {
  it('полный круг: данные, ключи API и настройки восстанавливаются в пустую базу', async () => {
    const a = makeDb();
    a.update({ selection: { cities: ['Rīga'] }, portfolioUrl: 'https://folio.example', telegram: { ownerId: 555 } });
    syncTargets(a.db, a.settings().selection);
    new SecretStore(a.db, tmpKey(), KEY).set('gemini_api_key', 'AIza-secret-value');
    ingest(a.db, { source: 'osm', ref: 'node/1', city: 'Rīga', category: 'cafe', name: 'Kafe', website: 'https://facebook.com/k' });
    ingest(a.db, { source: 'google', ref: 'ChIJ1', city: 'Rīga', category: 'cafe', name: 'Google Only' });
    a.budget.reserve('osm_overpass');
    const buf = await createBackup(a.db);

    const b = makeDb(); // «перезапущенный сервер»: пустая база
    expect(b.settings().telegram.ownerId).toBeNull();
    const counts = restoreFrom(b.db, buf);
    expect(counts.leads).toBe(2);
    expect(b.settings()).toMatchObject({ portfolioUrl: 'https://folio.example', telegram: { ownerId: 555 }, selection: { cities: ['Rīga'] } });
    expect(new SecretStore(b.db, tmpKey(), KEY).get('gemini_api_key')).toBe('AIza-secret-value');
    expect(b.budget.unitsToday('osm_overpass')).toBe(1);
    const g = b.db.prepare("SELECT name, website FROM leads WHERE google_place_id = 'ChIJ1'").get();
    expect(g).toEqual({ name: null, website: null }); // политика данных Google сохраняется и в копии
    expect(stateHash(b.db)).toBe(stateHash(a.db));
  });
  it('с другим ключом шифрования ключи API не читаются, а не отдают мусор', async () => {
    const a = makeDb();
    new SecretStore(a.db, tmpKey(), KEY).set('gemini_api_key', 'x');
    const b = makeDb();
    restoreFrom(b.db, await createBackup(a.db));
    expect(() => new SecretStore(b.db, tmpKey(), randomBytes(32).toString('base64')).get('gemini_api_key')).toThrow();
  });
  it('восстановление заменяет, а не дублирует данные', async () => {
    const a = makeDb();
    ingest(a.db, { source: 'osm', ref: 'node/1', city: 'Rīga', category: 'cafe', name: 'Kafe' });
    const buf = await createBackup(a.db);
    const b = makeDb();
    ingest(b.db, { source: 'osm', ref: 'node/99', city: 'Liepāja', category: 'cafe', name: 'Other' });
    restoreFrom(b.db, buf); restoreFrom(b.db, buf);
    expect((b.db.prepare('SELECT COUNT(*) n FROM leads').get() as { n: number }).n).toBe(1);
  });
  it('мусорный файл и копия от более новой версии отклоняются, база не портится', async () => {
    const b = makeDb();
    ingest(b.db, { source: 'osm', ref: 'node/1', city: 'Rīga', category: 'cafe', name: 'Keep' });
    expect(() => restoreFrom(b.db, Buffer.from('это не база'))).toThrow();
    const newer = openDb(':memory:');
    newer.prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?,?,?)').run(Math.max(...MIGRATIONS.map((m) => m.id)) + 1, 'future', 'x');
    expect(() => restoreFrom(b.db, await_(newer))).toThrow(/более новой/);
    expect((b.db.prepare('SELECT COUNT(*) n FROM leads').get() as { n: number }).n).toBe(1);
    // после отказа база по-прежнему рабочая (ATTACH снят)
    expect(() => b.db.prepare('SELECT 1 FROM leads').get()).not.toThrow();
    expect(() => restoreFrom(b.db, Buffer.from('x'))).toThrow();
  });
  it('хеш состояния не меняется от работы планировщика, но меняется от данных', () => {
    const a = makeDb();
    const h0 = stateHash(a.db);
    a.db.prepare("INSERT INTO jobs (name, interval_seconds, next_run_at) VALUES ('j',1,'x')").run();
    expect(stateHash(a.db)).toBe(h0);
    a.update({ portfolioUrl: 'https://x.example' });
    expect(stateHash(a.db)).not.toBe(h0);
  });
});

// Снимок произвольной базы в Buffer синхронно: serialize() есть у better-sqlite3.
function await_(db: ReturnType<typeof openDb>): Buffer { return db.serialize(); }
