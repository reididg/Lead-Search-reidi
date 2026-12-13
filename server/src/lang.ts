import type { Lang } from './letters.js';
import type { Lead } from './leads.js';

/**
 * Язык, на котором лучше написать компании. Только по тому, что видно в открытых данных:
 * язык её сайта, затем само название. Если признаков нет, берём язык по умолчанию (латышский).
 */

const LV_CHARS = /[āčēģīķļņšūž]/gi;
const LV_WORDS = ['un', 'ir', 'mūsu', 'par', 'ar', 'uz', 'no', 'mēs', 'jūs', 'kontakti', 'sākums', 'galvenā', 'pakalpojumi', 'cenas', 'darba', 'laiks', 'piedāvājums', 'apskatīt', 'vairāk', 'lasīt', 'sazināties', 'rezervēt', 'pasūtīt', 'adrese', 'tālrunis', 'mājaslapa', 'veikals', 'sveicināti', 'laipni', 'lūdzam', 'jums', 'visi', 'arī', 'kā', 'kas'];
const EN_WORDS = ['the', 'and', 'our', 'with', 'for', 'you', 'your', 'about', 'contact', 'services', 'home', 'welcome', 'opening', 'hours', 'book', 'read', 'more', 'from', 'we', 'are', 'is', 'of', 'to', 'in', 'on'];
const RU_WORDS = ['и', 'в', 'на', 'для', 'с', 'по', 'мы', 'вы', 'наш', 'наши', 'контакты', 'главная', 'услуги', 'цены', 'о', 'нас', 'время', 'работы', 'заказать', 'подробнее', 'добро', 'пожаловать', 'адрес', 'телефон'];

const words = (t: string) => t.toLowerCase().match(/[\p{L}]+/gu) ?? [];
const count = (ws: string[], list: string[]) => { const s = new Set(list); return ws.reduce((n, w) => n + (s.has(w) ? 1 : 0), 0); };

/** Язык текста страницы: lv, ru, en или null, если текста мало или признаки неясны. */
export function detectLang(text: string, htmlLang?: string | null): Lang | null {
  const sample = text.slice(0, 6000);
  const ws = words(sample);
  const letters = sample.match(/\p{L}/gu)?.length ?? 0;
  if (letters >= 150) {
    const cyr = sample.match(/\p{Script=Cyrillic}/gu)?.length ?? 0;
    if (cyr / letters > 0.4) return 'ru';
    const lv = (sample.match(LV_CHARS)?.length ?? 0) * 2 + count(ws, LV_WORDS) * 2;
    const en = count(ws, EN_WORDS);
    if (lv >= 6 && lv >= en) return 'lv';
    if (en >= 8 && en > lv * 1.5) return 'en';
    if (count(ws, RU_WORDS) >= 8) return 'ru';
  }
  // Атрибут lang у страниц без текста (сайты на JavaScript) часто стоит «en-US» по умолчанию, поэтому ему верим только для lv и ru.
  const l = /^(lv|ru)\b/i.exec(htmlLang ?? '')?.[1]?.toLowerCase();
  return (l as Lang | undefined) ?? null;
}

export const htmlLangOf = (html: string): string | null => /<html[^>]+\blang=["']?([a-zA-Z-]{2,10})/i.exec(html.slice(0, 5000))?.[1] ?? null;

export interface LangChoice { lang: Lang; reason: string }
const NAME_RU = { lv: 'латышском', ru: 'русском', en: 'английском' } as const;

export function pickLang(lead: Pick<Lead, 'name'>, siteLang: Lang | null | undefined, fallback: Lang = 'lv'): LangChoice {
  if (siteLang) return { lang: siteLang, reason: `сайт компании на ${NAME_RU[siteLang]} языке` };
  const name = lead.name ?? '';
  if (/\p{Script=Cyrillic}/u.test(name)) return { lang: 'ru', reason: 'название компании написано кириллицей' };
  if (LV_CHARS.test(name)) { LV_CHARS.lastIndex = 0; return { lang: 'lv', reason: 'в названии латышские буквы' }; }
  LV_CHARS.lastIndex = 0;
  return { lang: fallback, reason: 'других признаков нет, беру язык по умолчанию' };
}
