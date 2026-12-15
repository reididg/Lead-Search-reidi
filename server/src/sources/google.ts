import { categoryByKey } from '../categories.js';
import { normalizeName } from '../classify.js';
import { type Candidate, type FetchFn, SourceError } from './types.js';

const URL_TEXT_SEARCH = 'https://places.googleapis.com/v1/places:searchText';

/**
 * Маска полей определяет тариф. websiteUri относится к Enterprise (35 USD за 1000, 1000 в месяц бесплатно).
 * nextPageToken нужен только для постраничной выдачи.
 */
export const TEXT_SEARCH_FIELD_MASK = 'places.id,places.displayName,places.websiteUri,places.nationalPhoneNumber,places.businessStatus,nextPageToken';

interface GPlace { id: string; displayName?: { text?: string }; websiteUri?: string; nationalPhoneNumber?: string; businessStatus?: string }

export function parseTextSearch(json: unknown, city: string, category: string): { candidates: Candidate[]; nextPageToken?: string } {
  const j = json as { places?: GPlace[]; nextPageToken?: string };
  const out: Candidate[] = [];
  for (const p of j.places ?? []) {
    if (!p.id || !p.displayName?.text) continue;
    // Нужны только работающие места: любой другой статус (закрыто навсегда, временно, нет статуса) пропускаем.
    if (p.businessStatus !== 'OPERATIONAL') continue;
    out.push({ source: 'google', ref: p.id, city, category, name: p.displayName.text, website: p.websiteUri, phone: p.nationalPhoneNumber });
  }
  return { candidates: out, nextPageToken: j.nextPageToken };
}

/** Один вызов = одна страница = один платный запрос. Вызывающий обязан сам резервировать бюджет перед каждым вызовом. */
export async function searchGooglePage(
  args: { city: string; category: string; pageToken?: string },
  deps: { fetch: FetchFn; apiKey: string },
): Promise<{ candidates: Candidate[]; nextPageToken?: string }> {
  const cat = categoryByKey(args.category);
  if (!cat) throw new SourceError('google', `Неизвестная категория: ${args.category}`);
  const body = { textQuery: `${cat.googleQuery} ${args.city}`, languageCode: 'lv', regionCode: 'LV', pageSize: 20, ...(args.pageToken ? { pageToken: args.pageToken } : {}) };
  const res = await deps.fetch(URL_TEXT_SEARCH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': deps.apiKey, 'X-Goog-FieldMask': TEXT_SEARCH_FIELD_MASK },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    // Из тела ошибки берём только текст сообщения.
    let msg = '';
    try { msg = ((await res.json()) as { error?: { message?: string } }).error?.message ?? ''; } catch { /* тело не JSON */ }
    if (res.status === 403) throw new SourceError('google', `Google отклонил ключ или API не включён: ${msg}`, 403);
    if (res.status === 429) throw new SourceError('google', 'Google: превышена квота запросов', 429);
    throw new SourceError('google', `Google вернул ${res.status}: ${msg}`, res.status);
  }
  return parseTextSearch(await res.json(), args.city, args.category);
}

const DETAILS_FIELD_MASK = 'id,displayName,websiteUri,nationalPhoneNumber,formattedAddress';

export interface GoogleDetails { name: string; website?: string; phone?: string; address?: string }

/** Живой запрос данных места по place_id. Результат показывается пользователю и в БД НЕ сохраняется. */
export async function fetchGoogleDetails(placeId: string, deps: { fetch: FetchFn; apiKey: string }): Promise<GoogleDetails> {
  const res = await deps.fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=lv`, {
    method: 'GET',
    headers: { 'X-Goog-Api-Key': deps.apiKey, 'X-Goog-FieldMask': DETAILS_FIELD_MASK },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) throw new SourceError('google', 'Место больше не существует в Google', 404);
  if (!res.ok) throw new SourceError('google', `Google вернул ${res.status}`, res.status);
  const j = (await res.json()) as { displayName?: { text?: string }; websiteUri?: string; nationalPhoneNumber?: string; formattedAddress?: string };
  return { name: j.displayName?.text ?? '(без названия)', website: j.websiteUri, phone: j.nationalPhoneNumber, address: j.formattedAddress };
}

export type OpenState = 'open' | 'closed' | 'unknown';

const STATUS_MASK = 'places.id,places.displayName,places.businessStatus';

/**
 * Работает ли место сейчас, по Google Maps. Ищет по названию и городу, берёт только совпадение по названию:
 * другое место с похожим именем не должно ни закрыть, ни «открыть» чужой лид. Ответ в БД не пишется.
 */
export async function checkOpenNow(args: { name: string; city: string }, deps: { fetch: FetchFn; apiKey: string }): Promise<OpenState> {
  const res = await deps.fetch(URL_TEXT_SEARCH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': deps.apiKey, 'X-Goog-FieldMask': STATUS_MASK },
    body: JSON.stringify({ textQuery: `${args.name} ${args.city}`, languageCode: 'lv', regionCode: 'LV', pageSize: 5 }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = ((await res.json()) as { error?: { message?: string } }).error?.message ?? ''; } catch { /* тело не JSON */ }
    if (res.status === 403) throw new SourceError('google', `Google отклонил ключ или API не включён: ${msg}`, 403);
    if (res.status === 429) throw new SourceError('google', 'Google: превышена квота запросов', 429);
    throw new SourceError('google', `Google вернул ${res.status}: ${msg}`, res.status);
  }
  const j = (await res.json()) as { places?: GPlace[] };
  const want = normalizeName(args.name);
  const same = (j.places ?? []).filter((p) => p.displayName?.text && normalizeName(p.displayName.text) === want);
  if (!same.length) return 'unknown';
  if (same.some((p) => p.businessStatus === 'OPERATIONAL')) return 'open';
  if (same.some((p) => p.businessStatus === 'CLOSED_PERMANENTLY' || p.businessStatus === 'CLOSED_TEMPORARILY')) return 'closed';
  return 'unknown';
}
