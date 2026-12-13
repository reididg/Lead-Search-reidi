import { esc, type BotCtx, type Reply } from './core.js';
import { MENU_BTN, type Btn } from './format.js';
import { BudgetExceeded } from '../budget.js';
import { fetchGoogleDetails } from '../sources/google.js';
import { getLead, setStatus, type Lead } from '../leads.js';
import { getAnalysis } from '../analyze.js';
import { analyzeLead, ensureLegal, type PipelineDeps } from '../pipeline.js';
import { generateLetter, generateWaMessage, hasBadDash, latestLetter, markDraft, type Lang, type Letter } from '../letters.js';
import { formatPhone, waLink, waUrl } from '../contact.js';
import { pickLang } from '../lang.js';
import { LlmError } from '../llm.js';
import { LEGAL_LABEL, mayEmail } from '../legal.js';
import { saveDraft } from '../mail.js';

const LANGS: Lang[] = ['lv', 'ru', 'en'];
/** Язык сообщения: явный выбор кнопкой, иначе настройка, а в режиме «авто» выбор по сайту и названию компании. */
export function resolveLang(c: BotCtx, lead: Lead, langArg?: string): { lang: Lang; notice?: string } {
  if (langArg && LANGS.includes(langArg as Lang)) return { lang: langArg as Lang };
  const s = c.settings();
  if (s.messageLanguage !== 'auto') return { lang: s.messageLanguage };
  const ch = pickLang(lead, getAnalysis(c.db, lead.id)?.facts.lang, s.defaultLanguage);
  return { lang: ch.lang, notice: `Язык выбран автоматически: ${ch.reason}. Другой язык: кнопки LV, RU, EN.` };
}

export const pipe = (c: BotCtx): PipelineDeps => ({ db: c.db, pageFetch: c.pageFetch, fetch: c.fetch, settings: c.settings });

const back = (id: number): Btn[] => [{ text: '‹ К лиду', data: `ld:${id}:a` }, MENU_BTN];

/** Название лида из Google в базе не хранится: для письма берём его живым запросом и в базу не пишем. */
async function withName(c: BotCtx, l: Lead): Promise<Lead | string> {
  if (l.name || !l.google_place_id) return l;
  const key = c.secrets.get('google_places_key');
  if (!key) return 'Название этого бизнеса хранится только в Google. Добавьте ключ Google Places (меню «Ключи»), чтобы подгрузить его для письма.';
  try {
    c.budget.reserve('places_details_enterprise');
    const d = await fetchGoogleDetails(l.google_place_id, { fetch: c.fetch, apiKey: key });
    return { ...l, name: d.name };
  } catch (e) {
    return `Не удалось подгрузить данные Google (${e instanceof BudgetExceeded ? e.reason : e instanceof Error ? e.message : 'ошибка'}).`;
  }
}

function notes(c: BotCtx, l: Lead): string[] {
  const out: string[] = [];
  if (!l.email) out.push('Почту не нашёл. Нажмите «Указать почту» или свяжитесь через WhatsApp.');
  if (l.legal_state === 'not_entity') out.push('Это не юрлицо: по закону писать без согласия нельзя, черновик не создам.');
  else if (!mayEmail(l.legal_state)) out.push('Юрлицо не подтверждено. Если это SIA или AS, подтвердите кнопкой ниже.');
  if (!c.settings().portfolioUrl) out.push('Ссылка на портфолио не задана (меню «Настройки»).');
  return out;
}

export function letterButtons(l: Lead, drafted: boolean): Btn[][] {
  const id = l.id;
  const rows: Btn[][] = [
    [{ text: drafted ? 'Черновик создан' : 'Создать черновик в Gmail', data: `dr:${id}` }],
    [{ text: 'LV', data: `lt:${id}:lv` }, { text: 'RU', data: `lt:${id}:ru` }, { text: 'EN', data: `lt:${id}:en` }],
    [{ text: 'Править тему', data: `ed:${id}:s` }, { text: 'Править текст', data: `ed:${id}:b` }],
  ];
  const fix: Btn[] = [];
  if (!l.email) fix.push({ text: 'Указать почту', data: `em:${id}` });
  if (!mayEmail(l.legal_state) && l.legal_state !== 'not_entity') fix.push({ text: 'Это SIA или AS', data: `lg:${id}:y` });
  if (l.legal_state !== 'not_entity') fix.push({ text: 'Это не юрлицо', data: `lg:${id}:n` });
  if (fix.length) rows.push(fix);
  if (drafted) rows.push([{ text: 'Отправлено', data: `st:${id}:sent` }, { text: 'Ответили', data: `st:${id}:replied` }, { text: 'Отказ', data: `st:${id}:declined` }]);
  rows.push(back(id));
  return rows;
}

export function letterPreview(c: BotCtx, l: Lead, letter: Letter, notice?: string): Reply {
  const lines = [
    ...(notice ? [`<i>${esc(notice)}</i>`, ''] : []),
    `<b>Письмо для №${l.id}${l.name ? `, ${esc(l.name)}` : ''}</b> (${letter.lang.toUpperCase()})`,
    `Кому: ${l.email ? esc(l.email) : 'адрес не найден'} · ${esc(LEGAL_LABEL[l.legal_state])}`,
    '',
    `<b>Тема:</b> ${esc(letter.subject)}`,
    '',
    esc(letter.body),
    '',
    '<i>Письмо уходит только после того, как вы сами откроете черновик в Gmail и нажмёте «Отправить».</i>',
    ...notes(c, l).map((n) => `⚠ ${esc(n)}`),
  ];
  return { text: lines.join('\n'), image: 'letter', buttons: letterButtons(l, !!letter.draft_at) };
}

const fail = (id: number, text: string): Reply => ({ text, image: 'letter', buttons: [back(id)] });

export async function makeLetter(c: BotCtx, id: number, langArg?: string): Promise<Reply> {
  let lead = getLead(c.db, id);
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (lead.status === 'declined') return fail(id, `№${id}: компания отказалась, больше ей ничего не предлагаем.`);
  const apiKey = c.secrets.has('gemini_api_key') ? c.secrets.get('gemini_api_key') : undefined;
  if (!apiKey) return fail(id, 'Для писем нужен ключ Gemini: меню «Ключи», пункт «Gemini».');

  if (lead.web_state === 'site' && !getAnalysis(c.db, id)) {
    const out = await analyzeLead(pipe(c), lead).catch(() => null);
    if (out) lead = out.lead;
  } else {
    await ensureLegal(pipe(c), lead).catch(() => null);
    lead = getLead(c.db, id)!;
  }
  const named = await withName(c, lead);
  if (typeof named === 'string') return fail(id, named);
  const { lang, notice } = resolveLang(c, named, langArg);
  try {
    const letter = await generateLetter(
      { db: c.db, fetch: c.fetch, apiKey, settings: c.settings, saveModel: (m) => { c.update({ geminiModel: m }); } },
      named, getAnalysis(c.db, id), lang,
    );
    return letterPreview(c, named, letter, notice);
  } catch (e) {
    return fail(id, `Не получилось составить письмо: ${esc(e instanceof LlmError || e instanceof Error ? e.message : 'ошибка')}`);
  }
}

/** Показать последнее письмо без повторной генерации. */
export function showLetter(c: BotCtx, id: number, notice?: string): Reply {
  const lead = getLead(c.db, id), letter = latestLetter(c.db, id);
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (!letter) return fail(id, 'Письма ещё нет.');
  return letterPreview(c, lead, letter, notice);
}

export async function makeDraft(c: BotCtx, id: number): Promise<{ toast?: string; screen: Reply }> {
  const lead = getLead(c.db, id);
  if (!lead) return { toast: 'Лид не найден', screen: { text: 'Такого лида нет.', buttons: [[MENU_BTN]] } };
  const letter = latestLetter(c.db, id);
  if (!letter) return { toast: 'Сначала составьте письмо', screen: showLetter(c, id) };
  const stop = (toast: string, text: string) => ({ toast, screen: letterPreview(c, lead, letter, text) });
  if (lead.status === 'declined') return stop('Компания отказалась', 'Компания отказалась, письмо не создаю.');
  if (letter.draft_at) return stop('Черновик уже создан', 'Черновик уже создан, проверьте Gmail.');
  if (!lead.email) return stop('Нет адреса почты', 'Нет адреса почты. Нажмите «Указать почту».');
  if (!mayEmail(lead.legal_state)) {
    return stop('Не юрлицо', lead.legal_state === 'not_entity'
      ? 'Это не юрлицо. Холодные письма физлицам без согласия запрещены, черновик не создан.'
      : 'Юрлицо не подтверждено, черновик не создан. Если уверены, что это SIA или AS, нажмите «Это SIA или AS».');
  }
  if (hasBadDash(letter.subject) || hasBadDash(letter.body.replace(/https?:\/\/\S+/g, ''))) return stop('Тире в тексте', 'В письме есть длинное или среднее тире, уберите его через «Править».');
  if (!c.secrets.has('gmail_address') || !c.secrets.has('gmail_app_password')) return stop('Нет доступа к Gmail', 'Для черновиков нужен Gmail: меню «Ключи», пункты «Gmail».');
  const user = c.secrets.get('gmail_address')!;
  try {
    await saveDraft(user, c.secrets.get('gmail_app_password')!, {
      from: `${c.settings().senderName} <${user}>`, to: lead.email, subject: letter.subject, body: letter.body,
    }, c.imap);
  } catch (e) {
    return stop('Черновик не создан', `Черновик не создан. ${e instanceof Error ? e.message : 'Ошибка'}`);
  }
  markDraft(c.db, letter.id);
  setStatus(c.db, id, 'draft');
  return { toast: 'Черновик создан', screen: letterPreview(c, getLead(c.db, id)!, { ...letter, draft_at: new Date().toISOString() }, 'Черновик лежит в Gmail, раздел «Черновики». Проверьте письмо и отправьте сами, потом отметьте результат.') };
}

// ---------- Сообщение в WhatsApp ----------

export function waButtons(l: Lead, letter: Letter): Btn[][] {
  const id = l.id;
  const link = l.whatsapp ? (waLink(l.whatsapp, letter.body) ?? waUrl(l.whatsapp)) : null;
  const rows: Btn[][] = [];
  if (link) rows.push([{ text: 'Открыть WhatsApp с текстом', url: link }]);
  rows.push([{ text: 'LV', data: `wa:${id}:lv` }, { text: 'RU', data: `wa:${id}:ru` }, { text: 'EN', data: `wa:${id}:en` }]);
  rows.push([{ text: 'Править текст', data: `ed:${id}:w` }]);
  if (!mayEmail(l.legal_state) && l.legal_state !== 'not_entity') rows.push([{ text: 'Это SIA или AS', data: `lg:${id}:yw` }]);
  rows.push([{ text: 'Отправлено', data: `st:${id}:sent` }, { text: 'Ответили', data: `st:${id}:replied` }, { text: 'Отказ', data: `st:${id}:declined` }]);
  rows.push(back(id));
  return rows;
}

export function waPreview(c: BotCtx, l: Lead, letter: Letter, notice?: string): Reply {
  const tooLong = l.whatsapp ? waLink(l.whatsapp, letter.body) === null : false;
  const lines = [
    ...(notice ? [`<i>${esc(notice)}</i>`, ''] : []),
    `<b>Сообщение для №${l.id}${l.name ? `, ${esc(l.name)}` : ''}</b> (${letter.lang.toUpperCase()})`,
    l.whatsapp ? `Номер: ${esc(formatPhone(l.whatsapp))} · ${l.wa_basis === 'link' ? 'WhatsApp указан владельцем' : 'мобильный, WhatsApp вероятен, но не проверен'}` : 'Номера для WhatsApp нет',
    '',
    `<code>${esc(letter.body)}</code>`,
    '',
    '<i>Нажмите «Открыть WhatsApp с текстом»: чат откроется с готовым сообщением, останется нажать «Отправить». Бот сам ничего не отправляет.</i>',
    ...(tooLong ? ['⚠ Текст слишком длинный для ссылки: чат откроется пустым, скопируйте текст выше (нажмите на него).'] : []),
    ...(mayEmail(l.legal_state) ? [] : [`⚠ ${esc(LEGAL_LABEL[l.legal_state])}. ${l.legal_state === 'not_entity' ? 'Писать физлицам без согласия нельзя.' : 'Если это SIA или AS, подтвердите кнопкой ниже.'}`]),
    ...(c.settings().portfolioUrl ? [] : ['⚠ Ссылка на портфолио не задана (меню «Настройки»).']),
  ];
  return { text: lines.join('\n'), image: 'letter', buttons: waButtons(l, letter) };
}

export function showWa(c: BotCtx, id: number, notice?: string): Reply {
  const lead = getLead(c.db, id), letter = latestLetter(c.db, id, 'wa');
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (!letter) return fail(id, 'Сообщения ещё нет.');
  return waPreview(c, lead, letter, notice);
}

export async function makeWa(c: BotCtx, id: number, langArg?: string): Promise<Reply> {
  let lead = getLead(c.db, id);
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (lead.status === 'declined') return fail(id, `№${id}: компания отказалась, больше ей ничего не предлагаем.`);
  if (!lead.whatsapp) return fail(id, 'Номера для WhatsApp у этого лида нет.');
  const apiKey = c.secrets.has('gemini_api_key') ? c.secrets.get('gemini_api_key') : undefined;
  if (!apiKey) return fail(id, 'Для сообщений нужен ключ Gemini: меню «Ключи», пункт «Gemini».');

  if (lead.web_state === 'site' && !getAnalysis(c.db, id)) {
    const out = await analyzeLead(pipe(c), lead).catch(() => null);
    if (out) lead = out.lead;
  } else {
    await ensureLegal(pipe(c), lead).catch(() => null);
    lead = getLead(c.db, id)!;
  }
  if (lead.legal_state === 'not_entity') return fail(id, 'Это не юрлицо: по закону писать без согласия нельзя, сообщение не создаю.');
  const named = await withName(c, lead);
  if (typeof named === 'string') return fail(id, named);
  const { lang, notice } = resolveLang(c, named, langArg);
  try {
    const m = await generateWaMessage(
      { db: c.db, fetch: c.fetch, apiKey, settings: c.settings, saveModel: (x) => { c.update({ geminiModel: x }); } },
      named, getAnalysis(c.db, id), lang,
    );
    return waPreview(c, named, m, notice);
  } catch (e) {
    return fail(id, `Не получилось составить сообщение: ${esc(e instanceof LlmError || e instanceof Error ? e.message : 'ошибка')}`);
  }
}
