import type { Db } from './db.js';
import type { SecretStore } from './secrets.js';
import type { FetchFn } from './sources/types.js';
import { PHOTO_HOSTS, type StockPhoto } from './stockphotos.js';

/**
 * Фото концепта отдаёт сам бот: браузер и сервис скриншотов открывают их с нашего адреса, а бот скачивает исходник у фотосервиса.
 * Так не мешают защита от «горячих ссылок» (Pixabay, Wikimedia) и правила Referer, а на странице остаётся один разрешённый источник картинок.
 */
export const signPhoto = (secrets: SecretStore, leadId: number) => secrets.sign(`photo:${leadId}`);
export const photoUrl = (base: string, secrets: SecretStore, leadId: number, idx: number) => `${base.replace(/\/+$/, '')}/p/${leadId}/${idx}?t=${signPhoto(secrets, leadId)}`;

const hostOk = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' && PHOTO_HOSTS.includes(x.hostname); } catch { return false; } };

/** Запоминает, какой исходный адрес стоит за каждым номером фото этого лида. Старые записи заменяются. */
export function savePhotos(db: Db, leadId: number, photos: Pick<StockPhoto, 'url'>[]): void {
  db.transaction(() => {
    db.prepare('DELETE FROM concept_photos WHERE lead_id = ?').run(leadId);
    const ins = db.prepare('INSERT INTO concept_photos (lead_id, idx, url) VALUES (?,?,?)');
    photos.forEach((p, i) => { if (hostOk(p.url)) ins.run(leadId, i + 1, p.url); });
  })();
}

// Небольшой кэш в памяти (бесплатный сервер ограничен по памяти): последние картинки до ~40 МБ.
const CACHE_MAX = 40 * 1024 * 1024;
const cache = new Map<string, { type: string; body: Buffer }>();
let cacheSize = 0;
const remember = (k: string, v: { type: string; body: Buffer }) => {
  if (v.body.length > 8 * 1024 * 1024) return;
  cache.set(k, v); cacheSize += v.body.length;
  for (const [key, val] of cache) { if (cacheSize <= CACHE_MAX) break; cache.delete(key); cacheSize -= val.body.length; }
};
export const clearPhotoCache = () => { cache.clear(); cacheSize = 0; };

const UA = { 'user-agent': 'LeadHunterConceptBot/1.0 (design concept tool)', accept: 'image/avif,image/webp,image/jpeg,image/*;q=0.8' };

export async function handlePhotoRequest(db: Db, secrets: SecretStore, fetchFn: FetchFn, rawUrl: string): Promise<{ status: number; type: string; body: Buffer } | null> {
  if (!/^\/p\//.test(rawUrl)) return null;
  const deny = { status: 404, type: 'text/plain', body: Buffer.from('not found') };
  const m = /^\/p\/(\d{1,9})\/(\d{1,2})\?(?:.*&)?t=([0-9a-f]{24})(?:&.*)?$/.exec(rawUrl);
  if (!m) return deny;
  const leadId = Number(m[1]), idx = Number(m[2]);
  if (signPhoto(secrets, leadId) !== m[3]) return deny;
  const row = db.prepare('SELECT url FROM concept_photos WHERE lead_id = ? AND idx = ?').get(leadId, idx) as { url: string } | undefined;
  if (!row || !hostOk(row.url)) return deny;
  const hit = cache.get(row.url);
  if (hit) return { status: 200, ...hit };
  try {
    const res = await fetchFn(row.url, { method: 'GET', headers: UA, signal: AbortSignal.timeout(25_000) });
    const type = res.headers?.get('content-type') ?? '';
    if (!res.ok || !/^image\//i.test(type) || !res.arrayBuffer) return { status: 502, type: 'text/plain', body: Buffer.from('upstream error') };
    const body = Buffer.from(await res.arrayBuffer());
    remember(row.url, { type, body });
    return { status: 200, type, body };
  } catch {
    return { status: 502, type: 'text/plain', body: Buffer.from('upstream error') };
  }
}
