/**
 * Контакты для связи. Лид полезен, только если есть куда написать: почта или номер, на который реально можно написать в WhatsApp.
 * Проверить, что на номере есть WhatsApp, нельзя. Поэтому различаем два основания:
 *  link   : владелец сам опубликовал ссылку или тег WhatsApp (надёжно);
 *  mobile : латвийский мобильный номер (+371 2xxxxxxx). WhatsApp на нём вероятен, но не проверен.
 * Городские номера (6xxxxxxx и т.п.) не считаются.
 */
export type WaBasis = 'link' | 'mobile';
export interface WaContact { number: string | null; basis: WaBasis }

const digits = (s: string) => s.replace(/\D+/g, '');

/** Латвийский мобильный номер -> 371XXXXXXXX или null. */
export function latvianMobile(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let d = digits(raw);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 8 && d.startsWith('2')) return `371${d}`;
  if (d.length === 11 && d.startsWith('3712')) return d;
  return null;
}

/** Номер из ссылки wa.me / api.whatsapp.com / whatsapp://send. */
export function waFromLink(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const m = /(?:wa\.me\/|api\.whatsapp\.com\/send\/?\?(?:[^"'\s]*&)?phone=|whatsapp:\/\/send\?(?:[^"'\s]*&)?phone=|web\.whatsapp\.com\/send\/?\?(?:[^"'\s]*&)?phone=)\+?(\d{8,15})/i.exec(raw);
  return m?.[1] ?? null;
}

/** Из полей кандидата: сначала явный WhatsApp, потом мобильный номер. */
export function deriveWa(fields: { whatsapp?: string; website?: string; phone?: string }): WaContact | null {
  const explicit = fields.whatsapp ? digits(fields.whatsapp.split(';')[0]!) : null;
  if (explicit && explicit.length >= 8 && explicit.length <= 15) return { number: explicit.length === 8 && explicit.startsWith('2') ? `371${explicit}` : explicit, basis: 'link' };
  const link = waFromLink(fields.website) ?? waFromLink(fields.whatsapp);
  if (link) return { number: link, basis: 'link' };
  for (const p of (fields.phone ?? '').split(/[;,/]/)) {
    const m = latvianMobile(p);
    if (m) return { number: m, basis: 'mobile' };
  }
  return null;
}

/** Номера и WhatsApp-ссылки из текста и HTML страницы. */
export function waFromPage(html: string): WaContact | null {
  const link = waFromLink(html);
  if (link) return { number: link, basis: 'link' };
  const cands: string[] = [];
  for (const m of html.matchAll(/tel:\s*([+\d][\d\s().-]{6,18})/gi)) cands.push(m[1]!);
  for (const m of html.matchAll(/(?:\+|00)\s*371[\s-]*(2[\d\s-]{7,10})/g)) cands.push(`+371${m[1]}`);
  for (const m of html.matchAll(/(?:tel|tālr|tālrunis|mob|mobilais|phone|whatsapp|тел|телефон)[^\d+<]{0,12}((?:\+|00)?[\d][\d\s-]{6,16})/gi)) cands.push(m[1]!);
  for (const c of cands) {
    const n = latvianMobile(c);
    if (n) return { number: n, basis: 'mobile' };
  }
  return null;
}

export const formatPhone = (n: string) => (n.startsWith('371') && n.length === 11 ? `+371 ${n.slice(3, 5)} ${n.slice(5, 8)} ${n.slice(8)}` : `+${n}`);

export const waUrl = (n: string) => `https://wa.me/${n}`;

/** Ссылка, которая открывает WhatsApp с уже набранным текстом. Слишком длинную Telegram в кнопке не примет, тогда null. */
export function waLink(n: string, text: string): string | null {
  const url = `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
  return url.length <= 1900 ? url : null;
}
