import type { Lead } from './leads.js';
import { categoryByKey } from './categories.js';
import { generateImage, generateText, listImageModels, LlmError, parseJsonLoose, type GenImage } from './llm.js';
import { stripDashes, withModels, type Lang, type LetterDeps } from './letters.js';

const LANG_NAME: Record<Lang, string> = { lv: 'Latvian', ru: 'Russian', en: 'English' };

/** Разные композиции: каждый раз другая, чтобы концепты не походили друг на друга. */
export const DIRECTIONS = [
  'full-bleed cinematic photograph as the background of the whole first screen, the headline set huge in the lower left over a flat dark label, a thin slide counter "01 / 04" and a progress line',
  'editorial magazine cover: masthead-size brand name on top, one tall photograph in a sharp rectangle, headline overlapping the photo edge, small captions, issue number, thin rules',
  'split screen: left half a flat color block with a large typographic statement, right half a tall full-height photograph, sharp edges, no rounded corners',
  'brutalist modular grid with thick black borders, oversized grotesque type, photographs placed in unequal cells, one flat saturated color block, small monospace labels',
  'quiet gallery: lots of calm space, one large photograph, tiny perfectly set type, thin lines, vertical text along the edge, a numbered section index',
  'type-led poster: very large headline over a full-screen photograph, a flat color strip with a row of words, minimal navigation',
  'cinematic letterbox: black bars top and bottom, a wide photograph, subtitle-style small caption at the bottom, a title-card feeling',
  'tactile warm craft: flat paper-like colors, photographs in slightly rotated frames with small label tags, one friendly display typeface',
  'oversized outlined numerals layered over a photograph, asymmetric text blocks, bold uppercase labels, flat color accents',
  'asymmetric two-photo collage on a flat colored background, headline set between the photos, small circular "scroll" badge, thin border frame',
] as const;

export const PALETTES = [
  'warm off-white paper, near-black ink, one vermilion red accent',
  'deep ink navy, bone white, a single saffron yellow accent',
  'terracotta, sand and cream with dark brown text',
  'pure black and white, high contrast, one electric blue accent',
  'olive and cream with a rust orange accent',
  'pale stone grey, charcoal, and a bright coral accent',
  'deep burgundy, blush pink and ivory',
  'cobalt blue and off-white with black text',
  'forest bottle green with warm beige and a brass gold accent',
  'cream, espresso brown and a muted mustard accent',
] as const;

export const TYPE_MOODS = [
  'a characterful modern grotesque for headlines (like Bricolage Grotesque) with a clean sans for text',
  'a wide artsy display sans (like Syne) with a clean sans for text',
  'a soft warm serif with personality (like Fraunces) with a friendly sans for text',
  'an elegant refined serif (like Cormorant Garamond) with a geometric sans for text',
  'a sturdy editorial serif (like DM Serif Display) with a clean sans for text',
  'a strong condensed display sans (like Big Shoulders Display) with a neutral sans for text',
  'a modern editorial serif with italics (like Instrument Serif) with a neutral sans for text',
  'a technical grotesque (like Space Grotesk) with small monospace labels',
] as const;

const pick = <T,>(list: readonly T[], rnd: () => number) => list[Math.floor(rnd() * list.length)]!;

/** Что рисовать на фото: общий предмет по типу бизнеса. */
const SUBJECTS: Record<string, string> = {
  cafe: 'a cozy cafe interior, coffee and pastries, warm natural light',
  restaurant: 'a restaurant interior and a beautifully plated dish',
  salon: 'a stylish beauty salon interior, a hairdresser at work, tools and mirrors',
  autoservice: 'a clean modern car workshop, a mechanic at work, a car on a lift',
  clinic: 'a bright modern clinic interior, calm and clean, friendly atmosphere',
  gym: 'a modern gym interior, an athlete training, dramatic light',
  hotel: 'a cozy guest house bedroom and old town street atmosphere',
  florist: 'fresh flower bouquets in a florist shop, natural light',
  lawyer: 'a refined law office interior, desk, books, calm professional atmosphere',
  photo: 'a photographer at work, camera, studio light, a portrait session',
};

export interface Copy { brand: string; headline: string; sub: string; cta: string; nav: string[] }

export function buildCopyPrompt(lead: Lead, lang: Lang): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  return [
    `Write the short text for the first screen of a website for a local business in ${lead.city}, Latvia. Kind of business: ${cat}. Business name: ${lead.name ?? '(unknown, invent a short neutral placeholder brand)'}.`,
    `Language: ${LANG_NAME[lang]}, native sounding, spelled correctly with all diacritics.`,
    `Return JSON only: {"brand": "business name", "headline": "2 to 5 words, strong and specific to this kind of business", "sub": "one short line, max 12 words", "cta": "1 to 2 words button label", "nav": ["3 or 4 single-word menu items"]}.`,
    `Never invent addresses, phone numbers, prices, hours, years, awards or numbers. No dashes.`,
  ].join('\n');
}

const FALLBACK_COPY: Record<Lang, Omit<Copy, 'brand'>> = {
  lv: { headline: 'Vieta, kur gribas atgriezties', sub: 'Mājīga atmosfēra un rūpīga attieksme.', cta: 'Pieteikties', nav: ['Par mums', 'Piedāvājums', 'Galerija', 'Kontakti'] },
  ru: { headline: 'Место, куда хочется вернуться', sub: 'Уютная атмосфера и забота о деталях.', cta: 'Записаться', nav: ['О нас', 'Услуги', 'Галерея', 'Контакты'] },
  en: { headline: 'A place worth coming back to', sub: 'Warm atmosphere and care for every detail.', cta: 'Book now', nav: ['About', 'Offer', 'Gallery', 'Contact'] },
};

export function parseCopy(raw: string, lead: Lead, lang: Lang): Copy {
  const fb = FALLBACK_COPY[lang];
  const brand = lead.name ?? (lang === 'ru' ? 'Ваше название' : lang === 'lv' ? 'Jūsu nosaukums' : 'Your name');
  try {
    const j = parseJsonLoose(raw) as Partial<Record<keyof Copy, unknown>>;
    const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.length <= max ? stripDashes(v.trim()) : undefined);
    const nav = Array.isArray(j.nav) ? j.nav.map((x) => str(x, 20)).filter((x): x is string => !!x).slice(0, 4) : [];
    return {
      brand: lead.name ?? str(j.brand, 30) ?? brand,
      headline: str(j.headline, 50) ?? fb.headline,
      sub: str(j.sub, 90) ?? fb.sub,
      cta: str(j.cta, 20) ?? fb.cta,
      nav: nav.length >= 3 ? nav : fb.nav,
    };
  } catch { return { brand, ...fb }; }
}

export interface ConceptPlan { direction: string; palette: string; type: string; subject: string }

export function buildImagePrompt(lead: Lead, lang: Lang, copy: Copy, plan: ConceptPlan, kind: 'desktop' | 'mobile'): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  const text = [
    `Brand: "${copy.brand}"`,
    `Menu: ${copy.nav.map((n) => `"${n}"`).join(', ')}`,
    `Headline: "${copy.headline}"`,
    `Subline: "${copy.sub}"`,
    `Button: "${copy.cta}"`,
  ];
  return [
    kind === 'desktop'
      ? `Design a stunning, award-winning website: show the FIRST SCREEN of the homepage as a flat, pixel-perfect browser viewport screenshot (16:9 landscape, desktop). It must look like a real finished website from a top design studio (Awwwards Site of the Day level), not a sketch, not a wireframe, not a device mockup, not a scene with a laptop. The website fills the entire image edge to edge.`
      : `Design the MOBILE version of the exact same website: the FIRST SCREEN of the homepage as a flat, pixel-perfect phone viewport screenshot (9:16 portrait, iPhone). Same brand, same palette, same typography, same photography style and same visual idea as the reference image, with a layout redesigned on purpose for a phone: bigger type, thumb-friendly button, simplified navigation. No phone frame, the website fills the entire image edge to edge.`,
    ``,
    `Business: ${cat} in ${lead.city}, Latvia.`,
    `Visual concept: ${plan.direction}.`,
    `Colors: ${plan.palette}. Flat solid colors only.`,
    `Typography: ${plan.type}. Confident sizes, tight tracking, excellent hierarchy, generous spacing.`,
    `Photography: real, art-directed photograph of ${plan.subject}, high quality, natural light, tight editorial crop.`,
    ``,
    `Exact text to show, spelled letter for letter with correct diacritics, in ${LANG_NAME[lang]} (do not add any other words, no lorem ipsum, no gibberish text):`,
    ...text,
    ``,
    `Strict style rules: no gradients, no glow, no glassmorphism, no blurred color blobs, no drop-shadow cards, no rounded pill buttons, no stock-template look, no three equal feature cards, no icons row, no emoji, no watermark. Sharp, refined, premium, with a bold unexpected composition and perfect alignment.`,
  ].join('\n');
}

export interface ConceptImages { desktop: GenImage; mobile: GenImage; direction: string; copy: Copy; model: string }

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Рисует по очереди две картинки. Вторую (телефон) модель делает по первой, чтобы дизайн совпадал. */
export async function generateConceptImages(d: LetterDeps & { random?: () => number }, lead: Lead, lang: Lang, emit?: (note: string) => Promise<void>): Promise<ConceptImages> {
  const rnd = d.random ?? Math.random;
  // 1. Тексты на первый экран (чтобы надписи на картинке были на нужном языке и без ошибок).
  let copy: Copy;
  try {
    const raw = await withModels(d, (model) => generateText(d.fetch, d.apiKey, model, buildCopyPrompt(lead, lang), { maxTokens: 800, timeoutMs: 45_000 }));
    copy = parseCopy(raw, lead, lang);
  } catch { copy = parseCopy('', lead, lang); }
  const plan: ConceptPlan = { direction: pick(DIRECTIONS, rnd), palette: pick(PALETTES, rnd), type: pick(TYPE_MOODS, rnd), subject: SUBJECTS[lead.category] ?? 'the real place and the work of this business, authentic atmosphere' };
  // 2. Какие модели умеют рисовать у этого ключа.
  const models = await listImageModels(d.fetch, d.apiKey);
  if (!models.length) models.push('gemini-2.5-flash-image');
  const sleep = d.sleep ?? sleepReal;
  const draw = async (parts: Parameters<typeof generateImage>[3], aspect: string, first?: string): Promise<{ img: GenImage; model: string }> => {
    const order = first ? [first, ...models.filter((m) => m !== first)] : models;
    let last: unknown;
    const tried: string[] = [];
    for (const model of order.slice(0, 3)) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return { img: await generateImage(d.fetch, d.apiKey, model, parts, aspect), model }; } catch (e) {
          last = e;
          if (!(e instanceof LlmError)) throw e;
          tried.push(`${model}: ${e.message}`);
          if (e.status !== undefined && [500, 502, 503, 504].includes(e.status) && attempt === 0) { await sleep(2000); continue; }
          break;
        }
      }
    }
    const msg = [...new Set(tried)].join('; ');
    throw last instanceof LlmError ? new LlmError(tried.length > 1 ? `не удалось ни на одной модели (${msg})` : last.message, last.status) : last;
  };
  await emit?.('Рисую десктоп…');
  const a = await draw([{ text: buildImagePrompt(lead, lang, copy, plan, 'desktop') }], '16:9');
  await emit?.('Рисую телефон по тому же дизайну…');
  const b = await draw([{ inlineData: { mimeType: a.img.mime, data: a.img.data.toString('base64') } }, { text: buildImagePrompt(lead, lang, copy, plan, 'mobile') }], '9:16', a.model);
  return { desktop: a.img, mobile: b.img, direction: plan.direction.split(',')[0]!, copy, model: a.model };
}
