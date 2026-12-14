import type { FetchFn } from './sources/types.js';

export interface StockPhoto { url: string; width: number; height: number; desc: string; source: 'pexels' | 'commons'; credit: string }

const UA = { 'user-agent': 'LeadHunterConceptBot/1.0 (design concept tool)' };
export const PHOTO_HOSTS = ['images.pexels.com', 'upload.wikimedia.org'];

async function pexels(fetchFn: FetchFn, key: string, query: string): Promise<StockPhoto[]> {
  const res = await fetchFn(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=8&orientation=landscape&size=large`, { method: 'GET', headers: { authorization: key, ...UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return [];
  const j = (await res.json()) as { photos?: { width: number; height: number; alt?: string; photographer?: string; src?: { large2x?: string; large?: string } }[] };
  return (j.photos ?? [])
    .map((p) => ({ url: p.src?.large2x ?? p.src?.large ?? '', width: p.width, height: p.height, desc: (p.alt ?? query).slice(0, 120), source: 'pexels' as const, credit: p.photographer ?? 'Pexels' }))
    .filter((p) => /^https:\/\/images\.pexels\.com\//.test(p.url) && p.width >= p.height);
}

const BAD_TITLE = /map|logo|flag|diagram|coat of arms|icon|stamp|poster|scan|book|document|portrait of|screenshot|drawing|painting|engraving|sketch|postcard|vector|chart/i;

async function commons(fetchFn: FetchFn, query: string): Promise<StockPhoto[]> {
  const q = new URLSearchParams({
    action: 'query', generator: 'search', gsrsearch: `${query} filetype:bitmap`, gsrnamespace: '6', gsrlimit: '10',
    prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '1600', format: 'json', formatversion: '2',
  });
  const res = await fetchFn(`https://commons.wikimedia.org/w/api.php?${q.toString()}`, { method: 'GET', headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return [];
  const j = (await res.json()) as { query?: { pages?: { title: string; imageinfo?: { thumburl?: string; width: number; height: number; mime: string; extmetadata?: { Artist?: { value?: string } } }[] }[] } };
  const out: StockPhoto[] = [];
  for (const p of j.query?.pages ?? []) {
    const i = p.imageinfo?.[0];
    if (!i?.thumburl || i.mime !== 'image/jpeg' || i.width < 1400 || i.width < i.height * 1.1 || BAD_TITLE.test(p.title)) continue;
    if (!/^https:\/\/upload\.wikimedia\.org\//.test(i.thumburl)) continue;
    out.push({ url: i.thumburl, width: 1600, height: Math.round((1600 * i.height) / i.width), desc: p.title.replace(/^File:/, '').replace(/\.\w+$/, '').replace(/_/g, ' ').slice(0, 120), source: 'commons', credit: (i.extmetadata?.Artist?.value ?? 'Wikimedia Commons').replace(/<[^>]+>/g, '').slice(0, 60) });
  }
  return out;
}

/** Подбирает реальные фотографии с открытых источников: Pexels (если есть ключ), иначе Wikimedia Commons. Ничего не выдумывает: адреса берутся только из ответов сервисов. */
export async function findPhotos(fetchFn: FetchFn, queries: string[], pexelsKey: string | undefined, max = 6): Promise<StockPhoto[]> {
  const found: StockPhoto[] = [];
  const seen = new Set<string>();
  const add = (list: StockPhoto[]) => { for (const p of list) if (!seen.has(p.url) && found.length < max * 2) { seen.add(p.url); found.push(p); } };
  const perQuery = await Promise.all(queries.slice(0, 6).map(async (q) => {
    try {
      const a = pexelsKey ? await pexels(fetchFn, pexelsKey, q) : [];
      return a.length ? a : await commons(fetchFn, q);
    } catch { return [] as StockPhoto[]; }
  }));
  // По одному лучшему снимку с каждого запроса, чтобы подборка была разной, потом добираем остальными.
  for (const l of perQuery) if (l[0]) add([l[0]]);
  for (const l of perQuery) add(l.slice(1, 3));
  return found.slice(0, max);
}
