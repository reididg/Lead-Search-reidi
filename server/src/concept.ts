import type { Db } from './db.js';
import type { Lead } from './leads.js';
import type { StoredAnalysis } from './analyze.js';
import type { SecretStore } from './secrets.js';
import type { FetchFn } from './sources/types.js';
import { categoryByKey } from './categories.js';
import { generateText, LlmError, parseJsonLoose } from './llm.js';
import { findPhotos, PHOTO_HOSTS, type StockPhoto } from './stockphotos.js';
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

/** Разные композиционные идеи: каждый раз выбирается другая, чтобы концепты не походили друг на друга. */
export const DIRECTIONS = [
  'FULL-BLEED PHOTO SLIDESHOW: the first screen is a cinematic slideshow of 4 photos crossfading with a slow Ken Burns zoom, one enormous word of the headline sits on the photo, with a slide counter "01 / 04" and a thin progress line that fills for each slide.',
  'EDITORIAL MAGAZINE COVER: the first screen looks like a magazine cover, masthead-sized brand name at the top, one tall photo cropped in a strong rectangle, headline overlapping the photo edge, small captions, issue number, rules and folio lines.',
  'SPLIT SCREEN: left half a huge typographic statement on a solid color, right half a vertical photo slideshow that crossfades; on mobile it becomes a stacked poster. Sharp edges, no rounded corners.',
  'HORIZONTAL FILM STRIP: a row of tall photos that slowly drifts sideways on its own (CSS marquee), a giant headline layered over them with mix-blend-mode, mono-spaced small labels.',
  'BRUTALIST GRID: visible thick borders, a raw modular grid, oversized grotesque type, photos placed in unequal cells, one cell animates through a photo slideshow, labels in a monospace face, flat saturated color blocks.',
  'MINIMAL GALLERY: lots of silence, a single large photo that slowly changes through a slideshow, tiny perfectly set type, thin lines, vertical text along the edge, a numbered index of sections.',
  'TYPE-FIRST POSTER: the headline is gigantic and fills the whole first screen, photos appear inside the letters via background-clip text or as slivers between words, slow reveal animation.',
  'CINEMATIC LETTERBOX: black bars top and bottom, a wide slideshow of photos with subtle zoom, subtitles-style small caption text at the bottom, film grain via SVG noise, a title card feeling.',
  'TACTILE WARM CRAFT: paper-like flat background colors, photos with slightly rotated frames and tape-like labels, hand-lettered feeling display type, stamps and badges made with SVG, a slideshow in a tilted frame.',
  'OVERSIZED NUMBERS AND LAYERS: big outlined numerals, photo layers sliding over each other on load, a clip-path reveal slideshow with diagonal wipes, asymmetric text blocks, bold uppercase labels.',
] as const;

/** Цветовые настроения. Стартовая точка, а не готовая тема. Тёмный фон с зелёным акцентом, как у типового шаблона, не предлагается. */
export const PALETTES = [
  'warm off-white paper, near-black ink, one vermilion red accent',
  'deep ink navy, bone white, a single saffron yellow accent',
  'terracotta, sand and cream with a dark brown for text',
  'pure black and white, high contrast, one electric blue accent',
  'olive and cream with a rust orange accent',
  'pale stone grey, charcoal, and a bright coral accent',
  'deep burgundy, blush pink and ivory',
  'cobalt blue and off-white with black text',
  'forest bottle green with warm beige and a brass gold accent',
  'cream, espresso brown and a muted mustard accent',
] as const;

const pick = <T,>(list: readonly T[], rnd: () => number) => list[Math.floor(rnd() * list.length)]!;

export interface ConceptPlan { direction: string; palette: string; queries: string[] }

/** Запросы для поиска фото, если модель не ответила: общие по типу бизнеса. */
const FALLBACK_QUERIES: Record<string, string[]> = {
  cafe: ['cafe interior', 'coffee cup table', 'pastry bakery', 'cafe window light', 'barista coffee'],
  restaurant: ['restaurant interior', 'chef plating dish', 'dining table dinner', 'restaurant kitchen', 'wine glass table'],
  salon: ['hair salon interior', 'hairdresser working', 'beauty salon mirror', 'hair styling tools', 'nail care'],
  autoservice: ['car garage workshop', 'mechanic car engine', 'car wheel tire', 'auto repair tools', 'car service lift'],
  clinic: ['modern clinic interior', 'dentist office', 'doctor reception', 'medical equipment', 'clinic waiting room'],
  gym: ['gym interior', 'weights training', 'fitness workout', 'gym equipment', 'running training'],
  hotel: ['guest house bedroom', 'hotel room interior', 'cozy lobby', 'breakfast hotel', 'old town street'],
  florist: ['florist flowers shop', 'bouquet flowers', 'flower arrangement', 'flowers vase window', 'flower market'],
  lawyer: ['law office interior', 'lawyer desk documents', 'office meeting room', 'courthouse columns', 'handshake business'],
  photo: ['photographer camera', 'photo studio lights', 'camera lens', 'photography portrait session', 'darkroom photography'],
};

export function buildPlanPrompt(lead: Lead): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  return [
    `You help an art director pick stock photography for a website concept of a local business in ${lead.city}, Latvia. Kind of business: ${cat}.`,
    `Give 5 search queries in English for a stock photo site (Pexels, Wikimedia Commons). Each query is 2 to 4 plain words, describes a real photograph (interior, detail, craft, atmosphere, product, place) that a photographer would tag, with NO brand names, NO people's names, NO text in the photo, and the five must be visually different from each other.`,
    `Return JSON only: {"queries": ["...", "...", "...", "...", "..."]}`,
  ].join('\n');
}

export function buildConceptPrompt(lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang, plan: ConceptPlan, photos: StockPhoto[]): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  const placeholder = lang === 'ru' ? 'Ваше название' : lang === 'lv' ? 'Jūsu nosaukums' : 'Your name';
  return [
    `You are a top art director and front-end designer at an Awwwards "Site of the Day" level studio (think Locomotive, Studio Freight, Active Theory, Resn, Pentagram). You design the FIRST-SCREEN CONCEPT of a website for a real local business. A freelance designer will show it to the owner for free, and it has to make the owner say "wow, I want this". Templates are an insult to this brief.`,
    ``,
    `Business: ${lead.name ?? placeholder}${lead.name ? '' : ' (name unknown, use this neutral placeholder as the brand)'}. City: ${lead.city}. Kind of business: ${cat}.`,
    ...briefFacts(lead, analysis).map((f) => `Context: ${f}`),
    `Language of all visible text: ${LANG_NAME[lang]}. Natural, native-sounding copy, short and confident.`,
    ``,
    `ART DIRECTION (mandatory, follow it, do not fall back to a standard layout):`,
    `- Composition idea: ${plan.direction}`,
    `- Color mood as a starting point (adapt it with taste, 3 to 4 flat colors in total): ${plan.palette}.`,
    `- Typography carries the personality: pick two distinctive Google Fonts families that suit this business (not Inter, Roboto, Arial or Poppins), a huge display size with clamp(), deliberate tracking, one unexpected typographic detail (outlined letters, italic swash words, vertical text, oversized numerals). One single <link> to fonts.googleapis.com.`,
    ``,
    `NEVER do any of the following (these make it a template):`,
    `- NO gradients of any kind: no linear-gradient, radial-gradient, conic-gradient, no gradient text, no glow, no blurred color blobs, no glassmorphism or backdrop-filter. Use flat solid colors and photography only. To make text readable over a photo use a flat semi-transparent solid overlay or a solid color label.`,
    `- NO centered hero with a headline and one pill button, NO three equal feature cards, NO rounded pill buttons, NO cards with soft shadows, NO dark charcoal background with a green accent, NO icon rows, NO generic "Welcome to" copy.`,
    `- NO emoji, no stock-looking decorative circles or dashed rings.`,
    ``,
    `PHOTOGRAPHY (real open-license photos, already chosen for you). Use ONLY these exact URLs, nothing else, and each at least once, as <img> or CSS background-image with object-fit: cover:`,
    ...(photos.length ? photos.map((p, i) => `${i + 1}. ${p.url}  (${p.width}x${p.height}, shows: ${p.desc})`) : ['(No photos available this time: build the whole concept purely with typography, flat color blocks and inline SVG artwork, still with the slideshow idea done using big type or color slides.)']),
    `- Crop and treat them with intent (tight crops, duotone-free, flat overlays, mix-blend-mode only with flat colors). Add meaningful alt text in the page language.`,
    ``,
    `MOTION (CSS only, there is no JavaScript on this page):`,
    `- A real SLIDESHOW on the first screen: 3 to 4 slides (photos or type slides) that crossfade or wipe on a loop using @keyframes with animation-delay (for example 6s per slide, total = slides x 6s). The FIRST slide must be fully visible at time 0, so the page looks right in a screenshot taken 2 seconds after load. Add a slow Ken Burns scale on the slide images.`,
    `- Staggered entrance animation for the headline and labels (translate + opacity, or clip-path reveals), a looping marquee strip of words or photos somewhere, hover states. Where it fits, use scroll-driven animation (animation-timeline: view()) wrapped in @supports so it degrades gracefully. Respect prefers-reduced-motion.`,
    ``,
    `STRUCTURE:`,
    `- The FIRST SCREEN (visible without scrolling at 1440x900 and at 390x844) is a complete striking poster: brand mark, minimal navigation (simplified on mobile), the huge headline, a one line promise, one call to action, the slideshow. Below it add 3 or 4 sections that continue the same visual language and use the remaining photos in unusual ways (not a gallery grid of equal squares): what they offer in general terms, a bold statement, a big call to action, a footer.`,
    `- Fully responsive. The 390px mobile layout must be designed on purpose with its own composition, big type and thumb-friendly buttons.`,
    ``,
    `HARD RULES:`,
    `- Return ONE complete self-contained HTML document (<!doctype html> to </html>), all CSS in one <style> block. No <script>, no iframes, no forms, no external resources except the one Google Fonts link and the photo URLs listed above. Links go to "#".`,
    `- Add <meta name="viewport" content="width=device-width, initial-scale=1"> and the correct lang attribute. Start the document with an HTML comment naming your concept in a few words.`,
    `- Copy is neutral marketing copy only. NEVER invent addresses, phone numbers, emails, opening hours, prices, numbers, years, awards, ratings, reviews, people's names, statistics or claims about the business.`,
    `- Never use em dashes or en dashes in visible text. Keep the file under 60 KB.`,
    `Return ONLY the HTML, no explanations and no markdown fences.`,
  ].join('\n');
}

/** Выкидывает все градиенты (в том числе вложенные скобки), заменяя на none. */
export function stripGradients(css: string): string {
  const re = /(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/gi;
  let out = '', last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    let depth = 1, i = m.index + m[0].length;
    while (i < css.length && depth > 0) { if (css[i] === '(') depth++; else if (css[i] === ')') depth--; i++; }
    out += css.slice(last, m.index) + 'none';
    last = i;
    re.lastIndex = i;
  }
  return out + css.slice(last);
}

/** Достаёт HTML из ответа и вычищает всё, что может исполняться или грузить чужое. Разрешены только перечисленные адреса фото. */
export function sanitizeConcept(raw: string, lang: Lang, allowedUrls: string[] = []): string {
  let h = raw.trim().replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = h.search(/<!doctype html|<html/i);
  if (start > 0) h = h.slice(start);
  const end = h.toLowerCase().lastIndexOf('</html>');
  if (start < 0 || end < 0) throw new LlmError('Gemini вернул неполную страницу, попробуйте ещё раз');
  h = h.slice(0, end + 7);
  // Разрешённые адреса фото временно заменяем метками, чтобы очистка их не тронула.
  const tokens = allowedUrls.map((u, i) => [u, `__IMG${i}__`] as const);
  for (const [u, t] of tokens) h = h.split(u).join(t);
  h = h
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<(script|iframe|object|embed|form|base|frame|frameset|applet|audio|video|source|meta\s+http-equiv)\b[^>]*>/gi, '')
    .replace(/<\/(iframe|object|form|frameset|applet|audio|video)\s*>/gi, '')
    .replace(/<link\b[^>]*>/gi, (tag) => (/rel=["']?stylesheet/i.test(tag) && /href=["']https:\/\/fonts\.googleapis\.com\//i.test(tag) ? tag : ''))
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|srcset|xlink:href|action|formaction|poster)\s*=\s*("|')\s*(?!#|https:\/\/fonts\.)(?:javascript|data:text|vbscript|https?:|\/\/)[^"']*\2/gi, '$1=$2#$2')
    .replace(/@import\s+(?:url\()?["']?(?!https:\/\/fonts\.googleapis\.com)[^;]*;/gi, '')
    .replace(/url\(\s*["']?(?:https?:)?\/\/(?!fonts\.(?:gstatic|googleapis)\.com)[^)]*\)/gi, 'none')
    .replace(/[—–]/g, ', ');
  h = stripGradients(h).replace(/backdrop-filter\s*:[^;}"]*/gi, '');
  for (const [u, t] of tokens) h = h.split(t).join(u);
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

export interface ConceptDeps extends LetterDeps { pexelsKey?: string; random?: () => number }
export type ConceptOut = Concept & { photos: StockPhoto[]; direction: string };

export async function generateConcept(d: ConceptDeps, lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): Promise<ConceptOut> {
  const rnd = d.random ?? Math.random;
  // 1. Запросы для поиска фото (если модель не ответила, берём общие по типу бизнеса).
  let queries: string[] = [];
  try {
    const raw = await withModels(d, (model) => generateText(d.fetch, d.apiKey, model, buildPlanPrompt(lead), { maxTokens: 800, timeoutMs: 45_000 }));
    const j = parseJsonLoose(raw) as { queries?: unknown };
    if (Array.isArray(j.queries)) queries = j.queries.filter((q): q is string => typeof q === 'string' && q.length > 2 && q.length < 60).slice(0, 6);
  } catch { /* запасные запросы ниже */ }
  if (queries.length < 3) queries = FALLBACK_QUERIES[lead.category] ?? ['small business interior', 'craft detail', 'city street riga', 'shop window', 'work table'];
  // 2. Настоящие фото с открытых источников.
  const photos = await findPhotos(d.fetch, queries, d.pexelsKey, 6);
  // 3. Идея, палитра и сама страница.
  const plan: ConceptPlan = { direction: pick(DIRECTIONS, rnd), palette: pick(PALETTES, rnd), queries };
  const prompt = buildConceptPrompt(lead, analysis, lang, plan, photos);
  const raw = await withModels(d, (model) => generateText(d.fetch, d.apiKey, model, prompt));
  const html = sanitizeConcept(raw, lang, photos.map((p) => p.url));
  const created_at = (d.now?.() ?? new Date()).toISOString();
  d.db.prepare('INSERT INTO concepts (lead_id, html, lang, created_at) VALUES (?,?,?,?) ON CONFLICT(lead_id) DO UPDATE SET html = excluded.html, lang = excluded.lang, created_at = excluded.created_at').run(lead.id, html, lang, created_at);
  return { lead_id: lead.id, html, lang, created_at, photos, direction: plan.direction.split(':')[0]! };
}

// ---------- Страница концепта и скриншоты ----------

export const signConcept = (secrets: SecretStore, id: number) => secrets.sign(`concept:${id}`);

/** Адрес страницы с подписью. Параметр r меняется с каждой новой версией, чтобы сервис скриншотов не отдавал старую картинку. */
export const conceptUrl = (base: string, secrets: SecretStore, c: Pick<Concept, 'lead_id' | 'created_at'>) =>
  `${base.replace(/\/+$/, '')}/c/${c.lead_id}?t=${signConcept(secrets, c.lead_id)}&r=${Date.parse(c.created_at) || 0}`;

export const CONCEPT_CSP = `default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data: ${PHOTO_HOSTS.map((h) => `https://${h}`).join(' ')}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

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
    waitUntil: 'networkidle2', waitForTimeout: '4000',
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
