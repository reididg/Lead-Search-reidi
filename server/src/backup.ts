import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIGRATIONS, type Db } from './db.js';

/** Таблицы с пользовательскими данными. Планировщик (jobs) намеренно не копируется: он пересоздаётся сам. */
export const BACKUP_TABLES = ['settings', 'secrets', 'search_targets', 'scans', 'leads', 'lead_analysis', 'letters', 'concepts', 'concept_photos', 'ads', 'usage_ledger'] as const;

/** Хеш содержимого: меняется только при изменении данных, а не при каждой работе планировщика. */
export function stateHash(db: Db): string {
  const h = createHash('sha256');
  for (const t of BACKUP_TABLES) h.update(JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  return h.digest('hex');
}

/** Согласованный снимок базы одним файлом. */
export async function createBackup(db: Db): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), `lh-backup-${randomUUID()}.db`);
  try {
    await db.backup(tmp);
    return fs.readFileSync(tmp);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const cols = (db: Db, schema: string, table: string) =>
  (db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

/** Заменяет данные в работающей базе данными из копии. Копия новее программы не принимается. */
export function restoreFrom(db: Db, buf: Buffer): Record<string, number> {
  const tmp = path.join(os.tmpdir(), `lh-restore-${randomUUID()}.db`);
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  const counts: Record<string, number> = {};
  try {
    db.prepare('ATTACH DATABASE ? AS bk').run(tmp);
    try {
      const hasMig = db.prepare("SELECT 1 FROM bk.sqlite_master WHERE name = '_migrations'").get();
      if (!hasMig) throw new Error('Файл не похож на копию LeadHunter');
      const maxBk = (db.prepare('SELECT COALESCE(MAX(id),0) m FROM bk._migrations').get() as { m: number }).m;
      const maxCode = Math.max(...MIGRATIONS.map((m) => m.id));
      if (maxBk > maxCode) throw new Error('Копия создана более новой версией бота. Обновите бота.');
      db.transaction(() => {
        for (const t of BACKUP_TABLES) {
          const exists = db.prepare('SELECT 1 FROM bk.sqlite_master WHERE name = ?').get(t);
          if (!exists) continue;
          const shared = cols(db, 'main', t).filter((c) => cols(db, 'bk', t).includes(c));
          const list = shared.map((c) => `"${c}"`).join(',');
          db.exec(`DELETE FROM main.${t}`);
          db.exec(`INSERT INTO main.${t} (${list}) SELECT ${list} FROM bk.${t}`);
          counts[t] = (db.prepare(`SELECT COUNT(*) n FROM main.${t}`).get() as { n: number }).n;
        }
      })();
    } finally {
      db.exec('DETACH DATABASE bk');
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return counts;
}
