import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.js';

export const SECRET_NAMES = ['gemini_api_key', 'google_places_key', 'gmail_address', 'gmail_app_password', 'pexels_api_key', 'unsplash_access_key', 'pixabay_api_key'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

/** Ключи лежат в БД зашифрованными (AES-256-GCM). Ключ шифрования хранится в отдельном файле с правами 0600. */
export class SecretStore {
  private key: Buffer;

  constructor(private db: Db, keyPath: string, envKey?: string) {
    this.key = envKey ? Buffer.from(envKey, 'base64') : loadOrCreateKey(keyPath);
    if (this.key.length !== 32) throw new Error('Ключ шифрования должен быть 32 байта');
  }

  set(name: SecretName, value: string): void {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]);
    this.db
      .prepare(`INSERT INTO secrets (name, enc, updated_at) VALUES (?,?,?)
                ON CONFLICT(name) DO UPDATE SET enc = excluded.enc, updated_at = excluded.updated_at`)
      .run(name, enc, new Date().toISOString());
  }

  get(name: SecretName): string | undefined {
    const row = this.db.prepare('SELECT enc FROM secrets WHERE name = ?').get(name) as { enc: Buffer } | undefined;
    if (!row) return undefined;
    const iv = row.enc.subarray(0, 12);
    const tag = row.enc.subarray(row.enc.length - 16);
    const body = row.enc.subarray(12, row.enc.length - 16);
    const d = createDecipheriv('aes-256-gcm', this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  }

  /** Подпись для ссылок (24 hex-символа), зависит от ключа шифрования. */
  sign(data: string): string {
    return createHmac('sha256', this.key).update(data).digest('hex').slice(0, 24);
  }

  /** Ключ есть и читается. Запись, которую не удаётся расшифровать (сменился ключ шифрования), считается отсутствующей: так бот просит ввести её заново, а не падает. */
  has(name: SecretName): boolean {
    if (!this.exists(name)) return false;
    try { this.get(name); return true; } catch { return false; }
  }

  private exists(name: SecretName): boolean {
    return !!this.db.prepare('SELECT 1 FROM secrets WHERE name = ?').get(name);
  }

  /** Записи, которые лежат в базе, но не расшифровываются текущим ключом шифрования. */
  unreadable(): SecretName[] {
    return SECRET_NAMES.filter((n) => this.exists(n) && !this.has(n));
  }

  delete(name: SecretName): void {
    this.db.prepare('DELETE FROM secrets WHERE name = ?').run(name);
  }
}

function loadOrCreateKey(keyPath: string): Buffer {
  if (fs.existsSync(keyPath)) {
    const k = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    if (k.length !== 32) throw new Error(`Файл ключа шифрования повреждён: ${keyPath}`);
    return k;
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const k = randomBytes(32);
  fs.writeFileSync(keyPath, k.toString('base64'), { mode: 0o600 });
  return k;
}
