import { createHash, randomBytes } from 'node:crypto';
import type { Db } from './db.js';

export const COOKIE_NAME = 'lh_session';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function createSession(db: Db, ttlDays: number, userAgent: string | undefined, now = new Date()) {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(now.getTime() + ttlDays * 86_400_000);
  db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at, user_agent) VALUES (?,?,?,?)').run(
    sha(token), now.toISOString(), expires.toISOString(), userAgent?.slice(0, 200) ?? null,
  );
  return { token, expires };
}

export function isValidSession(db: Db, token: string | undefined, now = new Date()): boolean {
  if (!token) return false;
  const row = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(sha(token)) as { expires_at: string } | undefined;
  return !!row && row.expires_at > now.toISOString();
}

export function destroySession(db: Db, token: string | undefined): void {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
}

export function purgeExpiredSessions(db: Db, now = new Date()): number {
  return db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString()).changes;
}

/** Ограничитель попыток входа: 5 неудач на IP за 15 минут, затем блок. */
export class LoginLimiter {
  private fails = new Map<string, { n: number; first: number }>();
  constructor(private max = 5, private windowMs = 15 * 60_000, private now: () => number = Date.now) {}

  blockedFor(key: string): number {
    const e = this.fails.get(key);
    if (!e) return 0;
    if (this.now() - e.first > this.windowMs) { this.fails.delete(key); return 0; }
    return e.n >= this.max ? this.windowMs - (this.now() - e.first) : 0;
  }
  fail(key: string): void {
    const e = this.fails.get(key);
    if (!e || this.now() - e.first > this.windowMs) this.fails.set(key, { n: 1, first: this.now() });
    else e.n++;
  }
  reset(key: string): void { this.fails.delete(key); }
}
