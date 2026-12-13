import type { Lead } from '../leads.js';
import { categoryByKey } from '../categories.js';
import type { GoogleDetails } from '../sources/google.js';
import type { StoredAnalysis } from '../analyze.js';
import { LEGAL_LABEL } from '../legal.js';

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const WEB: Record<string, string> = { none: 'Сайта нет', social: 'Вместо сайта соцсеть или ссылка-визитка', site: 'Есть сайт' };

export interface LeadView { name: string; website?: string | null; phone?: string | null; address?: string | null; google: boolean }

export function viewFromLead(l: Lead, google?: GoogleDetails): LeadView {
  if (google) return { name: google.name, website: google.website ?? null, phone: google.phone ?? null, address: google.address ?? null, google: true };
  return { name: l.name ?? '(название недоступно)', website: l.website, phone: l.phone, address: l.address, google: !l.name };
}

export function leadText(l: Lead, v: LeadView, a?: StoredAnalysis): string {
  const cat = categoryByKey(l.category)?.label ?? l.category;
  const lines = [`<b>${esc(v.name)}</b>`, `${esc(l.city)} · ${esc(cat)}`, `<b>${WEB[l.web_state]}</b>`];
  if (v.website) lines.push(esc(v.website));
  if (v.phone) lines.push(`Тел.: ${esc(v.phone)}`);
  if (v.address) lines.push(esc(v.address));
  if (a) {
    lines.push(`<b>Оценка сайта: ${a.score}/100</b> (выше значит, что сайт нужнее новый)`);
    for (const i of a.issues.slice(0, 4)) lines.push(`· ${esc(i.ru)}`);
  }
  if (l.email) lines.push(`Почта: ${esc(l.email)}`);
  if (l.email || a) lines.push(`Юрлицо: ${esc(LEGAL_LABEL[l.legal_state])}`);
  lines.push(`<i>${v.google ? 'Данные: Google Maps' : 'Данные: OpenStreetMap, © участники OpenStreetMap'}</i>`);
  lines.push(`№${l.id}`);
  return lines.join('\n');
}

export const leadButtons = (id: number) => [
  [{ text: 'Составить письмо', data: `lead:letter:${id}` }],
  [{ text: 'Отложить', data: `lead:snooze:${id}` }, { text: 'Отклонить', data: `lead:dismiss:${id}` }],
];
