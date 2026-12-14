import type { Db } from './db.js';
import type { Candidate } from './sources/types.js';
import { classifyWebsite, fingerprint, normalizeName, type WebState } from './classify.js';
import { deriveWa, type WaBasis } from './contact.js';

export type LeadStatus = 'new' | 'snoozed' | 'dismissed' | 'draft' | 'sent' | 'reminded' | 'replied' | 'declined' | 'noreply';

export interface Lead {
  id: number; osm_ref: string | null; google_place_id: string | null; city: string; category: string;
  name: string | null; website: string | null; phone: string | null; address: string | null;
  web_state: WebState; status: LeadStatus; notified_at: string | null; created_at: string;
  email: string | null; legal_state: LegalState; legal_name: string | null; regcode: string | null;
  whatsapp: string | null; wa_basis: WaBasis | null;
  sent_at: string | null; reminded_at: string | null;
}

/** Есть ли куда написать: почта или номер для WhatsApp. Лиды без контакта не показываются. */
export const isContactable = (l: Pick<Lead, 'email' | 'wa_basis'>) => !!l.email || !!l.wa_basis;
const CONTACTABLE_SQL = '(email IS NOT NULL OR wa_basis IS NOT NULL)';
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
  const wa = deriveWa({ whatsapp: c.whatsapp, website: c.website, phone: c.phone });
  const same = db.prepare(`SELECT id FROM leads WHERE ${col} = ?`).get(c.ref) as { id: number } | undefined;
  if (same) { enrich(db, same.id, c, wa); return { action: 'duplicate', id: same.id }; }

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
    enrich(db, other.id, c, wa);
    return { action: 'merged', id: other.id };
  }

  const keep = c.source === 'osm';
  const r = db
    .prepare(
      `INSERT INTO leads (osm_ref, google_place_id, city, category, name, website, phone, address, email, whatsapp, wa_basis, web_state, fp_name, fp_domain, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      c.source === 'osm' ? c.ref : null, c.source === 'google' ? c.ref : null, c.city, c.category,
      keep ? c.name : null, keep ? web.url : null, keep ? (c.phone ?? null) : null, keep ? (c.address ?? null) : null,
      keep && c.email && EMAIL_RE.test(c.email) ? c.email.toLowerCase() : null,
      // Для Google номер не храним, только признак «есть мобильный».
      keep ? (wa?.number ?? null) : null, wa?.basis ?? null,
      web.state, fpName, fpDomain, now.toISOString(), now.toISOString(),
    );
  return { action: 'created', id: Number(r.lastInsertRowid), webState: web.state };
}

/** Дополняет уже известный лид новыми контактами (только пустые поля). Данные Google, кроме признака, не сохраняются. */
function enrich(db: Db, id: number, c: Candidate, wa: ReturnType<typeof deriveWa>): void {
  const cur = db.prepare('SELECT email, phone, whatsapp, wa_basis, status FROM leads WHERE id = ?').get(id) as Pick<Lead, 'email' | 'phone' | 'whatsapp' | 'wa_basis' | 'status'> | undefined;
  if (cur?.status === 'noreply') return; // данные этой компании стёрты, заново их не собираем
  if (!cur) return;
  const keep = c.source === 'osm';
  const email = cur.email ?? (keep && c.email && EMAIL_RE.test(c.email) ? c.email.toLowerCase() : null);
  const phone = cur.phone ?? (keep ? (c.phone ?? null) : null);
  const better = wa && (cur.wa_basis === null || (cur.wa_basis === 'mobile' && wa.basis === 'link'));
  const basis = better ? wa.basis : cur.wa_basis;
  const number = better ? (keep ? wa.number : cur.whatsapp) : cur.whatsapp;
  if (email === cur.email && phone === cur.phone && basis === cur.wa_basis && number === cur.whatsapp) return;
  db.prepare('UPDATE leads SET email = ?, phone = ?, whatsapp = ?, wa_basis = ? WHERE id = ?').run(email, phone, number, basis, id);
}

/** Для лидов, найденных до появления проверки контактов: вычислить WhatsApp по сохранённым телефону и сайту. Безопасно вызывать повторно. */
export function ensureContacts(db: Db): number {
  const rows = db.prepare("SELECT id, phone, website FROM leads WHERE wa_basis IS NULL AND (phone IS NOT NULL OR website IS NOT NULL)").all() as { id: number; phone: string | null; website: string | null }[];
  let n = 0;
  for (const r of rows) {
    const wa = deriveWa({ phone: r.phone ?? undefined, website: r.website ?? undefined });
    if (wa) { db.prepare('UPDATE leads SET whatsapp = ?, wa_basis = ? WHERE id = ?').run(wa.number, wa.basis, r.id); n++; }
  }
  return n;
}

export function getLead(db: Db, id: number): Lead | undefined {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as Lead | undefined;
}

export function setStatus(db: Db, id: number, status: LeadStatus, now = new Date()): boolean {
  const t = now.toISOString();
  const stamp = status === 'sent' ? ', sent_at = ?' : status === 'reminded' ? ', reminded_at = ?' : '';
  return db.prepare(`UPDATE leads SET status = ?, updated_at = ?${stamp} WHERE id = ?`).run(...(stamp ? [status, t, t, id] : [status, t, id])).changes > 0;
}

/**
 * «Ответа нет»: контакты и название стираются вместе с письмами и анализом, лид больше нигде не показывается.
 * Сама строка остаётся (только город, категория и отпечатки названия и сайта), чтобы поиск не нашёл эту компанию снова.
 */
export function markNoReply(db: Db, id: number, now = new Date()): boolean {
  return db.transaction(() => {
    db.prepare('DELETE FROM letters WHERE lead_id = ?').run(id);
    db.prepare('DELETE FROM concepts WHERE lead_id = ?').run(id);
    db.prepare('DELETE FROM concept_photos WHERE lead_id = ?').run(id);
    db.prepare('DELETE FROM lead_analysis WHERE lead_id = ?').run(id);
    return db.prepare(
      `UPDATE leads SET status = 'noreply', name = NULL, website = NULL, phone = NULL, address = NULL, email = NULL, whatsapp = NULL, wa_basis = NULL,
       legal_name = NULL, regcode = NULL, updated_at = ? WHERE id = ?`,
    ).run(now.toISOString(), id).changes > 0;
  })();
}

export function markNotified(db: Db, id: number, now = new Date()): void {
  db.prepare('UPDATE leads SET notified_at = ? WHERE id = ?').run(now.toISOString(), id);
}

const SHOWABLE_SQL = "(web_state IN ('none','social') OR (web_state = 'site' AND id IN (SELECT lead_id FROM lead_analysis WHERE score >= ?)))";

/**
 * Лиды, готовые к показу: (нет сайта, соцсеть вместо сайта или сайт с оценкой не ниже minScore) И есть контакт
 * (почта или номер для WhatsApp). Без контакта написать некуда, такие лиды остаются в базе, но не показываются.
 */
export function listLeads(db: Db, opts: { status?: LeadStatus; limit?: number; unnotifiedOnly?: boolean; minScore?: number; offset?: number } = {}): Lead[] {
  const where = [SHOWABLE_SQL, CONTACTABLE_SQL];
  const args: unknown[] = [opts.minScore ?? 70];
  if (opts.status) { where.push('status = ?'); args.push(opts.status); }
  if (opts.unnotifiedOnly) where.push('notified_at IS NULL');
  return db.prepare(`SELECT * FROM leads WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, opts.limit ?? 10, opts.offset ?? 0) as Lead[];
}

/**
 * Листание. 'leads' единый список рабочих лидов (новые, с черновиком, отложенные старого образца): отклонённый, отправленный или отказавший лид из него уходит.
 * Остальные разделы показывают воронку. Порядок: от новых к старым.
 */
export type Scope = 'leads' | 'sent' | 'reminded' | 'done';
const SECTION_STATUS = { sent: 'sent', reminded: 'reminded', done: 'replied' } as const;
function scopeWhere(scope: Scope, minScore: number): { sql: string; args: unknown[] } {
  // Разделы воронки показывают лид, пока он в этом статусе, независимо от оценки сайта.
  if (scope === 'sent' || scope === 'reminded' || scope === 'done') return { sql: `status = '${SECTION_STATUS[scope]}'`, args: [] };
  return { sql: [SHOWABLE_SQL, CONTACTABLE_SQL, "status IN ('new','draft','snoozed')"].join(' AND '), args: [minScore] };
}
export function browseCount(db: Db, scope: Scope, minScore: number): number {
  const w = scopeWhere(scope, minScore);
  return (db.prepare(`SELECT COUNT(*) n FROM leads WHERE ${w.sql}`).get(...w.args) as { n: number }).n;
}
/** Позиция лида (1 = самый новый) или null, если он не входит в выборку. */
export function browsePosition(db: Db, scope: Scope, minScore: number, id: number): number | null {
  const w = scopeWhere(scope, minScore);
  const inSet = db.prepare(`SELECT 1 FROM leads WHERE id = ? AND ${w.sql}`).get(id, ...w.args);
  if (!inSet) return null;
  return (db.prepare(`SELECT COUNT(*) n FROM leads WHERE id > ? AND ${w.sql}`).get(id, ...w.args) as { n: number }).n + 1;
}
/** Соседний лид: dir 'newer' или 'older'. Если от текущего вперёд ничего нет, null. */
export function browseNeighbor(db: Db, scope: Scope, minScore: number, id: number, dir: 'newer' | 'older'): Lead | null {
  const w = scopeWhere(scope, minScore);
  const cmp = dir === 'older' ? '<' : '>';
  const ord = dir === 'older' ? 'DESC' : 'ASC';
  return (db.prepare(`SELECT * FROM leads WHERE id ${cmp} ? AND ${w.sql} ORDER BY id ${ord} LIMIT 1`).get(id, ...w.args) as Lead | undefined) ?? null;
}
export function browseFirst(db: Db, scope: Scope, minScore: number): Lead | null {
  const w = scopeWhere(scope, minScore);
  return (db.prepare(`SELECT * FROM leads WHERE ${w.sql} ORDER BY id DESC LIMIT 1`).get(...w.args) as Lead | undefined) ?? null;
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
