import type { Db } from './db.js';
import type { Candidate } from './sources/types.js';
import { classifyWebsite, fingerprint, normalizeName, type WebState } from './classify.js';

export type LeadStatus = 'new' | 'snoozed' | 'dismissed' | 'draft' | 'sent' | 'replied' | 'declined';

export interface Lead {
  id: number; osm_ref: string | null; google_place_id: string | null; city: string; category: string;
  name: string | null; website: string | null; phone: string | null; address: string | null;
  web_state: WebState; status: LeadStatus; notified_at: string | null; created_at: string;
  email: string | null; legal_state: LegalState; legal_name: string | null; regcode: string | null;
}
export type LegalState = 'unknown' | 'entity' | 'not_entity' | 'confirmed';
export const EMAIL_RE = /^[^\s@<>"',;]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export type IngestResult =
  | { action: 'created'; id: number; webState: WebState }
  | { action: 'merged'; id: number }
  | { action: 'duplicate'; id: number };

/**
 * Добавляет кандидата без дублей.
 * Дубль определяется: тот же источник и ref, либо тот же сайт (домен), либо то же нормализованное имя в том же городе.
 * Данные Google (имя, сайт, телефон) в БД не сохраняются: только place_id и отпечатки для поиска дублей.
 */
export function ingest(db: Db, c: Candidate, now = new Date()): IngestResult {
  const col = c.source === 'osm' ? 'osm_ref' : 'google_place_id';
  const same = db.prepare(`SELECT id FROM leads WHERE ${col} = ?`).get(c.ref) as { id: number } | undefined;
  if (same) return { action: 'duplicate', id: same.id };

  const web = classifyWebsite(c.website);
  const fpName = fingerprint(`${c.city.toLowerCase()}|${normalizeName(c.name)}`);
  // Соцсети не считаем доменом: у разных компаний один домен facebook.com.
  const fpDomain = web.state === 'site' && web.domain ? fingerprint(web.domain) : null;

  const other = db
    .prepare(
      `SELECT id, osm_ref, google_place_id FROM leads
       WHERE (city = ? AND fp_name = ?) OR (? IS NOT NULL AND fp_domain = ?) LIMIT 1`,
    )
    .get(c.city, fpName, fpDomain, fpDomain) as { id: number; osm_ref: string | null; google_place_id: string | null } | undefined;

  if (other) {
    const existing = c.source === 'osm' ? other.osm_ref : other.google_place_id;
    if (existing && existing !== c.ref) return { action: 'duplicate', id: other.id };
    db.prepare(`UPDATE leads SET ${col} = ?, updated_at = ? WHERE id = ?`).run(c.ref, now.toISOString(), other.id);
    return { action: 'merged', id: other.id };
  }

  const keep = c.source === 'osm';
  const r = db
    .prepare(
      `INSERT INTO leads (osm_ref, google_place_id, city, category, name, website, phone, address, email, web_state, fp_name, fp_domain, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      c.source === 'osm' ? c.ref : null, c.source === 'google' ? c.ref : null, c.city, c.category,
      keep ? c.name : null, keep ? web.url : null, keep ? (c.phone ?? null) : null, keep ? (c.address ?? null) : null,
      keep && c.email && EMAIL_RE.test(c.email) ? c.email.toLowerCase() : null,
      web.state, fpName, fpDomain, now.toISOString(), now.toISOString(),
    );
  return { action: 'created', id: Number(r.lastInsertRowid), webState: web.state };
}

export function getLead(db: Db, id: number): Lead | undefined {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as Lead | undefined;
}

export function setStatus(db: Db, id: number, status: LeadStatus, now = new Date()): boolean {
  return db.prepare('UPDATE leads SET status = ?, updated_at = ? WHERE id = ?').run(status, now.toISOString(), id).changes > 0;
}

export function markNotified(db: Db, id: number, now = new Date()): void {
  db.prepare('UPDATE leads SET notified_at = ? WHERE id = ?').run(now.toISOString(), id);
}

/** Лиды, готовые к показу: нет сайта, соцсеть вместо сайта или сайт с оценкой анализа не ниже minScore. */
export function listLeads(db: Db, opts: { status?: LeadStatus; limit?: number; unnotifiedOnly?: boolean; minScore?: number } = {}): Lead[] {
  const where = ["(web_state IN ('none','social') OR (web_state = 'site' AND id IN (SELECT lead_id FROM lead_analysis WHERE score >= ?)))"];
  const args: unknown[] = [opts.minScore ?? 70];
  if (opts.status) { where.push('status = ?'); args.push(opts.status); }
  if (opts.unnotifiedOnly) where.push('notified_at IS NULL');
  return db.prepare(`SELECT * FROM leads WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, opts.limit ?? 10) as Lead[];
}

export function setEmail(db: Db, id: number, email: string | null): boolean {
  return db.prepare('UPDATE leads SET email = ?, updated_at = ? WHERE id = ?').run(email, new Date().toISOString(), id).changes > 0;
}

export function setLegal(db: Db, id: number, state: LegalState, legalName?: string | null, regcode?: string | null): boolean {
  return db.prepare('UPDATE leads SET legal_state = ?, legal_name = COALESCE(?, legal_name), regcode = COALESCE(?, regcode), updated_at = ? WHERE id = ?')
    .run(state, legalName ?? null, regcode ?? null, new Date().toISOString(), id).changes > 0;
}

export function leadStats(db: Db) {
  const byStatus = db.prepare('SELECT status, COUNT(*) n FROM leads GROUP BY status').all() as { status: string; n: number }[];
  const byState = db.prepare('SELECT web_state, COUNT(*) n FROM leads GROUP BY web_state').all() as { web_state: string; n: number }[];
  return { byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.n])), byState: Object.fromEntries(byState.map((r) => [r.web_state, r.n])) };
}

/** Удаление по запросу (GDPR): стираются запись и всё, что с ней связано. */
export function deleteLead(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM leads WHERE id = ?').run(id).changes > 0;
}
