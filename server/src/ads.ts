import type { Db } from './db.js';
import type { FetchFn } from './sources/types.js';

export type AdSource = 'iub' | 'cvmarket' | 'manual';
export interface AdCandidate {
  source: AdSource;
  extId: string;
  title: string;
  org?: string;
  url: string;
  /** Срок подачи, YYYY-MM-DD. */
  deadline?: string;
  /** Дата публикации, YYYY-MM-DD. */
  publishedAt: string;
  email?: string;
  phone?: string;
}
export interface Ad {
  id: number; source: AdSource; ext_id: string; title: string; org: string | null; url: string; deadline: string | null;
  published_at: string; email: string | null; phone: string | null; status: 'new' | 'saved' | 'dismissed'; notified_at: string | null; created_at: string;
}

export const SOURCE_RU: Record<AdSource, string> = { iub: 'Госзакупки (IUB)', cvmarket: 'CVMarket (вакансия)', manual: 'Добавлено вами' };

const day = (d: Date) => d.toISOString().slice(0, 10);
const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

// ---------- Что считаем интересным ----------

/** Веб-сайты, интернет-услуги и разработка сайтов (коды CPV). */
const CPV_WEB = ['72413', '72415', '72420', '72400', '72212224', '72253200'];
const WEB_WORDS = /majaslap|timeklvietn|timekla vietn|timekla vide|interneta vietn|interneta veikal|vietnes (izstrad|dizain|izveid|uzturesan)|\bweb|website|e-komerc|\bseo\b|www\.|lietotn|portal/;
/** «web kamera» и подобное к сайтам отношения не имеет. */
const NOT_WEB = /web ?kamer|webcam|kamer/;

export const isWebTitle = (title: string) => { const t = norm(title); return WEB_WORDS.test(t) && !NOT_WEB.test(t); };

const JOB_WORDS = /\bweb|front.?end|\bux\b|\bui\b|\bux\/ui|dizain|designer|wordpress|grafisk|digital (designer|marketing)|interneta veikal|e-commerce|\bseo\b|social media|sociālo tīklu/;
export const isWebJob = (title: string) => JOB_WORDS.test(title.toLowerCase()) || JOB_WORDS.test(norm(title));

// ---------- Публичные закупки (Iepirkumu uzraudzības birojs, открытые данные CC0) ----------

/** Типы уведомлений, по которым ещё можно подать предложение или которые предупреждают о закупке заранее. */
const OPEN_NOTICES = new Set(['pil-contract', 'pil-contract-social', 'pil-discussion', 'pil-planned-contract', 'pil-prior-information', 'pil-prior-shorten', 'mk-contract', 'sps-contract', 'sps-iv-contract', 'sps-discussion']);

const ddmmyyyy = (s: unknown): string | undefined => {
  const m = /(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(String(s ?? ''));
  return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : undefined;
};
const isoDate = (s: unknown): string | undefined => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s ?? '')); return m?.[1]; };
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Разбор файла за один день. Лишние (давно завершённые) закупки отбрасываются. */
export function parseIubDay(json: unknown, date: string): AdCandidate[] {
  if (!Array.isArray(json)) return [];
  const out: AdCandidate[] = [];
  for (const raw of json) {
    const n = rec(raw);
    if (!OPEN_NOTICES.has(String(n.noticeType))) continue;
    const cpvs = [n.cpvType, ...(Array.isArray(n.additionalCpvType) ? n.additionalCpvType : [])].map(String);
    const lots = Array.isArray(n.lots) ? n.lots.map((l) => str(rec(l).name) ?? '') : [];
    const title = str(n.name) ?? '';
    if (!title) continue;
    const web = cpvs.some((c) => CPV_WEB.some((p) => c.startsWith(p))) || [title, ...lots].some(isWebTitle);
    if (!web || NOT_WEB.test(norm(title))) continue;
    const org = rec(n.organizationData), tp = rec(n.tenderingProcess), cp = rec(n.contactPoint), dcp = rec(org.defaultContactPoint);
    const id = str(n.procurementProcedureIdentifier) ?? str(n.identifier);
    if (!id) continue;
    out.push({
      source: 'iub', extId: id, title, org: str(org.name), publishedAt: date,
      url: str(tp.documentsURL) ?? str(org.websiteURIClient) ?? str(org.internetAddress) ?? 'https://open.iub.gov.lv/data',
      deadline: isoDate(tp.deadlineReceiptTendersEndDate) ?? ddmmyyyy(tp.deadlineTimeComment),
      email: str(cp.electronicMail) ?? str(dcp.electronicMail) ?? str(org.electronicMail),
      phone: str(cp.telephone) ?? str(dcp.telephone),
    });
  }
  return out;
}

export async function fetchIub(fetchFn: FetchFn, now: Date, days = 3): Promise<AdCandidate[]> {
  const out: AdCandidate[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(now.getTime() - i * 86_400_000), iso = day(d);
    const [y, m, dd] = iso.split('-') as [string, string, string];
    const res = await fetchFn(`https://open.iub.gov.lv/data/notice/${y}/${m}/${dd}-${m}-${y}.json`, { headers: { 'user-agent': 'LeadHunter/0.1 (open data)' }, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!res || !res.ok) continue; // файл за день может ещё не быть опубликован
    out.push(...parseIubDay(await res.json().catch(() => null), iso));
  }
  return out;
}

// ---------- CVMarket (RSS, указанный в robots.txt сайта) ----------

const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').trim();

export function parseCvmarketRss(xml: string, now: Date): AdCandidate[] {
  const out: AdCandidate[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const body = m[1]!;
    const tag = (t: string) => { const x = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(body); return x ? decode(x[1]!) : undefined; };
    const title = tag('title'), link = tag('link');
    if (!title || !link || !/^https:\/\/www\.cvmarket\.lv\//.test(link) || !isWebJob(title)) continue;
    const id = /-(\d+)$/.exec(link)?.[1];
    if (!id) continue;
    const pub = tag('pubDate');
    const when = pub && !Number.isNaN(Date.parse(pub)) ? day(new Date(pub)) : day(now);
    out.push({ source: 'cvmarket', extId: id, title, url: link, publishedAt: when });
  }
  return out;
}

export async function fetchCvmarket(fetchFn: FetchFn, now: Date): Promise<AdCandidate[]> {
  const res = await fetchFn('https://www.cvmarket.lv/rss-listings.xml', { headers: { 'user-agent': 'LeadHunter/0.1 (rss)' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`CVMarket вернул ${res.status}`);
  return parseCvmarketRss(await res.text(), now);
}

// ---------- База ----------

export function insertAd(db: Db, c: AdCandidate, now: Date, maxAgeDays: number): 'created' | 'duplicate' | 'old' {
  if (c.source !== 'manual') {
    if (Date.parse(c.publishedAt) < now.getTime() - maxAgeDays * 86_400_000) return 'old';
    if (c.deadline && c.deadline < day(now)) return 'old';
  }
  const r = db.prepare(`INSERT OR IGNORE INTO ads (source, ext_id, title, org, url, deadline, published_at, email, phone, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(c.source, c.extId, c.title.slice(0, 300), c.org?.slice(0, 200) ?? null, c.url, c.deadline ?? null, c.publishedAt, c.email ?? null, c.phone ?? null, now.toISOString());
  return r.changes ? 'created' : 'duplicate';
}

export interface RefreshReport { created: number; duplicates: number; old: number; errors: string[] }

export async function refreshAds(db: Db, fetchFn: FetchFn, now: Date, maxAgeDays: number): Promise<RefreshReport> {
  const rep: RefreshReport = { created: 0, duplicates: 0, old: 0, errors: [] };
  const sources: [string, () => Promise<AdCandidate[]>][] = [['IUB', () => fetchIub(fetchFn, now)], ['CVMarket', () => fetchCvmarket(fetchFn, now)]];
  for (const [name, run] of sources) {
    try {
      for (const c of await run()) {
        const r = insertAd(db, c, now, maxAgeDays);
        if (r === 'created') rep.created++; else if (r === 'old') rep.old++; else rep.duplicates++;
      }
    } catch (e) {
      rep.errors.push(`${name}: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
  }
  prune(db, now, maxAgeDays);
  return rep;
}

/** Старые неинтересные объявления стираются, сохранённые остаются. */
export function prune(db: Db, now: Date, maxAgeDays: number): number {
  const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
  return db.prepare("DELETE FROM ads WHERE status != 'saved' AND source != 'manual' AND created_at < ?").run(cutoff).changes;
}

export const getAd = (db: Db, id: number) => db.prepare('SELECT * FROM ads WHERE id = ?').get(id) as Ad | undefined;
export function setAdStatus(db: Db, id: number, status: Ad['status']): boolean {
  return db.prepare('UPDATE ads SET status = ? WHERE id = ?').run(status, id).changes > 0;
}
export function deleteAd(db: Db, id: number): boolean { return db.prepare('DELETE FROM ads WHERE id = ?').run(id).changes > 0; }

/** Листание: 'n' только новые, 'a' новые и сохранённые. Просроченные по сроку подачи не показываются. */
export type AdScope = 'n' | 'a';
const scopeSql = (sc: AdScope) => (sc === 'n' ? "status = 'new'" : "status != 'dismissed'") + ' AND (deadline IS NULL OR deadline >= ?)';
const today = (now: Date) => day(now);
export const adCount = (db: Db, sc: AdScope, now: Date) => (db.prepare(`SELECT COUNT(*) n FROM ads WHERE ${scopeSql(sc)}`).get(today(now)) as { n: number }).n;
export const adFirst = (db: Db, sc: AdScope, now: Date) => db.prepare(`SELECT * FROM ads WHERE ${scopeSql(sc)} ORDER BY id DESC LIMIT 1`).get(today(now)) as Ad | undefined;
export function adNeighbor(db: Db, sc: AdScope, now: Date, id: number, dir: 'newer' | 'older'): Ad | undefined {
  const op = dir === 'older' ? '<' : '>', ord = dir === 'older' ? 'DESC' : 'ASC';
  return db.prepare(`SELECT * FROM ads WHERE ${scopeSql(sc)} AND id ${op} ? ORDER BY id ${ord} LIMIT 1`).get(today(now), id) as Ad | undefined;
}
export const adPosition = (db: Db, sc: AdScope, now: Date, id: number) =>
  (db.prepare(`SELECT COUNT(*) n FROM ads WHERE ${scopeSql(sc)} AND id >= ?`).get(today(now), id) as { n: number }).n;
export const unnotifiedAds = (db: Db, now: Date) => db.prepare(`SELECT * FROM ads WHERE status = 'new' AND notified_at IS NULL AND source != 'manual' AND (deadline IS NULL OR deadline >= ?) ORDER BY id`).all(today(now)) as Ad[];
export const markAdsNotified = (db: Db, ids: number[], now: Date) => { const st = db.prepare('UPDATE ads SET notified_at = ? WHERE id = ?'); db.transaction(() => ids.forEach((i) => st.run(now.toISOString(), i)))(); };

/** Вручную добавленная ссылка (например, объявление с ss.lv, которое бот сам не читает). */
export function parseManual(text: string): { url: string; title: string } | null {
  const m = /(https?:\/\/[^\s]+)/i.exec(text.trim());
  if (!m) return null;
  let u: URL;
  try { u = new URL(m[1]!); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const note = text.replace(m[1]!, '').trim().replace(/\s+/g, ' ');
  return { url: u.toString(), title: (note || u.hostname + u.pathname).slice(0, 200) };
}
