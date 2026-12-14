import type { Db } from './db.js';
import type { Lead } from './leads.js';
import type { StoredAnalysis } from './analyze.js';
import type { SecretStore } from './secrets.js';
import type { FetchFn } from './sources/types.js';
import { categoryByKey } from './categories.js';
import { generateText, LlmError, parseJsonLoose } from './llm.js';
import { findPhotos, PHOTO_HOSTS, type PhotoKeys, type StockPhoto } from './stockphotos.js';
import { savePhotos } from './photoproxy.js';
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
  'FULL-BLEED PHOTO SLIDESHOW: the whole first screen is a Swiper slideshow (effect "fade", 1.4s speed, autoplay 5s, loop) of 4 photos with a slow zoom, one enormous headline word sits on the photo, a fraction counter "01 / 04" and a thin progress line. Headline lines reveal with GSAP.',
  'EDITORIAL MAGAZINE COVER: the first screen looks like a magazine cover: a large brand name at the top, one tall photo in a strong rectangle (Swiper fade slideshow inside the frame), headline overlapping the frame edge, small captions, issue number, rules and folio lines. GSAP parallax on the photo while scrolling.',
  'SPLIT SCREEN: left half a typographic statement on a solid color, right half a vertical photo slideshow (Swiper "creative" or "fade" effect); on mobile it becomes a stacked poster with the slideshow on top. Sharp edges, no rounded corners.',
  'HORIZONTAL SCROLL STORY: a pinned section (GSAP ScrollTrigger) where tall photos and big words slide sideways as you scroll, after a strong first screen with a photo slideshow. Mono-spaced small labels.',
  'BRUTALIST GRID: visible thick borders, a raw modular grid, oversized grotesque type, photos placed in unequal cells, one cell is a Swiper slideshow, labels in a monospace face, flat saturated color blocks.',
  'QUIET GALLERY: lots of calm space, one large photo that changes through a Swiper slideshow with a "fade" effect, tiny perfectly set type, thin lines, vertical text along the edge, a numbered index of sections, text lines revealed with GSAP.',
  'TYPE-LED POSTER WITH PHOTO: the headline is very large (but fully readable, never cut off) on top of a full-screen photo slideshow, words reveal line by line, a marquee strip of words runs between sections (GSAP).',
  'CINEMATIC LETTERBOX: black bars top and bottom, a wide Swiper slideshow with a slow zoom, subtitle-style small caption text at the bottom, a title card feeling, sections that fade in on scroll.',
  'TACTILE WARM CRAFT: flat paper-like colors, photos in slightly rotated frames with small label tags, one friendly display face, a slideshow in a tilted frame, parallax drifting of the framed photos on scroll.',
  'OVERSIZED NUMBERS AND LAYERS: big outlined numerals, photo layers sliding over each other on load, a Swiper "creative" slideshow with diagonal sliding, asymmetric text blocks, bold uppercase labels.',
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

/** Бесплатные библиотеки с фиксированными версиями. Только эти адреса разрешены на странице концепта. */
export const LIB_SCRIPTS = [
  'https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js',
  'https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/ScrollTrigger.min.js',
  'https://cdn.jsdelivr.net/npm/swiper@11.1.14/swiper-bundle.min.js',
  'https://cdn.jsdelivr.net/npm/lenis@1.1.13/dist/lenis.min.js',
] as const;
export const LIB_STYLES = ['https://cdn.jsdelivr.net/npm/swiper@11.1.14/swiper-bundle.min.css'] as const;

export interface FontPair { display: string; text: string; link: string; note: string }
/** Проверенные пары шрифтов Google Fonts: точные названия и ссылки, чтобы модель не придумывала семейства. */
export const FONT_PAIRS: FontPair[] = [
  { display: 'Bricolage Grotesque', text: 'Instrument Sans', link: 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,300..800&family=Instrument+Sans:wght@400;500;600&display=swap', note: 'characterful modern grotesque, tight and confident' },
  { display: 'Syne', text: 'DM Sans', link: 'https://fonts.googleapis.com/css2?family=Syne:wght@500;700;800&family=DM+Sans:wght@400;500;700&display=swap', note: 'artsy wide display, clean text' },
  { display: 'Fraunces', text: 'Outfit', link: 'https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,300..700;1,9..144,300..700&family=Outfit:wght@300;400;500;600&display=swap', note: 'soft warm serif with personality, friendly sans' },
  { display: 'Cormorant Garamond', text: 'Jost', link: 'https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;1,400;1,500&family=Jost:wght@300;400;500&display=swap', note: 'elegant refined serif, geometric sans' },
  { display: 'Unbounded', text: 'Manrope', link: 'https://fonts.googleapis.com/css2?family=Unbounded:wght@300;500;700&family=Manrope:wght@300;400;500;700&display=swap', note: 'wide rounded display, use at moderate size' },
  { display: 'DM Serif Display', text: 'DM Sans', link: 'https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Sans:wght@400;500;700&display=swap', note: 'sturdy editorial serif' },
  { display: 'Archivo', text: 'Archivo', link: 'https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,100..900&display=swap', note: 'variable width grotesque: use font-stretch for condensed headlines and normal width for text' },
  { display: 'Big Shoulders Display', text: 'Barlow', link: 'https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@500;800;900&family=Barlow:wght@400;500;600&display=swap', note: 'strong condensed industrial display' },
  { display: 'Instrument Serif', text: 'Instrument Sans', link: 'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Instrument+Sans:wght@400;500;600&display=swap', note: 'modern editorial serif with italics, neutral sans' },
  { display: 'Space Grotesk', text: 'Space Mono', link: 'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;700&family=Space+Mono:wght@400;700&display=swap', note: 'technical grotesque with mono labels' },
];

const pick = <T,>(list: readonly T[], rnd: () => number) => list[Math.floor(rnd() * list.length)]!;

export interface ConceptPlan { direction: string; palette: string; fonts: FontPair; queries: string[] }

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
    `You are a top art director and front-end developer at an Awwwards "Site of the Day" level studio. You design the FIRST-SCREEN CONCEPT of a website for a real local business. A freelance designer will show it to the owner for free, and it has to make the owner say "wow, I want this". Templates and cheap-looking pages are an insult to this brief. Photography and refined motion are what make it look expensive.`,
    ``,
    `Business: ${lead.name ?? placeholder}${lead.name ? '' : ' (name unknown, use this neutral placeholder as the brand)'}. City: ${lead.city}. Kind of business: ${cat}.`,
    ...briefFacts(lead, analysis).map((f) => `Context: ${f}`),
    `Language of all visible text: ${LANG_NAME[lang]}. Natural, native-sounding copy, short and confident.`,
    ``,
    `ART DIRECTION (mandatory):`,
    `- Composition idea: ${plan.direction}`,
    `- Color mood as a starting point (adapt with taste, 3 to 4 flat colors in total, make sure text always has strong contrast): ${plan.palette}.`,
    `- Fonts, use EXACTLY these (${plan.fonts.note}). Display family for headlines: "${plan.fonts.display}". Text family: "${plan.fonts.text}". Put this exact tag in <head>: <link rel="stylesheet" href="${plan.fonts.link}">. Do not use any other font family. Headline sizes must be sensible: clamp(2.4rem, 8vw, 7.5rem) for short headlines, never so large that a word is cut off or a line breaks into single letters; use line-height 0.95 to 1.1, letter-spacing between -0.03em and 0; small labels 12 to 14px with letter-spacing 0.08em. No hairline or ultra thin weights at large sizes, and no all-caps for sentences longer than 3 words.`,
    ``,
    `NEVER do any of the following (these make it a template or look cheap):`,
    `- NO gradients of any kind: no linear-gradient, radial-gradient, conic-gradient, no gradient text, no glow, no blurred color blobs, no glassmorphism or backdrop-filter. Flat solid colors and photography only. To make text readable over a photo use a flat semi-transparent solid overlay or a solid color label.`,
    `- NO centered hero with one headline and one pill button, NO three equal feature cards, NO rounded pill buttons, NO cards with soft shadows, NO dark charcoal page with a green accent, NO icon rows, NO generic "Welcome to" copy, NO black pages with only text. The page must be full of real photography.`,
    `- NO emoji, no decorative circles or dashed rings, no empty black areas, nothing overflowing the screen. Set html, body { overflow-x: hidden } and make every element fit inside 390px wide on a phone.`,
    ``,
    `PHOTOGRAPHY (real open-license photos, already chosen for you, they are the visual backbone of the page). Copy these URLs exactly, character by character, never shorten, edit or invent one. Use ONLY these URLs, each at least once, as <img> or CSS background-image with width:100%, height:100%, object-fit: cover. Every slide and every photo area must have a solid background-color fallback and an explicit height (for example 100vh or 100svh for the hero):`,
    ...photos.map((p, i) => `${i + 1}. ${p.url}  (${p.width}x${p.height}, shows: ${p.desc})`),
    `- You may reuse a photo in several places with different crops. Add meaningful alt text in the page language.`,
    ``,
    `LIBRARIES (free, verified, load them with exactly these tags and USE them, do not hand-roll sliders or scroll effects):`,
    `<link rel="stylesheet" href="${LIB_STYLES[0]}">  (in <head>, Swiper styles)`,
    `<script src="${LIB_SCRIPTS[0]}"></script>  (GSAP, before </body>)`,
    `<script src="${LIB_SCRIPTS[1]}"></script>  (ScrollTrigger)`,
    `<script src="${LIB_SCRIPTS[2]}"></script>  (Swiper)`,
    `<script src="${LIB_SCRIPTS[3]}"></script>  (Lenis smooth scroll, optional)`,
    `- Put ONE inline <script> after those tags and guard everything with if (window.gsap) and if (window.Swiper) so the page still looks right if a library fails to load.`,
    `- The first screen is a real SLIDESHOW built with Swiper: new Swiper('.hero-swiper', { effect: 'fade', fadeEffect: { crossFade: true }, speed: 1400, loop: true, allowTouchMove: true, autoplay: { delay: 5000, disableOnInteraction: false } }) (or the "creative" effect for a more dramatic transition). The FIRST slide must be fully visible at load, because the page is screenshotted 4 seconds after load. Add a slow zoom on the active slide image with CSS transition or GSAP, a slide counter or progress line.`,
    `- Use GSAP for the entrance (headline lines or words slide up from overflow-hidden wrappers with a stagger and power4.out ease, finishing within about 2 seconds), a marquee strip, parallax on photos with ScrollTrigger, and scroll reveals. Make sure every animated element ends visible. Respect prefers-reduced-motion by skipping the animations.`,
    `- The inline script may NOT use fetch, XMLHttpRequest, WebSocket, eval, Function, import, localStorage, cookies, location, history, window.open or navigator. Only DOM, Swiper, GSAP and Lenis.`,
    ``,
    `STRUCTURE:`,
    `- The FIRST SCREEN (visible without scrolling at 1440x900 and at 390x844) is a complete striking poster: brand mark, minimal navigation (collapsed to a simple label or two words on mobile), the headline, a one line promise, one call to action, and the photo slideshow. Below it add 3 or 4 sections that continue the same visual language and use the remaining photos in unusual ways (not a gallery grid of equal squares): what they offer in general terms, a bold statement, a big call to action, a footer.`,
    `- Fully responsive. The 390px mobile layout must be designed on purpose with its own composition and thumb-friendly buttons.`,
    ``,
    `HARD RULES:`,
    `- Return ONE complete self-contained HTML document (<!doctype html> to </html>), all CSS in one <style> block plus the library tags above. No other external resources, no iframes, no forms, no other <script src>. Links go to "#".`,
    `- Add <meta name="viewport" content="width=device-width, initial-scale=1"> and the correct lang attribute. Start the document with an HTML comment naming your concept in a few words.`,
    `- Copy is neutral marketing copy only. NEVER invent addresses, phone numbers, emails, opening hours, prices, numbers, years, awards, ratings, reviews, people's names, statistics or claims about the business.`,
    `- Never use em dashes or en dashes in visible text. Keep the file under 70 KB.`,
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

const BAD_JS = /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|eval|Function|importScripts|import|require|sendBeacon|postMessage|localStorage|sessionStorage|indexedDB|cookie|Worker|navigator|srcdoc)\b|\b(?:window|document|self|top|parent)\s*\.\s*(?:location|open|write|writeln)\b|\blocation\s*[.=\[]|\bhistory\s*\.|createElement\(\s*['"`]script|\.src\s*=/i;

/** Достаёт HTML из ответа и вычищает всё, что может исполняться или грузить чужое. Разрешены только фото из списка, шрифты Google и четыре библиотеки с фиксированными адресами. */
export function sanitizeConcept(raw: string, lang: Lang, allowedUrls: string[] = []): string {
  let h = raw.trim().replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = h.search(/<!doctype html|<html/i);
  if (start > 0) h = h.slice(start);
  const end = h.toLowerCase().lastIndexOf('</html>');
  if (start < 0 || end < 0) throw new LlmError('Gemini вернул неполную страницу, попробуйте ещё раз');
  h = h.slice(0, end + 7);
  // Скрипты: оставляем только четыре известные библиотеки и один-два встроенных блока без опасных обращений. Остальное вырезаем.
  const scripts: string[] = [];
  h = h.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_m, attrs: string, body: string) => {
    const src = /\ssrc\s*=\s*["']([^"']+)["']/i.exec(' ' + attrs)?.[1];
    let tag = '';
    if (src) { if ((LIB_SCRIPTS as readonly string[]).includes(src)) tag = `<script src="${src}"></script>`; }
    else if (body.trim() && body.length < 20_000 && !BAD_JS.test(body) && scripts.filter((x) => !x.includes(' src=')).length < 2) tag = `<script>${body}</script>`;
    if (!tag) return '';
    scripts.push(tag);
    return `__SCRIPT${scripts.length - 1}__`;
  });
  // Адрес фото с тех же сайтов, но не из списка (модель исказила или выдумала), заменяем настоящим, чтобы не было битых картинок.
  if (allowedUrls.length) {
    let k = 0;
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alt = [`https://(?:${PHOTO_HOSTS.map(esc).join('|')})/[^\\s"'()<>]*`];
    const own = /^(https?:\/\/[^/]+)\/p\//.exec(allowedUrls[0]!)?.[1];
    if (own) alt.push(`${esc(own)}/p/[^\\s"'()<>]*`);
    const hostRe = new RegExp(alt.join('|'), 'g');
    h = h.replace(hostRe, (u) => (allowedUrls.includes(u) ? u : allowedUrls[k++ % allowedUrls.length]!));
  }
  // Разрешённые адреса фото временно заменяем метками, чтобы очистка их не тронула.
  const tokens = allowedUrls.map((u, i) => [u, `__IMG${i}__`] as const);
  for (const [u, t] of tokens) h = h.split(u).join(t);
  const okLinks: string[] = [...LIB_STYLES];
  h = h
    .replace(/<script\b[^>]*>/gi, '')
    .replace(/<(iframe|object|embed|form|base|frame|frameset|applet|audio|video|source|meta\s+http-equiv)\b[^>]*>/gi, '')
    .replace(/<\/(iframe|object|form|frameset|applet|audio|video|script)\s*>/gi, '')
    .replace(/<link\b[^>]*>/gi, (tag) => {
      if (!/rel=["']?stylesheet/i.test(tag)) return '';
      const href = /href=["']([^"']+)["']/i.exec(tag)?.[1] ?? '';
      return /^https:\/\/fonts\.googleapis\.com\//.test(href) || okLinks.includes(href) ? tag : '';
    })
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|srcset|xlink:href|action|formaction|poster)\s*=\s*("|')\s*(?!#|https:\/\/fonts\.)(?:javascript|data:text|vbscript|https?:|\/\/)[^"']*\2/gi, '$1=$2#$2')
    .replace(/@import\s+(?:url\()?["']?(?!https:\/\/fonts\.googleapis\.com)[^;]*;/gi, '')
    .replace(/url\(\s*["']?(?:https?:)?\/\/(?!fonts\.(?:gstatic|googleapis)\.com)[^)]*\)/gi, 'none')
    .replace(/[—–]/g, ', ');
  h = stripGradients(h).replace(/backdrop-filter\s*:[^;}"]*/gi, '');
  for (const [u, t] of tokens) h = h.split(t).join(u);
  h = h.replace(/__SCRIPT(\d+)__/g, (_m, i: string) => scripts[Number(i)] ?? '');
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

/** Фото не нашлось: без них концепт получается пустым, поэтому Gemini не тратим. */
export class NoPhotosError extends LlmError {
  constructor(public found: number) { super(`Нашлось только фото: ${found}, а нужно минимум 3`); this.name = 'NoPhotosError'; }
}

export interface ConceptDeps extends LetterDeps { photoKeys?: PhotoKeys; random?: () => number; /** Адрес фото на самом боте (номер лида, номер фото). */ photoUrl: (leadId: number, idx: number) => string }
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
  const photos = await findPhotos(d.fetch, queries, d.photoKeys ?? {}, 6);
  if (photos.length < 3) throw new NoPhotosError(photos.length);
  // 3. Идея, палитра и сама страница.
  const plan: ConceptPlan = { direction: pick(DIRECTIONS, rnd), palette: pick(PALETTES, rnd), fonts: pick(FONT_PAIRS, rnd), queries };
  // Страница ссылается на фото через адреса самого бота; исходные адреса запоминаем, бот скачает фото при показе.
  savePhotos(d.db, lead.id, photos);
  const local = photos.map((p, i) => ({ ...p, url: d.photoUrl(lead.id, i + 1) }));
  const prompt = buildConceptPrompt(lead, analysis, lang, plan, local);
  const raw = await withModels(d, (model) => generateText(d.fetch, d.apiKey, model, prompt));
  const html = sanitizeConcept(raw, lang, local.map((p) => p.url));
  const created_at = (d.now?.() ?? new Date()).toISOString();
  d.db.prepare('INSERT INTO concepts (lead_id, html, lang, created_at) VALUES (?,?,?,?) ON CONFLICT(lead_id) DO UPDATE SET html = excluded.html, lang = excluded.lang, created_at = excluded.created_at').run(lead.id, html, lang, created_at);
  return { lead_id: lead.id, html, lang, created_at, photos, direction: plan.direction.split(':')[0]! };
}

// ---------- Страница концепта и скриншоты ----------

export const signConcept = (secrets: SecretStore, id: number) => secrets.sign(`concept:${id}`);

/** Адрес страницы с подписью. Параметр r меняется с каждой новой версией, чтобы сервис скриншотов не отдавал старую картинку. */
export const conceptUrl = (base: string, secrets: SecretStore, c: Pick<Concept, 'lead_id' | 'created_at'>) =>
  `${base.replace(/\/+$/, '')}/c/${c.lead_id}?t=${signConcept(secrets, c.lead_id)}&r=${Date.parse(c.created_at) || 0}`;

/** Политика безопасности страницы концепта: скрипты только из четырёх библиотек, картинки только с самого бота, без сетевых запросов. */
export const conceptCsp = (base?: string) => `default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src https://fonts.gstatic.com data:; img-src data: 'self'${base ? ` ${base.replace(/\/+$/, '')}` : ''}; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts`;
export const CONCEPT_CSP = conceptCsp();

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
