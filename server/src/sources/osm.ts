import { categoryByKey } from '../categories.js';
import { type Candidate, type FetchFn, SourceError } from './types.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

export function buildOverpassQuery(city: string, selectors: string[], limit = 300): string {
  const parts = selectors.map((sel) => `  nwr(area.a)${sel}["name"];`).join('\n');
  return `[out:json][timeout:60];
area["boundary"="administrative"]["name"="${esc(city)}"]->.a;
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
      phone: (t.phone ?? t['contact:phone'])?.trim() || undefined,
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
  let lastErr: unknown;
  for (const url of endpoints) {
    try {
      const res = await deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': deps.userAgent ?? 'LeadHunter/0.1 (personal lead research tool)' },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(90_000),
      });
      if (res.status === 429 || res.status >= 500) { lastErr = new SourceError('osm', `Overpass ${res.status} (${new URL(url).host})`, res.status); continue; }
      if (!res.ok) throw new SourceError('osm', `Overpass вернул ${res.status}`, res.status);
      return parseOverpass(await res.json(), args.city, args.category);
    } catch (e) {
      lastErr = e;
      if (e instanceof SourceError && e.status && e.status < 500 && e.status !== 429) throw e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new SourceError('osm', 'Все серверы Overpass недоступны');
}
