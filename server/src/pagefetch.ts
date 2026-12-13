import { isPublicUrl, type PageFetchFn } from './analyze.js';

const MAX_BYTES = 1_500_000;

/** Загрузка одной страницы: ограничение размера и времени, только публичные адреса, в том числе после редиректов. */
export const pageFetch: PageFetchFn = async (url, { timeoutMs }) => {
  const t0 = Date.now();
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; LeadHunter/0.1; single homepage check)', accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
  });
  const finalUrl = res.url || url;
  if (!isPublicUrl(finalUrl)) throw new Error('редирект на недопустимый адрес');
  const ct = res.headers.get('content-type') ?? '';
  let html = '';
  if (res.body && /text\/html|xhtml|text\/plain|^$/.test(ct)) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.length;
    }
    await reader.cancel().catch(() => {});
    html = Buffer.concat(chunks).toString('utf8');
  } else {
    await res.body?.cancel().catch(() => {});
  }
  return { status: res.status, finalUrl, html, ms: Date.now() - t0 };
};
