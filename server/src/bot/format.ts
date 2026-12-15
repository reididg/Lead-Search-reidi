import type { Lead } from '../leads.js';
import { categoryByKey } from '../categories.js';
import type { GoogleDetails } from '../sources/google.js';
import type { StoredAnalysis } from '../analyze.js';
import { LEGAL_LABEL } from '../legal.js';
import { formatPhone, waUrl } from '../contact.js';

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const STATUS_RU: Record<string, string> = {
  new: 'новый', snoozed: 'отложен', dismissed: 'отклонён', draft: 'черновик создан', sent: 'отправлено', reminded: 'напоминание отправлено', replied: 'ответили, выполнено', declined: 'отказ, больше не предлагаем', noreply: 'без ответа',
};

const WEB: Record<string, string> = { none: 'Сайта нет', social: 'Вместо сайта соцсеть или ссылка-визитка', site: 'Есть сайт' };

export interface LeadView { name: string; website?: string | null; phone?: string | null; address?: string | null; google: boolean }

export function viewFromLead(l: Lead, google?: GoogleDetails): LeadView {
  if (google) return { name: google.name, website: google.website ?? null, phone: google.phone ?? null, address: google.address ?? null, google: true };
  return { name: l.name ?? '(название недоступно)', website: l.website, phone: l.phone, address: l.address, google: !l.name };
}

export const REMIND_AFTER_DAYS = 3;
const dmy = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.');
const daysAgo = (iso: string, now: Date) => Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000));
const dayWord = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? 'день' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'дня' : 'дней');

export function leadText(l: Lead, v: LeadView, a?: StoredAnalysis, now = new Date()): string {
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
  if (l.wa_basis) {
    const num = l.whatsapp ? `${formatPhone(l.whatsapp)}, ` : '';
    lines.push(`WhatsApp: ${num}${l.wa_basis === 'link' ? 'владелец сам указал его' : 'мобильный номер, WhatsApp вероятен, но не проверен'}`);
  }
  if (l.status !== 'new') lines.push(`Статус: ${STATUS_RU[l.status] ?? l.status}`);
  if (l.sent_at) { const d = daysAgo(l.sent_at, now); lines.push(`Отправлено: ${dmy(l.sent_at)} (${d} ${dayWord(d)} назад)`); }
  if (l.reminded_at) { const d = daysAgo(l.reminded_at, now); lines.push(`Напоминание: ${dmy(l.reminded_at)} (${d} ${dayWord(d)} назад)`); }
  if (l.status === 'sent' && l.sent_at && daysAgo(l.sent_at, now) >= REMIND_AFTER_DAYS) lines.push('<b>Пора напомнить</b>');
  if (l.email || a) lines.push(`Юрлицо: ${esc(LEGAL_LABEL[l.legal_state])}`);
  lines.push(`<i>${v.google ? 'Данные: Google Maps' : 'Данные: OpenStreetMap, © участники OpenStreetMap'}</i>`);
  lines.push(`№${l.id}`);
  return lines.join('\n');
}

export interface Btn { text: string; data?: string; url?: string }
export const MENU_BTN: Btn = { text: '‹ Меню', data: 'h' };

/** Раздел списка: n лиды, s отправленные, r напоминания, f выполнено. */
export type Sc = 'n' | 's' | 'r' | 'f';

export const navButtons = (sc: Sc, id: number): Btn[] => [
  { text: '◀ Новее', data: `nv:${sc}:newer:${id}` },
  { text: 'Старее ▶', data: `nv:${sc}:older:${id}` },
];

/** Кнопки под карточкой лида внутри меню. sc: раздел, в котором листаем. */
export function leadButtons(l: Pick<Lead, 'id' | 'whatsapp' | 'email' | 'web_state'> & { name?: string | null }, sc: Sc): Btn[][] {
  const id = l.id;
  const rows: Btn[][] = [navButtons(sc, id)];
  if (sc === 's') {
    rows.push([{ text: 'Концепт дизайна', data: `cc:${id}` }]);
    if (l.whatsapp) rows.push([{ text: 'Напоминание в WhatsApp', data: `rw:${id}` }]);
    if (l.email) rows.push([{ text: 'Напоминание на почту', data: `rl:${id}` }]);
    rows.push([{ text: 'Поступил ответ', data: `st:${id}:replied:s` }]);
    rows.push([{ text: 'Удалить данные', data: `rm:${id}` }, MENU_BTN]);
    return rows;
  }
  if (sc === 'r') {
    rows.push([{ text: 'Поступил ответ', data: `st:${id}:replied:r` }, { text: 'Ответа нет', data: `nr:${id}` }]);
    rows.push([{ text: 'Удалить данные', data: `rm:${id}` }, MENU_BTN]);
    return rows;
  }
  if (sc === 'f') {
    rows.push([{ text: 'Удалить данные', data: `rm:${id}` }, MENU_BTN]);
    return rows;
  }
  if (l.whatsapp) rows.push([{ text: 'Сообщение в WhatsApp', data: `wa:${id}` }], [{ text: 'Открыть WhatsApp', url: waUrl(l.whatsapp) }]);
  rows.push([{ text: 'Концепт дизайна (2 картинки)', data: `cc:${id}` }]);
  if (l.name) rows.push([{ text: 'Проверить: работает ли (Google Maps)', data: `ck:${id}:${sc}` }]);
  rows.push([{ text: 'Составить письмо', data: `lt:${id}` }, { text: 'Отправил', data: `st:${id}:sent:${sc}` }]);
  if (l.web_state === 'site') rows.push([{ text: 'Проверить сайт заново', data: `an:${id}` }]);
  rows.push([{ text: 'Отклонить', data: `dm:${id}:${sc}` }, { text: 'Удалить данные', data: `rm:${id}` }]);
  rows.push([MENU_BTN]);
  return rows;
}

/** Уведомление о новом лиде: единственное, что бот присылает в чат помимо меню. */
export function notifyButtons(l: Pick<Lead, 'id' | 'whatsapp'>): Btn[][] {
  const rows: Btn[][] = [[{ text: 'Открыть в меню', data: `ld:${l.id}:n` }]];
  if (l.whatsapp) rows.push([{ text: 'Открыть WhatsApp', url: waUrl(l.whatsapp) }]);
  return rows;
}
