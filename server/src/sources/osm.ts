import { categoryByKey } from '../categories.js';
import { type Candidate, type FetchFn, SourceError } from './types.js';

// Публичные серверы часто «лежат» (отвечают страницей-ошибкой с кодом 200), поэтому зеркал несколько.
export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/** «fetch failed» ничего не говорит: показываем реальную причину (ENOTFOUND, ECONNRESET, таймаут...). */
export function describeNetworkError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === 'TimeoutError') return 'нет ответа за 90 с';
  const c = (e as { cause?: { code?: string; message?: string } }).cause;
  const why = c?.code ?? c?.message;
  return why ? `${e.message} (${String(why).slice(0, 60)})` : e.message;
}

/** Достаёт короткое понятное сообщение из страницы-ошибки Overpass. */
export function overpassErrorText(body: string): string {
  const m = /Error<\/strong>:\s*([^<]+)/i.exec(body) ?? /<remark>\s*([^<]+)/i.exec(body) ?? /"remark"\s*:\s*"([^"]+)"/.exec(body);
  const text = (m?.[1] ?? body.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  return text.slice(0, 120) || 'пустой ответ';
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

export function buildOverpassQuery(city: string, selectors: string[], limit = 300): string {
  const parts = selectors.map((sel) => `  nwr(area.a)${sel}["name"];`).join('\n');
  return `[out:json][timeout:60];
(
  area["boundary"="administrative"]["name"="${esc(city)}"];
  area["boundary"="administrative"]["name:lv"="${esc(city)}"];
  area["boundary"="administrative"]["name:en"="${esc(city)}"];
  area["boundary"="administrative"]["name:ru"="${esc(city)}"];
)->.a;
(
${parts}
);
out tags center ${limit};`;
}

interface OsmElement { type: string; id: number; tags?: Record<string, string> }

export function parseOverpass(json: unknown, city: string, category: string): Candidate[] {
  const els = (json as { elements?: OsmElement[] })?.elements;
  if (!Array.isArray(els)) throw new SourceError('osm', 'Неожиданный ответ Overpass (нет elements)');
  const out: Candidate[] = [];
  for (const e of els) {
    const t = e.tags ?? {};
    const name = t.name?.trim();
    if (!name) continue;
    // Закрытые и заброшенные объекты пропускаем.
    if (t['disused'] || t['abandoned'] || t['disused:amenity'] || t['opening_hours'] === 'off') continue;
    const website = t.website ?? t['contact:website'] ?? t.url ?? t['contact:facebook'] ?? t.facebook ?? t['contact:instagram'] ?? t.instagram;
    const street = t['addr:street'];
    const address = [street && [street, t['addr:housenumber']].filter(Boolean).join(' '), t['addr:city']].filter(Boolean).join(', ') || undefined;
    out.push({
      source: 'osm', ref: `${e.type}/${e.id}`, city, category, name,
      website: website?.trim() || undefined,
      phone: [t.phone, t['contact:phone'], t.mobile, t['contact:mobile']].filter(Boolean).join(';').trim() || undefined,
      whatsapp: (t['contact:whatsapp'] ?? t.whatsapp)?.trim() || undefined,
      email: (t.email ?? t['contact:email'])?.split(';')[0]?.trim() || undefined,
      address,
    });
  }
  return out;
}

export async function searchOsm(
  args: { city: string; category: string },
  deps: { fetch: FetchFn; endpoints?: string[]; userAgent?: string },
): Promise<Candidate[]> {
  const cat = categoryByKey(args.category);
  if (!cat) throw new SourceError('osm', `Неизвестная категория: ${args.category}`);
  const query = buildOverpassQuery(args.city, cat.osm);
  const endpoints = deps.endpoints ?? OVERPASS_ENDPOINTS;
  const errors: string[] = [];
  for (const url of endpoints) {
    const host = new URL(url).host;
    try {
      const res = await deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json, */*;q=0.5', 'user-agent': deps.userAgent ?? 'LeadHunter/0.1 (personal lead research tool)' },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(90_000),
      });
      // 400 значит, что сломан сам запрос: другие серверы не помогут. Всё остальное (403 блокировка адреса, 406, 429, 5xx) относится к конкретному серверу.
      if (res.status === 400) throw new SourceError('osm', `Overpass вернул 400 (ошибка в запросе): ${overpassErrorText(await res.text())}`, 400);
      if (!res.ok) { errors.push(`${host}: код ${res.status}`); continue; }
      const body = await res.text();
      let json: unknown;
      try { json = JSON.parse(body); } catch { errors.push(`${host}: ${overpassErrorText(body)}`); continue; }
      const remark = (json as { remark?: string })?.remark;
      if (remark && !Array.isArray((json as { elements?: unknown }).elements)) { errors.push(`${host}: ${remark.slice(0, 120)}`); continue; }
      return parseOverpass(json, args.city, args.category);
    } catch (e) {
      if (e instanceof SourceError && e.status === 400) throw e;
      errors.push(`${host}: ${describeNetworkError(e)}`);
    }
  }
  throw new SourceError('osm', `все серверы OSM не ответили (${errors.join('; ')})`);
}
