import type { FetchFn } from './sources/types.js';

export interface StockPhoto { url: string; width: number; height: number; desc: string; source: 'pexels' | 'unsplash' | 'pixabay' | 'commons'; credit: string }
export interface PhotoKeys { pexels?: string; unsplash?: string; pixabay?: string }
export const SOURCE_LABEL: Record<StockPhoto['source'], string> = { pexels: 'Pexels', unsplash: 'Unsplash', pixabay: 'Pixabay', commons: 'Wikimedia Commons' };

const UA = { 'user-agent': 'LeadHunterConceptBot/1.0 (design concept tool)' };
export const PHOTO_HOSTS = ['images.pexels.com', 'images.unsplash.com', 'pixabay.com', 'cdn.pixabay.com', 'upload.wikimedia.org'];

async function pexels(fetchFn: FetchFn, key: string, query: string): Promise<StockPhoto[]> {
  const res = await fetchFn(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=8&orientation=landscape&size=large`, { method: 'GET', headers: { authorization: key, ...UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return [];
  const j = (await res.json()) as { photos?: { width: number; height: number; alt?: string; photographer?: string; src?: { large2x?: string; large?: string } }[] };
  return (j.photos ?? [])
    .map((p) => ({ url: p.src?.large2x ?? p.src?.large ?? '', width: p.width, height: p.height, desc: (p.alt ?? query).slice(0, 120), source: 'pexels' as const, credit: p.photographer ?? 'Pexels' }))
    .filter((p) => /^https:\/\/images\.pexels\.com\//.test(p.url) && p.width >= p.height);
}

async function unsplash(fetchFn: FetchFn, key: string, query: string): Promise<StockPhoto[]> {
  const res = await fetchFn(`https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=8&orientation=landscape&content_filter=high`, { method: 'GET', headers: { authorization: `Client-ID ${key}`, 'accept-version': 'v1', ...UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return [];
  const j = (await res.json()) as { results?: { width: number; height: number; alt_description?: string | null; user?: { name?: string }; urls?: { raw?: string; regular?: string } }[] };
  return (j.results ?? [])
    .map((p) => {
      const raw = p.urls?.raw ?? p.urls?.regular ?? '';
      const url = raw.includes('?') ? `${raw}&w=1600&q=80&fm=jpg&fit=max` : raw;
      return { url, width: 1600, height: Math.round((1600 * p.height) / p.width), desc: (p.alt_description ?? query).slice(0, 120), source: 'unsplash' as const, credit: p.user?.name ?? 'Unsplash' };
    })
    .filter((p) => /^https:\/\/images\.unsplash\.com\//.test(p.url));
}

async function pixabay(fetchFn: FetchFn, key: string, query: string): Promise<StockPhoto[]> {
  const res = await fetchFn(`https://pixabay.com/api/?key=${encodeURIComponent(key)}&q=${encodeURIComponent(query)}&image_type=photo&orientation=horizontal&min_width=1600&safesearch=true&per_page=10`, { method: 'GET', headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return [];
  const j = (await res.json()) as { hits?: { largeImageURL?: string; imageWidth: number; imageHeight: number; tags?: string; user?: string }[] };
  return (j.hits ?? [])
    .map((p) => ({ url: p.largeImageURL ?? '', width: p.imageWidth, height: p.imageHeight, desc: (p.tags ?? query).slice(0, 120), source: 'pixabay' as const, credit: p.user ?? 'Pixabay' }))
    .filter((p) => /^https:\/\/(?:pixabay\.com|cdn\.pixabay\.com)\//.test(p.url));
}

const BAD_TITLE = /map|logo|flag|diagram|coat of arms|icon|stamp|poster|scan|book|document|portrait of|screenshot|drawing|painting|engraving|sketch|postcard|vector|chart/i;

async function commons(fetchFn: FetchFn, query: string, quality: boolean): Promise<StockPhoto[]> {
  const q = new URLSearchParams({
    action: 'query', generator: 'search', gsrsearch: `${query}${quality ? ' incategory:Quality_images' : ''} filetype:bitmap`, gsrnamespace: '6', gsrlimit: '10',
    prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '1920', format: 'json', formatversion: '2',
  });
  const res = await fetchFn(`https://commons.wikimedia.org/w/api.php?${q.toString()}`, { method: 'GET', headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return [];
  const j = (await res.json()) as { query?: { pages?: { title: string; imageinfo?: { thumburl?: string; width: number; height: number; mime: string; extmetadata?: { Artist?: { value?: string } } }[] }[] } };
  const out: StockPhoto[] = [];
  for (const p of j.query?.pages ?? []) {
    const i = p.imageinfo?.[0];
    if (!i?.thumburl || i.mime !== 'image/jpeg' || i.width < 1400 || i.width < i.height * 1.1 || BAD_TITLE.test(p.title)) continue;
    if (!/^https:\/\/upload\.wikimedia\.org\//.test(i.thumburl)) continue;
    out.push({ url: i.thumburl, width: Math.min(1920, i.width), height: Math.round((Math.min(1920, i.width) * i.height) / i.width), desc: p.title.replace(/^File:/, '').replace(/\.\w+$/, '').replace(/_/g, ' ').slice(0, 120), source: 'commons', credit: (i.extmetadata?.Artist?.value ?? 'Wikimedia Commons').replace(/<[^>]+>/g, '').slice(0, 60) });
  }
  return out;
}

/** Подбирает реальные фотографии с открытых источников: Unsplash, Pexels или Pixabay (если есть бесплатный ключ), иначе Wikimedia Commons (сначала «Quality images»). Ничего не выдумывает: адреса берутся только из ответов сервисов. */
export async function findPhotos(fetchFn: FetchFn, queries: string[], keys: PhotoKeys, max = 6): Promise<StockPhoto[]> {
  const found: StockPhoto[] = [];
  const seen = new Set<string>();
  const add = (list: StockPhoto[]) => { for (const p of list) if (!seen.has(p.url) && found.length < max * 2) { seen.add(p.url); found.push(p); } };
  const perQuery = await Promise.all(queries.slice(0, 6).map(async (q) => {
    try {
      if (keys.unsplash) { const a = await unsplash(fetchFn, keys.unsplash, q); if (a.length) return a; }
      if (keys.pexels) { const a = await pexels(fetchFn, keys.pexels, q); if (a.length) return a; }
      if (keys.pixabay) { const a = await pixabay(fetchFn, keys.pixabay, q); if (a.length) return a; }
      const best = await commons(fetchFn, q, true);
      return best.length ? best : await commons(fetchFn, q, false);
    } catch { return [] as StockPhoto[]; }
  }));
  // По одному лучшему снимку с каждого запроса, чтобы подборка была разной, потом добираем остальными.
  for (const l of perQuery) if (l[0]) add([l[0]]);
  for (const l of perQuery) add(l.slice(1, 3));
  // Проверяем, что каждая картинка реально открывается (Wikimedia, например, не отдаёт нестандартные размеры). Битые не берём.
  const alive = await Promise.all(found.map(async (p) => {
    try {
      const res = await fetchFn(p.url, { method: 'GET', headers: { ...UA, range: 'bytes=0-1023' }, signal: AbortSignal.timeout(20_000) });
      const type = res.headers?.get('content-type');
      return res.ok && (!type || /^image\//i.test(type));
    } catch { return false; }
  }));
  return found.filter((_, i) => alive[i]).slice(0, max);
}
