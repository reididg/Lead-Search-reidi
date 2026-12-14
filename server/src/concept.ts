import type { Db } from './db.js';
import type { Lead } from './leads.js';
import type { StoredAnalysis } from './analyze.js';
import type { SecretStore } from './secrets.js';
import type { FetchFn } from './sources/types.js';
import { categoryByKey } from './categories.js';
import { generateText, LlmError } from './llm.js';
import { withModels, type Lang, type LetterDeps } from './letters.js';

const LANG_NAME: Record<Lang, string> = { lv: 'Latvian', ru: 'Russian', en: 'English' };

/** Что подсказываем модели про бизнес. Только проверенное: тип, город, наличие сайта. Адреса, телефоны и отзывы в концепт не попадают. */
function briefFacts(lead: Lead, analysis?: StoredAnalysis): string[] {
  const out: string[] = [];
  if (lead.web_state === 'none') out.push('The business has no website of its own yet.');
  else if (lead.web_state === 'social') out.push('The business is present only on social networks.');
  else if (analysis?.issues.length) out.push('The business has an old website, this concept is a complete redesign.');
  return out;
}

export function buildConceptPrompt(lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  const placeholder = lang === 'ru' ? 'Ваше название' : lang === 'lv' ? 'Jūsu nosaukums' : 'Your name';
  return [
    `You are an award-winning art director and front-end designer (the level of Awwwards "Site of the Day", Locomotive, Active Theory, Studio Freight, Pentagram). Design the FIRST-SCREEN CONCEPT of a website for a real local business. A freelance designer will show it to the owner as a free concept, so it must make the owner say "wow, that is exactly us, I want this".`,
    ``,
    `Business: ${lead.name ?? placeholder}${lead.name ? '' : ' (name unknown, use this neutral placeholder as the brand)'}. City: ${lead.city}. Kind of business: ${cat}.`,
    ...briefFacts(lead, analysis).map((f) => `Context: ${f}`),
    `Language of all visible text: ${LANG_NAME[lang]}. Natural, native-sounding copy, short and confident.`,
    ``,
    `Art direction (decide on ONE strong idea for this kind of business and execute it with total commitment, never a generic template, never the "blue hero with three cards" look):`,
    `- Start by choosing a clear visual concept and a name for it in an HTML comment at the top (for example "editorial magazine", "dark cinematic luxury", "warm tactile craft", "swiss grid", "playful oversized type"). Pick what fits the kind of business and city, not what is trendy.`,
    `- Typography carries the design: huge expressive headline (clamp() between 9vw and 16vw on desktop), tight tracking, strong contrast between a display face and a quiet text face. Load fonts from Google Fonts with a single <link> (fonts.googleapis.com). Choose distinctive families (for example Fraunces, Instrument Serif, Syne, Unbounded, Bricolage Grotesque, Space Grotesk, DM Serif Display, Manrope, Cormorant, Playfair Display), never Inter or Roboto alone.`,
    `- A restrained, sophisticated palette of 3 to 4 colors with one sharp accent, real depth (layered gradients, soft shadows, subtle SVG grain via an inline SVG filter), generous whitespace, an asymmetric composition on a visible grid.`,
    `- No photos. Create the imagery yourself with inline SVG and CSS: abstract shapes, large decorative lettering, patterns, gradients, masks, geometric or organic illustrations that suit the business. It must still look rich and intentional without any photo.`,
    `- Motion, but only CSS: a refined entrance animation for the headline and elements (staggered fade and rise, clip-path reveals), a slow ambient motion of a shape or gradient, hover states. Respect prefers-reduced-motion. Animations must end in a good-looking final state within 2 seconds, because the page will be screenshotted.`,
    `- The FIRST SCREEN (what is visible without scrolling, both at 1440x900 and at 390x844) must be a complete, striking poster on its own: brand mark, navigation (simplified on mobile), the huge headline, a one line promise, a primary call to action button, and one memorable visual element. Below it add 3 to 4 short sections that continue the same language (what they offer in general categories, a strong statement or quote, a clear call to action, a footer).`,
    `- Fully responsive with media queries. The mobile version at 390px must be designed on purpose (its own composition, big type, thumb-friendly buttons), not just a squeezed desktop.`,
    ``,
    `Hard rules:`,
    `- Return ONE complete self-contained HTML document (<!doctype html> to </html>), all CSS in one <style> block. No JavaScript at all, no <script>, no external images, no iframes, no forms. Only external resource allowed: the Google Fonts stylesheet link.`,
    `- Add <meta name="viewport" content="width=device-width, initial-scale=1"> and the correct lang attribute.`,
    `- Content must be invented only as neutral marketing copy. NEVER invent: addresses, phone numbers, emails, opening hours, prices, numbers, years, awards, ratings, reviews, names of people, statistics, or claims about the business. Use general descriptions of what this kind of business offers and calls to action such as booking, contacting or visiting. Links go to "#" only.`,
    `- Never use em dashes or en dashes in any visible text.`,
    `- Keep it under 45 KB.`,
    `Return ONLY the HTML, no explanations and no markdown fences.`,
  ].join('\n');
}

/** Достаёт HTML из ответа и вычищает всё, что может исполняться или грузить чужое. */
export function sanitizeConcept(raw: string, lang: Lang): string {
  let h = raw.trim().replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = h.search(/<!doctype html|<html/i);
  if (start > 0) h = h.slice(start);
  const end = h.toLowerCase().lastIndexOf('</html>');
  if (start < 0 || end < 0) throw new LlmError('Gemini вернул неполную страницу, попробуйте ещё раз');
  h = h.slice(0, end + 7);
  h = h
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<(script|iframe|object|embed|form|base|frame|frameset|applet|audio|video|source|meta\s+http-equiv)\b[^>]*>/gi, '')
    .replace(/<\/(iframe|object|form|frameset|applet|audio|video)\s*>/gi, '')
    .replace(/<link\b[^>]*>/gi, (tag) => (/rel=["']?stylesheet/i.test(tag) && /href=["']https:\/\/fonts\.googleapis\.com\//i.test(tag) ? tag : ''))
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|xlink:href|action|formaction)\s*=\s*("|')\s*(?!#|https:\/\/fonts\.)(?:javascript|data:text|vbscript|https?:|\/\/)[^"']*\2/gi, '$1=$2#$2')
    .replace(/@import\s+(?:url\()?["']?(?!https:\/\/fonts\.googleapis\.com)[^;]*;/gi, '')
    .replace(/url\(\s*["']?(?:https?:)?\/\/(?!fonts\.(?:gstatic|googleapis)\.com)[^)]*\)/gi, 'none')
    .replace(/[—–]/g, ', ');
  if (!/<meta[^>]+name=["']viewport/i.test(h)) h = h.replace(/<head[^>]*>/i, (m) => `${m}<meta name="viewport" content="width=device-width, initial-scale=1">`);
  if (!/<meta[^>]+charset/i.test(h)) h = h.replace(/<head[^>]*>/i, (m) => `${m}<meta charset="utf-8">`);
  if (!/<html[^>]*\slang=/i.test(h)) h = h.replace(/<html/i, `<html lang="${lang}"`);
  if (h.length > 200_000) throw new LlmError('Страница получилась слишком тяжёлой, попробуйте ещё раз');
  if (h.length < 1500) throw new LlmError('Страница получилась пустой, попробуйте ещё раз');
  return h;
}

export interface Concept { lead_id: number; html: string; lang: Lang; created_at: string }

export function getConcept(db: Db, leadId: number): Concept | undefined {
  return db.prepare('SELECT lead_id, html, lang, created_at FROM concepts WHERE lead_id = ?').get(leadId) as Concept | undefined;
}

export async function generateConcept(d: LetterDeps, lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): Promise<Concept> {
  const prompt = buildConceptPrompt(lead, analysis, lang);
  const raw = await withModels(d, (model) => generateText(d.fetch, d.apiKey, model, prompt));
  const html = sanitizeConcept(raw, lang);
  const created_at = (d.now?.() ?? new Date()).toISOString();
  d.db.prepare('INSERT INTO concepts (lead_id, html, lang, created_at) VALUES (?,?,?,?) ON CONFLICT(lead_id) DO UPDATE SET html = excluded.html, lang = excluded.lang, created_at = excluded.created_at').run(lead.id, html, lang, created_at);
  return { lead_id: lead.id, html, lang, created_at };
}

// ---------- Страница концепта и скриншоты ----------

export const signConcept = (secrets: SecretStore, id: number) => secrets.sign(`concept:${id}`);

/** Адрес страницы с подписью. Параметр r меняется с каждой новой версией, чтобы сервис скриншотов не отдавал старую картинку. */
export const conceptUrl = (base: string, secrets: SecretStore, c: Pick<Concept, 'lead_id' | 'created_at'>) =>
  `${base.replace(/\/+$/, '')}/c/${c.lead_id}?t=${signConcept(secrets, c.lead_id)}&r=${Date.parse(c.created_at) || 0}`;

export const CONCEPT_CSP = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Разбор запроса /c/<id>?t=<подпись>. Возвращает ответ или null, если путь не наш. */
export function handleConceptRequest(db: Db, secrets: SecretStore, rawUrl: string): { status: number; html: string } | null {
  if (!/^\/c\//.test(rawUrl)) return null;
  const deny = { status: 404, html: '<!doctype html><meta charset="utf-8"><p>Ссылка недействительна.</p>' };
  const m = /^\/c\/(\d{1,9})\?(?:.*&)?t=([0-9a-f]{24})(?:&.*)?$/.exec(rawUrl);
  if (!m) return deny;
  const id = Number(m[1]);
  if (signConcept(secrets, id) !== m[2]) return deny;
  const c = getConcept(db, id);
  return c ? { status: 200, html: c.html } : deny;
}

export type ShotKind = 'desktop' | 'mobile';
export const SHOT: Record<ShotKind, { width: number; height: number; mobile: boolean; scale: number; label: string }> = {
  desktop: { width: 1440, height: 900, mobile: false, scale: 1, label: 'Десктоп' },
  mobile: { width: 390, height: 844, mobile: true, scale: 2, label: 'Телефон' },
};

export function screenshotApiUrl(pageUrl: string, kind: ShotKind): string {
  const s = SHOT[kind];
  const q = new URLSearchParams({
    url: pageUrl, screenshot: 'true', meta: 'false', embed: 'screenshot.url', force: 'true', type: 'jpeg',
    'viewport.width': String(s.width), 'viewport.height': String(s.height), 'viewport.deviceScaleFactor': String(s.scale), 'viewport.isMobile': String(s.mobile),
    waitUntil: 'networkidle2', waitForTimeout: '2500',
  });
  return `https://api.microlink.io/?${q.toString()}`;
}

/** Скриншот страницы через бесплатный сервис Microlink (ключ не нужен). Свой браузер на бесплатном Render не поместится в память. */
export async function takeScreenshot(fetchFn: FetchFn, pageUrl: string, kind: ShotKind): Promise<Buffer> {
  let res;
  try {
    res = await fetchFn(screenshotApiUrl(pageUrl, kind), { method: 'GET', signal: AbortSignal.timeout(75_000) });
  } catch (e) {
    throw new Error(e instanceof Error && e.name === 'TimeoutError' ? 'сервис скриншотов не ответил за 75 с' : 'нет связи с сервисом скриншотов');
  }
  const type = res.headers?.get('content-type') ?? '';
  if (!res.ok || !/^image\//.test(type) || !res.arrayBuffer) {
    if (res.status === 429) throw new Error('исчерпан дневной лимит бесплатных скриншотов (Microlink), повторите завтра');
    let why = `ответ ${res.status}`;
    try { const j = JSON.parse(await res.text()) as { message?: string }; if (j.message) why = j.message.slice(0, 120); } catch { /* оставляем код */ }
    throw new Error(`сервис скриншотов: ${why}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 2000) throw new Error('сервис скриншотов вернул пустую картинку');
  return buf;
}
