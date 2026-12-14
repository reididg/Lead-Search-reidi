import { esc, type BotCtx, type Reply } from './core.js';
import { MENU_BTN, type Btn } from './format.js';
import { BudgetExceeded } from '../budget.js';
import { fetchGoogleDetails } from '../sources/google.js';
import { getLead, setStatus, type Lead } from '../leads.js';
import { getAnalysis } from '../analyze.js';
import { analyzeLead, ensureLegal, type PipelineDeps } from '../pipeline.js';
import { generateLetter, generateReminder, generateWaMessage, hasBadDash, latestLetter, markDraft, type Channel, type Lang, type Letter } from '../letters.js';
import { formatPhone, waLink, waUrl } from '../contact.js';
import { pickLang } from '../lang.js';
import { LlmError } from '../llm.js';
import { LEGAL_LABEL, mayEmail } from '../legal.js';
import { saveDraft } from '../mail.js';
import { SOURCE_LABEL, type PhotoKeys } from '../stockphotos.js';
import { generateConcept, getConcept, NoPhotosError, SHOT, takeScreenshot, type Concept, type ShotKind } from '../concept.js';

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

/** Ссылка «открыть письмо в почте» только там, где письмо вообще можно отправлять: есть адрес, юрлицо, компания не отказала. */
export const canMail = (l: Lead) => !!l.email && mayEmail(l.legal_state) && l.status !== 'declined' && l.status !== 'noreply';

export function letterButtons(l: Lead, drafted: boolean, mailLink?: string): Btn[][] {
  const id = l.id;
  const unconfirmed = !mayEmail(l.legal_state) && l.legal_state !== 'not_entity' && !!l.email;
  const rows: Btn[][] = [
    // Пока юрлицо не подтверждено, письмо открыть нельзя: сначала самая заметная кнопка подтверждения.
    ...(unconfirmed ? [[{ text: 'Подтвердить: это SIA или AS', data: `lg:${id}:y` }]] : []),
    ...(mailLink && canMail(l) ? [[{ text: 'Открыть письмо в почте', url: mailLink }]] : []),
    [{ text: drafted ? 'Черновик создан' : 'Создать черновик в Gmail', data: `dr:${id}` }],
    [{ text: 'LV', data: `lt:${id}:lv` }, { text: 'RU', data: `lt:${id}:ru` }, { text: 'EN', data: `lt:${id}:en` }],
    [{ text: 'Править тему', data: `ed:${id}:s` }, { text: 'Править текст', data: `ed:${id}:b` }],
  ];
  const fix: Btn[] = [];
  if (!l.email) fix.push({ text: 'Указать почту', data: `em:${id}` });
  if (l.legal_state !== 'not_entity') fix.push({ text: 'Это не юрлицо', data: `lg:${id}:n` });
  if (fix.length) rows.push(fix);
  rows.push([{ text: 'Отправил', data: `st:${id}:sent` }, { text: 'Отказ', data: `st:${id}:declined` }]);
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
    '<i>Нажмите «Открыть письмо в почте»: Gmail откроется с готовым письмом, останется нажать «Отправить». Бот сам ничего не отправляет. После отправки нажмите «Отправил».</i>',
    ...notes(c, l).map((n) => `⚠ ${esc(n)}`),
  ];
  return { text: lines.join('\n'), image: 'letter', buttons: letterButtons(l, !!letter.draft_at, c.mailUrl?.(letter.id)) };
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

/** Короткий экран вместо длинного письма: иначе пояснение остаётся выше видимой части и кажется, что кнопка «ничего не делает». */
function legalAsk(l: Lead, re: boolean): Reply {
  return {
    image: 'letter',
    text: [
      '<b>Сначала подтвердите, что это юрлицо</b>',
      `Компанию №${l.id}${l.name ? `, ${esc(l.name)}` : ''} не удалось найти в реестре предприятий Латвии, поэтому неизвестно, юрлицо это (SIA, AS) или физлицо (IK, самозанятый). Холодные письма физлицам без согласия писать нельзя.`,
      '',
      'Если на сайте, в соцсети или на картах указано SIA или AS, подтвердите: после этого появится кнопка «Открыть письмо в почте».',
    ].join('\n'),
    buttons: [
      [{ text: 'Да, это SIA или AS', data: re ? `lg:${l.id}:yrl` : `lg:${l.id}:y` }],
      [{ text: 'Нет, это не юрлицо', data: `lg:${l.id}:n` }],
      [{ text: '‹ Назад к письму', data: re ? `rl:${l.id}` : `lt:${l.id}` }],
    ],
  };
}

export async function makeDraft(c: BotCtx, id: number, channel: 'email' | 'email_re' = 'email'): Promise<{ toast?: string; screen: Reply }> {
  const lead = getLead(c.db, id);
  if (!lead) return { toast: 'Лид не найден', screen: { text: 'Такого лида нет.', buttons: [[MENU_BTN]] } };
  const re = channel === 'email_re';
  const letter = latestLetter(c.db, id, channel);
  if (!letter) return { toast: re ? 'Сначала составьте напоминание' : 'Сначала составьте письмо', screen: re ? showReminder(c, id, 'email') : showLetter(c, id) };
  const show = (l: Lead, ltr: Letter, notice: string) => (re ? reminderPreview(c, l, ltr, 'email', notice) : letterPreview(c, l, ltr, notice));
  const stop = (toast: string, text: string) => ({ toast, screen: show(lead, letter, text) });
  if (lead.status === 'declined') return stop('Компания отказалась', 'Компания отказалась, письмо не создаю.');
  if (letter.draft_at) return stop('Черновик уже создан', 'Черновик уже создан, проверьте Gmail.');
  if (!lead.email) return stop('Нет адреса почты', 'Нет адреса почты. Нажмите «Указать почту».');
  if (lead.legal_state === 'not_entity') return stop('Не юрлицо', 'Это не юрлицо. Холодные письма физлицам без согласия запрещены, черновик не создан.');
  if (!mayEmail(lead.legal_state)) return { toast: 'Сначала подтвердите юрлицо', screen: legalAsk(lead, re) };
  if (hasBadDash(letter.subject) || hasBadDash(letter.body.replace(/https?:\/\/\S+/g, ''))) return stop('Тире в тексте', 'В письме есть длинное или среднее тире, уберите его через «Править».');
  if (!c.secrets.has('gmail_address') || !c.secrets.has('gmail_app_password')) return stop('Нет доступа к Gmail', 'Для черновиков нужен Gmail: меню «Ключи», пункты «Gmail».');
  try {
    const user = c.secrets.get('gmail_address')!;
    await saveDraft(user, c.secrets.get('gmail_app_password')!, {
      from: `${c.settings().senderName} <${user}>`, to: lead.email, subject: letter.subject, body: letter.body,
    }, c.imap);
  } catch (e) {
    return stop('Черновик не создан', `Черновик не создан. ${e instanceof Error ? e.message : 'Ошибка'}`);
  }
  markDraft(c.db, letter.id);
  if (!re) setStatus(c.db, id, 'draft');
  const done = { ...letter, draft_at: new Date().toISOString() };
  return { toast: 'Черновик создан', screen: show(getLead(c.db, id)!, done, re ? 'Черновик лежит в Gmail, раздел «Черновики». Отправьте его сами, потом нажмите «Отправил напоминание».' : 'Черновик лежит в Gmail, раздел «Черновики». Проверьте письмо и отправьте сами, потом нажмите «Отправил».') };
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
  rows.push([{ text: 'Отправил', data: `st:${id}:sent` }, { text: 'Отказ', data: `st:${id}:declined` }]);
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

// ---------- Напоминания ----------

export type RemindKind = 'wa' | 'email';
const reChannel = (k: RemindKind): Channel => (k === 'wa' ? 'wa_re' : 'email_re');
const reCode = (k: RemindKind) => (k === 'wa' ? 'rw' : 'rl');

export function reminderButtons(l: Lead, letter: Letter, kind: RemindKind, mailLink?: string): Btn[][] {
  const id = l.id, code = reCode(kind);
  const rows: Btn[][] = [];
  if (kind === 'email' && !mayEmail(l.legal_state) && l.legal_state !== 'not_entity') rows.push([{ text: 'Подтвердить: это SIA или AS', data: `lg:${id}:y${code}` }]);
  if (kind === 'wa') {
    const link = l.whatsapp ? (waLink(l.whatsapp, letter.body) ?? waUrl(l.whatsapp)) : null;
    if (link) rows.push([{ text: 'Открыть WhatsApp с текстом', url: link }]);
  } else {
    if (mailLink && canMail(l)) rows.push([{ text: 'Открыть письмо в почте', url: mailLink }]);
    rows.push([{ text: letter.draft_at ? 'Черновик создан' : 'Создать черновик в Gmail', data: `dr:${id}:re` }]);
  }
  rows.push([{ text: 'LV', data: `${code}:${id}:lv` }, { text: 'RU', data: `${code}:${id}:ru` }, { text: 'EN', data: `${code}:${id}:en` }]);
  rows.push([{ text: 'Править текст', data: `ed:${id}:${code}` }]);
  if (kind === 'wa' && !mayEmail(l.legal_state) && l.legal_state !== 'not_entity') rows.push([{ text: 'Это SIA или AS', data: `lg:${id}:y${code}` }]);
  rows.push([{ text: 'Отправил напоминание', data: `st:${id}:reminded:s` }]);
  rows.push([{ text: '‹ К лиду', data: `ld:${id}:s` }, MENU_BTN]);
  return rows;
}

export function reminderPreview(c: BotCtx, l: Lead, letter: Letter, kind: RemindKind, notice?: string): Reply {
  const wa = kind === 'wa';
  const lines = [
    ...(notice ? [`<i>${esc(notice)}</i>`, ''] : []),
    `<b>Напоминание для №${l.id}${l.name ? `, ${esc(l.name)}` : ''}</b> (${letter.lang.toUpperCase()}, ${wa ? 'WhatsApp' : 'почта'})`,
    wa ? (l.whatsapp ? `Номер: ${esc(formatPhone(l.whatsapp))}` : 'Номера для WhatsApp нет') : `Кому: ${l.email ? esc(l.email) : 'адрес не найден'} · ${esc(LEGAL_LABEL[l.legal_state])}`,
    '',
    ...(wa ? [] : [`<b>Тема:</b> ${esc(letter.subject)}`, '']),
    wa ? `<code>${esc(letter.body)}</code>` : esc(letter.body),
    '',
    wa
      ? '<i>Нажмите «Открыть WhatsApp с текстом» и отправьте сообщение сами, потом нажмите «Отправил напоминание».</i>'
      : '<i>Нажмите «Открыть письмо в почте», отправьте письмо сами, потом нажмите «Отправил напоминание».</i>',
    ...(wa && l.whatsapp && waLink(l.whatsapp, letter.body) === null ? ['⚠ Текст слишком длинный для ссылки: чат откроется пустым, скопируйте текст выше.'] : []),
    ...(mayEmail(l.legal_state) ? [] : [`⚠ ${esc(LEGAL_LABEL[l.legal_state])}.${l.legal_state === 'not_entity' ? ' Писать физлицам без согласия нельзя.' : ' Если это SIA или AS, подтвердите кнопкой ниже.'}`]),
  ];
  return { text: lines.join('\n'), image: 'letter', buttons: reminderButtons(l, letter, kind, c.mailUrl?.(letter.id)) };
}

export function showReminder(c: BotCtx, id: number, kind: RemindKind, notice?: string): Reply {
  const lead = getLead(c.db, id), letter = latestLetter(c.db, id, reChannel(kind));
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (!letter) return fail(id, 'Напоминания ещё нет.');
  return reminderPreview(c, lead, letter, kind, notice);
}

export async function makeReminder(c: BotCtx, id: number, kind: RemindKind, langArg?: string): Promise<Reply> {
  let lead = getLead(c.db, id);
  const back2 = (text: string): Reply => ({ text, image: 'letter', buttons: [[{ text: '‹ К лиду', data: `ld:${id}:s` }, MENU_BTN]] });
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (lead.status === 'declined' || lead.status === 'noreply') return back2(`№${id}: больше ничего не предлагаем.`);
  if (kind === 'wa' && !lead.whatsapp) return back2('Номера для WhatsApp у этого лида нет.');
  if (kind === 'email' && !lead.email) return back2('Адреса почты у этого лида нет.');
  const apiKey = c.secrets.has('gemini_api_key') ? c.secrets.get('gemini_api_key') : undefined;
  if (!apiKey) return back2('Для напоминаний нужен ключ Gemini: меню «Ключи», пункт «Gemini».');
  await ensureLegal(pipe(c), lead).catch(() => null);
  lead = getLead(c.db, id)!;
  if (lead.legal_state === 'not_entity') return back2('Это не юрлицо: по закону писать без согласия нельзя, напоминание не создаю.');
  const named = await withName(c, lead);
  if (typeof named === 'string') return back2(named);
  // Язык: явный выбор кнопкой, иначе язык первого сообщения, иначе как для первого письма.
  const first = latestLetter(c.db, id, 'wa') ?? latestLetter(c.db, id, 'email');
  const explicit = langArg && LANGS.includes(langArg as Lang);
  const pick = explicit ? { lang: langArg as Lang } : first ? { lang: first.lang, notice: `Язык как в первом сообщении: ${first.lang.toUpperCase()}. Другой язык: кнопки LV, RU, EN.` } : resolveLang(c, named);
  const days = named.sent_at ? Math.max(1, Math.round((Date.now() - new Date(named.sent_at).getTime()) / 86_400_000)) : 3;
  try {
    const letter = await generateReminder(
      { db: c.db, fetch: c.fetch, apiKey, settings: c.settings, saveModel: (x) => { c.update({ geminiModel: x }); } },
      named, pick.lang, kind, days, kind === 'email' ? latestLetter(c.db, id, 'email')?.subject : undefined,
    );
    return reminderPreview(c, named, letter, kind, 'notice' in pick ? pick.notice : undefined);
  } catch (e) {
    return back2(`Не получилось составить напоминание: ${esc(e instanceof LlmError || e instanceof Error ? e.message : 'ошибка')}`);
  }
}

// ---------- Концепт сайта ----------

const photoKeys = (c: BotCtx): PhotoKeys => ({
  pexels: c.secrets.has('pexels_api_key') ? c.secrets.get('pexels_api_key') : undefined,
  unsplash: c.secrets.has('unsplash_access_key') ? c.secrets.get('unsplash_access_key') : undefined,
  pixabay: c.secrets.has('pixabay_api_key') ? c.secrets.get('pixabay_api_key') : undefined,
});

export interface ConceptResult { screen: Reply; photos: NonNullable<Reply['photos']> }

/**
 * Концепт первой страницы: модель рисует HTML, бот хранит его и отдаёт по подписанной ссылке,
 * а скриншоты (десктоп и телефон) снимает бесплатный сервис Microlink и бот присылает их в чат.
 * Название бизнеса из Google в концепт не подставляется (данные Google в базе не хранятся).
 */
export async function makeConcept(c: BotCtx, id: number, fresh: boolean, emit: (r: Reply) => Promise<void>, chatId: number): Promise<Reply> {
  const lead = getLead(c.db, id);
  const err = (text: string): Reply => ({ text: `<b>Концепт</b>\n${text}`, image: 'letter', buttons: [back(id)] });
  if (!lead) return { text: 'Такого лида нет.', buttons: [[MENU_BTN]] };
  if (lead.status === 'declined' || lead.status === 'noreply') return err(`№${id}: больше ничего не предлагаем.`);
  const apiKey = c.secrets.has('gemini_api_key') ? c.secrets.get('gemini_api_key') : undefined;
  let concept: Concept | undefined = getConcept(c.db, id);
  let info = '';
  if ((fresh || !concept) && !apiKey) return err('Нужен ключ Gemini: меню «Ключи».');
  if (!c.conceptUrl || !c.photoUrl) return err('Нужен публичный адрес сервиса (на Render он задаётся сам). Концепт без него показать нельзя.');
  if (fresh || !concept) {
    await emit({ text: '<b>Концепт</b>\nПридумываю дизайн, обычно 1-2 минуты. Потом сниму десктоп и телефон.', image: 'letter', buttons: [] });
    const { lang } = resolveLang(c, lead);
    try {
      const gen = await generateConcept(
        { db: c.db, fetch: c.fetch, apiKey: apiKey!, settings: c.settings, saveModel: (x) => { c.update({ geminiModel: x }); }, photoKeys: photoKeys(c), photoUrl: (l, i) => c.photoUrl!(l, i)! },
        lead, getAnalysis(c.db, id), lang,
      );
      concept = gen;
      info = gen.photos.length
        ? `Фото: ${gen.photos.length} шт. с открытых источников (${[...new Set(gen.photos.map((p) => SOURCE_LABEL[p.source]))].join(', ')}). Для показа концепта это подходит, для настоящего сайта проверьте лицензии.${Object.values(photoKeys(c)).some(Boolean) ? '' : ' Фото будут лучше с бесплатным ключом Unsplash, Pexels или Pixabay (меню «Ключи»).'}`
        : 'Фото найти не удалось, концепт сделан типографикой и графикой.';
    } catch (e) {
      if (e instanceof NoPhotosError) return { text: `<b>Концепт</b>\nНе нашёл достаточно фото с открытых источников (${e.found} из 3 нужных). Без фото концепт получается пустым, поэтому не запускаю Gemini.\n\nРешение: добавьте бесплатный ключ любого фотосервиса. Подойдёт тот, где у вас получится зарегистрироваться: Pixabay (ключ виден сразу после регистрации), Unsplash или Pexels.`, image: 'letter', buttons: [[{ text: 'Ключ Pixabay', data: 'k:pixabay' }, { text: 'Ключ Unsplash', data: 'k:unsplash' }], [{ text: 'Ключ Pexels', data: 'k:pexels' }], back(id)] };
      return err(`Не получилось придумать концепт: ${esc(e instanceof Error ? e.message : 'ошибка')}`);
    }
  } else {
    await emit({ text: '<b>Концепт</b>\nСнимаю скриншоты готового концепта…', image: 'letter', buttons: [] });
  }
  const url = c.conceptUrl({ lead_id: id, created_at: concept.created_at });
  if (!url) return err('Нужен публичный адрес сервиса.');
  const kinds: ShotKind[] = ['desktop', 'mobile'];
  const shots = await Promise.allSettled(kinds.map((k) => takeScreenshot(c.fetch, url, k)));
  const photos: NonNullable<Reply['photos']> = [];
  const problems: string[] = [];
  shots.forEach((r, i) => {
    if (r.status === 'fulfilled') photos.push({ data: r.value, caption: `${SHOT[kinds[i]!].label}${lead.name ? `: ${lead.name}` : ''}` });
    else problems.push(`${SHOT[kinds[i]!].label}: ${r.reason instanceof Error ? r.reason.message : 'ошибка'}`);
  });
  if (photos.length) await c.send(chatId, { photos });
  const lines = [
    `<b>Концепт для №${id}${lead.name ? `, ${esc(lead.name)}` : ''}</b> (${concept.lang.toUpperCase()})`,
    photos.length ? `Скриншоты (${photos.length}) пришли в чат отдельными сообщениями: сохраните их и приложите к сообщению в WhatsApp или к письму.` : 'Скриншоты снять не вышло, но страницу можно открыть и снять экран самому.',
    ...problems.map((p) => `⚠ ${esc(p)}`),
    ...(info ? [esc(info)] : []),
    ...(lead.name ? [] : ['Название бизнеса в концепт не подставлено (его хранит только Google), вместо него нейтральная надпись.']),
    '',
    '<i>Кнопка «Открыть страницу» показывает концепт вживую, ссылку можно отправить клиенту. «Новый вариант» придумает другой дизайн.</i>',
  ];
  return {
    text: lines.join('\n'), image: 'letter',
    buttons: [[{ text: 'Открыть страницу', url }], [{ text: 'Снять скриншоты заново', data: `cc:${id}` }, { text: 'Новый вариант', data: `ccn:${id}` }], back(id)],
  };
}
