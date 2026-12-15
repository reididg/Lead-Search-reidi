import { BudgetExceeded } from '../budget.js';
import { CATEGORIES, categoryByKey } from '../categories.js';
import { cleanCity, syncTargets } from '../targets.js';
import { browseCount, browseFirst, browseNeighbor, browsePosition, deleteLead, EMAIL_RE, getLead, markNoReply, setEmail, setLegal, setStatus, type Lead, type LeadStatus, type Scope } from '../leads.js';
import { checkOpenNow, fetchGoogleDetails } from '../sources/google.js';
import { getAnalysis } from '../analyze.js';
import { analyzeLead } from '../pipeline.js';
import { editLetter, latestLetter } from '../letters.js';
import { listTextModels } from '../llm.js';
import { esc, checkPairing, HELP_TEXT, KEY_DEFS, saveKey, statusText, type BotCtx, type Pending, type Reply } from './core.js';
import { leadButtons, leadText, MENU_BTN, viewFromLead, type Btn, type Sc } from './format.js';
import { adCount, adFirst, adNeighbor, adPosition, fetchChannel, getAd, insertAd, parseChannelName, parseManual, setAdStatus, SOURCE_RU, type Ad } from '../ads.js';
import { makeConcept, makeDraft, makeLetter, makeReminder, makeWa, pipe, showLetter, showReminder, showWa } from './outreach.js';

export type Emit = (r: Reply) => Promise<void>;
const noEmit: Emit = async () => {};

const SC: Record<Sc, Scope> = { n: 'leads', s: 'sent', r: 'reminded', f: 'done' };
const SC_IMAGE: Record<Sc, string> = { n: 'leads', s: 'sent', r: 'reminders', f: 'finished' };
const scOf = (s?: string): Sc => (s && s in SC ? (s as Sc) : 'n');
const scForStatus = (st: LeadStatus): Sc => (st === 'new' ? 'n' : st === 'sent' ? 's' : st === 'reminded' ? 'r' : st === 'replied' ? 'f' : 'n');
const th = (c: BotCtx) => c.settings().notify.leadScoreThreshold;
const idOf = (s?: string) => (s && /^\d+$/.test(s) ? Number(s) : null);
const pairs = (items: Btn[], per = 2): Btn[][] => Array.from({ length: Math.ceil(items.length / per) }, (_, i) => items.slice(i * per, i * per + per));

// ---------- Главное меню ----------

export function home(c: BotCtx, extra?: string): Reply {
  const s = c.settings(), t = th(c);
  const leadsN = browseCount(c.db, 'leads', t), adsN = adCount(c.db, 'n', new Date());
  const sentN = browseCount(c.db, 'sent', t), remN = browseCount(c.db, 'reminded', t), doneN = browseCount(c.db, 'done', t);
  const noreplyN = (c.db.prepare("SELECT COUNT(*) n FROM leads WHERE status = 'noreply'").get() as { n: number }).n;
  const last = (c.db.prepare('SELECT MAX(last_run_at) t FROM scans').get() as { t: string | null }).t;
  const notices = [...c.notices.splice(0), ...(extra ? [extra] : [])];
  const hints: string[] = [];
  if (!s.selection.cities.length) hints.push('Начните с пункта «Города и категории»: добавьте город.');
  else if (!c.secrets.has('gemini_api_key')) hints.push('Для писем добавьте ключ Gemini в разделе «Ключи».');
  const lines = [
    '<b>LeadHunter</b>',
    `Лидов в работе: <b>${leadsN}</b>`,
    ...(sentN + remN + doneN + noreplyN ? [`Отчёт: отправлено ${sentN}, напоминаний ${remN}, ответили ${doneN}, без ответа ${noreplyN}`] : []),
    `Последний поиск: ${last ? last.replace('T', ' ').slice(0, 16) + ' UTC' : 'ещё не было'}`,
    ...(notices.length ? ['', ...notices.map((n) => `<i>${n.startsWith('<') ? n : esc(n)}</i>`)] : []),
    ...(hints.length ? ['', ...hints.map(esc)] : []),
  ];
  return {
    text: lines.join('\n'), image: 'home',
    buttons: [
      [{ text: `Лиды (${leadsN})`, data: 'l:n' }],
      [{ text: `Отправленные (${sentN})`, data: 'l:s' }, { text: `Напоминания (${remN})`, data: 'l:r' }],
      [{ text: `Выполнено (${doneN})`, data: 'l:f' }, { text: `Объявления (${adsN})`, data: 'd:n' }],
      [{ text: 'Искать сейчас', data: 's' }, { text: 'Города и категории', data: 'c' }],
      [{ text: 'Настройки', data: 'se' }, { text: 'Ключи', data: 'k' }],
      [{ text: 'Статус и лимиты', data: 'su' }, { text: 'Помощь', data: 'hp' }],
    ],
  };
}

const withMenu = (r: Reply): Reply => ({ ...r, buttons: [...(r.buttons ?? []), [MENU_BTN]] });

// ---------- Лиды ----------

async function cardFor(c: BotCtx, l: Lead, sc: Sc): Promise<Reply> {
  const image = SC_IMAGE[sc];
  let details;
  if (!l.name && l.google_place_id) {
    const key = c.secrets.get('google_places_key');
    if (!key) return { text: `№${l.id}: данные Google, нужен ключ Google Places (меню «Ключи»), чтобы показать название.`, image, buttons: leadButtons(l, sc) };
    try {
      c.budget.reserve('places_details_enterprise');
      details = await fetchGoogleDetails(l.google_place_id, { fetch: c.fetch, apiKey: key });
    } catch (e) {
      const why = e instanceof BudgetExceeded ? e.reason : e instanceof Error ? e.message : 'ошибка';
      return { text: `№${l.id}: не удалось подгрузить данные Google (${esc(why)}).`, image, buttons: leadButtons(l, sc) };
    }
  }
  const total = browseCount(c.db, SC[sc], th(c));
  const pos = browsePosition(c.db, SC[sc], th(c), l.id);
  const where = pos ? `<b>Лид ${pos} из ${total}</b>` : `<b>Всего в списке: ${total}</b>`;
  return { text: `${leadText(l, viewFromLead(l, details), getAnalysis(c.db, l.id), new Date())}\n\n${where}`, image, buttons: leadButtons(l, sc) };
}

const EMPTY: Record<Sc, string> = {
  n: 'Лидов с почтой или WhatsApp пока нет. Запустите поиск, новые появятся здесь.',
  s: 'В «Отправленных» пока пусто. Когда отправите письмо или сообщение, нажмите у лида «Отправил»: он появится здесь, и через 3 дня бот подскажет, что пора напомнить.',
  r: 'Напоминаний пока нет. Лид попадает сюда, когда вы отправили ему напоминание из раздела «Отправленные».',
  f: 'Пока никто не ответил. Лиды, от которых пришёл ответ, окажутся здесь.',
};

function emptyList(sc: Sc): Reply {
  return {
    text: EMPTY[sc], image: SC_IMAGE[sc],
    buttons: sc === 'n' ? [[{ text: 'Искать сейчас', data: 's' }], [MENU_BTN]] : [[MENU_BTN]],
  };
}

async function browseStart(c: BotCtx, sc: Sc): Promise<Reply> {
  const first = browseFirst(c.db, SC[sc], th(c));
  return first ? cardFor(c, first, sc) : emptyList(sc);
}

async function openLead(c: BotCtx, id: number, sc?: Sc, notice?: string): Promise<Reply> {
  const l = getLead(c.db, id);
  if (!l) return home(c, 'Такого лида нет.');
  const card = await cardFor(c, l, sc ?? scForStatus(l.status));
  return notice ? { ...card, text: `<i>${esc(notice)}</i>\n\n${card.text}` } : card;
}

async function afterAction(c: BotCtx, sc: Sc, id: number, toast: string): Promise<Reply[]> {
  const next = browseNeighbor(c.db, SC[sc], th(c), id, 'older') ?? browseNeighbor(c.db, SC[sc], th(c), id, 'newer');
  return [{ toast }, next ? await cardFor(c, next, sc) : emptyList(sc)];
}

// ---------- Объявления ----------

const adSc = (s?: string): 'n' | 'a' => (s === 'a' ? 'a' : 'n');
const dayRu = (iso: string) => iso.split('-').reverse().join('.');

function adCard(c: BotCtx, ad: Ad, sc: 'n' | 'a', notice?: string): Reply {
  const now = new Date();
  const total = adCount(c.db, sc, now), pos = adPosition(c.db, sc, now, ad.id);
  const lines = [
    ...(notice ? [`<i>${esc(notice)}</i>`, ''] : []),
    `<b>${esc(ad.title)}</b>`,
    ...(ad.org ? [esc(ad.org)] : []),
    `Источник: ${esc(SOURCE_RU[ad.source])} · опубликовано ${dayRu(ad.published_at)}`,
    `Бюджет: ${ad.budget ? `<b>${esc(ad.budget)}</b>` : 'не указан'}`,
    ...(ad.deadline ? [`Срок подачи: <b>${dayRu(ad.deadline)}</b>`] : []),
    ...(!ad.tg && !ad.email && !ad.phone ? ['Контакт в тексте не найден: откройте объявление и напишите автору или администратору канала.'] : []),
    ...(ad.tg ? [`Telegram: ${esc(ad.tg)}`] : []),
    ...(ad.email ? [`Почта: ${esc(ad.email)}`] : []),
    ...(ad.phone ? [`Телефон: ${esc(ad.phone)}`] : []),
    ...(ad.details ? ['', esc(ad.details.length > 600 ? `${ad.details.slice(0, 600)}…` : ad.details)] : []),
    ...(ad.status === 'saved' ? ['Сохранено'] : []),
    '',
    pos ? `<b>Объявление ${pos} из ${total}</b>` : `<b>Всего в списке: ${total}</b>`,
  ];
  const rows: Btn[][] = [
    [{ text: '◀ Новее', data: `dn:${sc}:newer:${ad.id}` }, { text: 'Старее ▶', data: `dn:${sc}:older:${ad.id}` }],
    [{ text: 'Открыть объявление', url: ad.url }, ...(ad.tg ? [{ text: `Написать ${ad.tg}`, url: `https://t.me/${ad.tg.slice(1)}` }] : [])],
    [{ text: ad.status === 'saved' ? 'Убрать из сохранённых' : 'Сохранить', data: `ds:${ad.id}:${sc}` }, { text: 'Скрыть', data: `dh:${ad.id}:${sc}` }],
    [{ text: 'Каналы', data: 'dc' }, { text: 'Добавить ссылку', data: 'da' }],
    [MENU_BTN],
  ];
  return { text: lines.join('\n'), image: 'ads', buttons: rows };
}

function adEmpty(sc: 'n' | 'a', notice?: string): Reply {
  return {
    image: 'ads',
    text: [...(notice ? [`<i>${esc(notice)}</i>`, ''] : []), '<b>Объявления</b>', sc === 'n' ? 'Новых объявлений нет.' : 'Объявлений нет.', 'Бот ищет заказчиков, которым нужен сайт: читает публичные Telegram-каналы из раздела «Каналы» и госзакупки. Объявления с ss.lv и других сайтов добавляйте ссылкой.'].join('\n'),
    buttons: [[{ text: 'Каналы', data: 'dc' }, { text: 'Добавить ссылку', data: 'da' }], [{ text: sc === 'n' ? 'Сохранённые и все' : 'Только новые', data: sc === 'n' ? 'd:a' : 'd:n' }, MENU_BTN]],
  };
}

function channelsScreen(c: BotCtx, notice?: string): Reply {
  const ch = c.settings().ads.channels;
  const lines = [
    ...(notice ? [`<i>${esc(notice)}</i>`, ''] : []),
    '<b>Каналы с заказами</b>',
    ch.length ? ch.map((x) => `@${esc(x)}`).join('\n') : 'Каналов пока нет.',
    '',
    'Бот читает публичные посты канала (то, что видно без входа) и оставляет те, где человеку нужен сайт, есть контакт и, если указан, бюджет. Закрытые каналы и чаты прочитать нельзя.',
  ];
  const rows: Btn[][] = ch.map((x, i) => [{ text: `Убрать @${x}`, data: `dcd:${i}` }]);
  return { image: 'ads', text: lines.join('\n'), buttons: [...rows, [{ text: 'Добавить канал', data: 'dca' }], [{ text: '‹ Объявления', data: 'd:n' }, MENU_BTN]] };
}

function adAfter(c: BotCtx, sc: 'n' | 'a', id: number, toast: string): Reply[] {
  const now = new Date();
  const next = adNeighbor(c.db, sc, now, id, 'older') ?? adNeighbor(c.db, sc, now, id, 'newer');
  return [{ toast }, next ? adCard(c, next, sc) : adEmpty(sc)];
}

// ---------- Экраны разделов ----------

const prompt = (title: string, body: string, cancel: string, image = 'input', notice?: string): Reply => ({
  text: [...(notice ? [`<i>${esc(notice)}</i>`, ''] : []), `<b>${esc(title)}</b>`, body ? esc(body) : '', '', 'Отправьте ответ одним сообщением. Ваше сообщение бот сразу удалит из чата.'].filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n'),
  image, buttons: [[{ text: 'Отмена', data: cancel }]],
});

function citiesScreen(c: BotCtx, notice?: string): Reply {
  const s = c.settings();
  const targets = (c.db.prepare('SELECT COUNT(*) n FROM search_targets WHERE enabled = 1').get() as { n: number }).n;
  const cats = s.selection.categories.map((k) => categoryByKey(k)?.label ?? k);
  return {
    image: 'cities',
    text: [
      ...(notice ? [`<i>${esc(notice)}</i>`, ''] : []),
      '<b>Города и категории</b>',
      `Города: ${s.selection.cities.length ? s.selection.cities.map(esc).join(', ') : 'не выбраны'}`,
      `Категории (${cats.length}): ${cats.length ? esc(cats.join(', ')) : 'не выбраны'}`,
      `Целей поиска: ${targets}`,
    ].join('\n'),
    buttons: [
      ...pairs(s.selection.cities.map((x, i) => ({ text: `Убрать ${x}`, data: `cd:${i}` }))),
      [{ text: 'Добавить город', data: 'ca' }, { text: 'Категории', data: 'ct' }],
      [MENU_BTN],
    ],
  };
}

function categoriesScreen(c: BotCtx): Reply {
  const sel = new Set(c.settings().selection.categories);
  return {
    image: 'cities',
    text: '<b>Категории для поиска</b>\nНажмите, чтобы включить или выключить.',
    buttons: [...pairs(CATEGORIES.map((k) => ({ text: `${sel.has(k.key) ? '✓' : '·'} ${k.label}`, data: `cat:${k.key}` }))), [{ text: '‹ Города', data: 'c' }, MENU_BTN]],
  };
}

const QUIET = [['22:00', '08:00'], ['23:00', '07:00'], ['21:00', '09:00'], ['00:00', '00:00']] as const;
const THRESH = [50, 60, 70, 80, 90];
const DAILY = [10, 30, 50, 100];
const BUDGET = [5, 10, 15, 20];
const LANGS = ['auto', 'lv', 'ru', 'en'] as const;
const onOff = (b: boolean) => (b ? 'вкл' : 'выкл');
const next = <T,>(list: readonly T[], cur: T) => list[(list.indexOf(cur) + 1) % list.length]!;

function settingsScreen(c: BotCtx, notice?: string): Reply {
  const s = c.settings();
  const quiet = s.notify.quietFrom === s.notify.quietTo ? 'выкл' : `${s.notify.quietFrom} до ${s.notify.quietTo}`;
  return {
    image: 'settings',
    text: [...(notice ? [`<i>${esc(notice)}</i>`, ''] : []), '<b>Настройки</b>', 'Нажатие на кнопку переключает значение.', s.portfolioUrl ? `Портфолио: ${esc(s.portfolioUrl)}` : 'Портфолио: не задано (ссылка попадает в письма)'].join('\n'),
    buttons: [
      [{ text: `OpenStreetMap: ${onOff(s.search.osmEnabled)}`, data: 'se:osm' }, { text: `Google Places: ${onOff(s.search.googleEnabled)}`, data: 'se:google' }],
      [{ text: `Платные запросы Google: ${onOff(s.search.googleAllowPaid)}`, data: 'se:paid' }],
      [{ text: `Язык писем: ${s.messageLanguage === 'auto' ? 'авто' : s.messageLanguage.toUpperCase()}`, data: 'se:lang' }, { text: `Порог оценки: ${s.notify.leadScoreThreshold}`, data: 'se:th' }],
      [{ text: `Тихие часы: ${quiet}`, data: 'se:quiet' }],
      [{ text: `Google в день: ${s.search.googleDailyRequests}`, data: 'se:daily' }, { text: `Бюджет: ${s.budget.monthlyEurCap} €`, data: 'se:budget' }],
      [{ text: `Объявления: ${onOff(s.notify.adsEnabled)}`, data: 'se:ads' }, { text: 'Ссылка на портфолио', data: 'se:portfolio' }],
      [{ text: `Модель Gemini: ${s.geminiModel}`, data: 'se:gm' }],
      [{ text: 'Очистить чат', data: 'cl' }, { text: 'Перезапустить бота', data: 'rs' }],
      [MENU_BTN],
    ],
  };
}

async function modelScreen(c: BotCtx, notice?: string): Promise<Reply> {
  const cur = c.settings().geminiModel;
  const head = [...(notice ? [`<i>${esc(notice)}</i>`, ''] : []), '<b>Модель Gemini</b>', `Сейчас: <code>${esc(cur)}</code>`];
  const back: Btn[] = [{ text: '‹ Настройки', data: 'se' }];
  if (!c.secrets.has('gemini_api_key')) return { image: 'settings', text: [...head, '', 'Сначала добавьте ключ Gemini: меню «Ключи».'].join('\n'), buttons: [back] };
  let list: string[];
  try { list = await listTextModels(c.fetch, c.secrets.get('gemini_api_key')!); } catch (e) {
    return { image: 'settings', text: [...head, '', `Не получилось получить список моделей: ${esc(e instanceof Error ? e.message : 'ошибка')}`].join('\n'), buttons: [back] };
  }
  if (!list.includes(cur)) list = [cur, ...list];
  const shown = list.slice(0, 14);
  const rows: Btn[][] = shown.map((m) => [{ text: `${m === cur ? '✓ ' : ''}${m}`, data: `gm:${m}` }]);
  return { image: 'settings', text: [...head, '', 'Выберите модель для писем и сообщений. Если выбранная перегружена или упёрлась в лимит, бот сам пробует другие.'].join('\n'), buttons: [...rows, back] };
}

function keysScreen(c: BotCtx, notice?: string): Reply {
  const rows: Btn[][] = [];
  const lines = [...(notice ? [`<i>${esc(notice)}</i>`, ''] : []), '<b>Ключи и подключения</b>'];
  for (const [alias, d] of Object.entries(KEY_DEFS)) {
    const has = c.secrets.has(d.name);
    lines.push(`${esc(d.label)}: ${has ? 'есть' : 'нет'}`);
    rows.push(has ? [{ text: `${d.label}: заменить`, data: `k:${alias}` }, { text: 'Удалить', data: `ku:${alias}` }] : [{ text: `${d.label}: добавить`, data: `k:${alias}` }]);
  }
  lines.push('', 'Ключи хранятся зашифрованными, сообщение с ключом бот сразу удаляет.');
  return { image: 'keys', text: lines.join('\n'), buttons: [...rows, [MENU_BTN]] };
}

// ---------- Поиск ----------

async function runSearchScreen(c: BotCtx, emit: Emit): Promise<Reply[]> {
  if (c.state.searching) return [{ toast: 'Поиск уже идёт' }];
  if (!c.settings().selection.cities.length) return [citiesScreen(c, 'Сначала добавьте город.')];
  c.state.searching = true;
  try {
    await emit({ text: '<b>Ищу</b>\nПроверяю все выбранные города и категории заново. Это может занять несколько минут. Уже найденные лиды повторно не добавляются, появятся только новые и упущенные.', image: 'search', buttons: [] });
    const r = await c.runSearch({ force: true });
    const known = r.merged + r.duplicates;
    const lines = [`Проверено целей: ${r.scans}.`, `Новых компаний: ${r.created}, уже были в базе: ${known} (повторно не добавляются).`];
    if (r.notified) lines.push(`Новых лидов с контактом: ${r.notified}, смотрите в «Лиды».`);
    else if (r.scans > 0) lines.push('Новых лидов с контактом нет, всё уже в базе.');
    if (r.noContact) lines.push(`Без почты и WhatsApp пропущено: ${r.noContact} (они не показываются).`);
    if (r.scans === 0 && !r.warnings.length) lines.push('Нечего проверять: добавьте город и категорию в разделе «Города и категории».');
    for (const w of r.warnings.slice(0, 5)) lines.push(`⚠ ${esc(w)}`);
    return [{ text: `<b>Поиск завершён</b>\n${lines.join('\n')}`, image: 'search', buttons: [[{ text: 'Лиды', data: 'l:n' }], [MENU_BTN]] }];
  } finally {
    c.state.searching = false;
  }
}

// ---------- Обработка нажатий ----------

export async function handleCallback(c: BotCtx, chatId: number, data: string, emit: Emit = noEmit): Promise<Reply[]> {
  if (chatId !== c.settings().telegram.ownerId) return [];
  const [kind, a, b, d] = data.split(':');
  if (kind !== 'ed' && kind !== 'em' && kind !== 'ca' && kind !== 'da' && kind !== 'dca' && kind !== 'k' && !(kind === 'se' && a === 'portfolio')) c.pending.delete(chatId);
  const id = idOf(kind === 'nv' ? d : a);

  switch (kind) {
    case 'h': case 'cx': return [home(c)];
    case 'l': return [await browseStart(c, scOf(a))];
    case 'nv': {
      const dir = b === 'newer' ? 'newer' : 'older', sc = scOf(a);
      if (id === null) return [{ toast: 'Не понял' }];
      const n = browseNeighbor(c.db, SC[sc], th(c), id, dir);
      return n ? [await cardFor(c, n, sc)] : [{ toast: dir === 'older' ? 'Это самый старый лид' : 'Это самый новый лид' }];
    }
    case 'ld': return id === null ? [{ toast: 'Не понял' }] : [await openLead(c, id, b ? scOf(b) : undefined)];
    case 'nr': {
      const l = id === null ? undefined : getLead(c.db, id);
      if (id === null || !l) return [{ toast: 'Лид не найден' }];
      return [{ image: 'help', text: `<b>Ответа нет: удалить лид №${id}?</b>\nНазвание, контакты, письма и анализ будут стёрты, лид пропадёт из всех списков и больше не появится при поиске. Это нельзя отменить.`, buttons: [[{ text: 'Да, ответа нет', data: `nry:${id}` }, { text: 'Отмена', data: `ld:${id}:r` }]] }];
    }
    case 'nry': {
      if (id === null || !markNoReply(c.db, id)) return [{ toast: 'Лид не найден' }];
      return afterAction(c, 'r', id, 'Лид удалён, больше не покажу');
    }
    case 'rw': case 'rl': {
      if (id === null) return [];
      const rk = kind === 'rw' ? 'wa' : 'email';
      if (!getLead(c.db, id)) return [{ toast: 'Лид не найден' }];
      if (b === undefined && latestLetter(c.db, id, rk === 'wa' ? 'wa_re' : 'email_re')) return [showReminder(c, id, rk)];
      await emit({ text: 'Составляю напоминание…', image: 'letter', buttons: [] });
      return [await makeReminder(c, id, rk, b)];
    }
    case 'sn': case 'dm': {
      if (id === null) return [{ toast: 'Не понял' }];
      if (!setStatus(c.db, id, kind === 'sn' ? 'snoozed' : 'dismissed')) return [{ toast: 'Лид не найден' }];
      return afterAction(c, scOf(b), id, kind === 'sn' ? 'Отложено' : 'Отклонено');
    }
    case 'd': { const sc = adSc(a), ad = adFirst(c.db, sc, new Date()); return [ad ? adCard(c, ad, sc) : adEmpty(sc)]; }
    case 'dn': {
      const sc = adSc(a), dir = b === 'newer' ? 'newer' : 'older', cur = idOf(d);
      if (cur === null) return [{ toast: 'Не понял' }];
      const n = adNeighbor(c.db, sc, new Date(), cur, dir);
      return n ? [adCard(c, n, sc)] : [{ toast: dir === 'older' ? 'Это самое старое объявление' : 'Это самое новое объявление' }];
    }
    case 'dv': { const ad = id === null ? undefined : getAd(c.db, id); return [ad ? adCard(c, ad, adSc(b)) : home(c, 'Такого объявления нет.')]; }
    case 'ds': {
      const ad = id === null ? undefined : getAd(c.db, id);
      if (!ad) return [{ toast: 'Не найдено' }];
      const saved = ad.status !== 'saved';
      setAdStatus(c.db, ad.id, saved ? 'saved' : 'new');
      return [{ toast: saved ? 'Сохранено' : 'Убрано из сохранённых' }, adCard(c, getAd(c.db, ad.id)!, adSc(b))];
    }
    case 'dh': {
      if (id === null || !setAdStatus(c.db, id, 'dismissed')) return [{ toast: 'Не найдено' }];
      return adAfter(c, adSc(b), id, 'Скрыто');
    }
    case 'dc': return [channelsScreen(c)];
    case 'dca':
      c.pending.set(chatId, { kind: 'chan' });
      return [prompt('Добавить канал', 'Ссылка или имя публичного канала, например https://t.me/имя_канала или @имя_канала. Бот сразу проверит его и покажет, что нашёл.', 'dc', 'ads')];
    case 'dcd': {
      const list = c.settings().ads.channels, i = Number(a);
      if (!Number.isInteger(i) || !list[i]) return [channelsScreen(c)];
      const gone = list[i]!;
      c.update({ ads: { channels: list.filter((_, k) => k !== i) } });
      return [channelsScreen(c, `Убрал @${gone}.`)];
    }
    case 'da':
      c.pending.set(chatId, { kind: 'ad' });
      return [prompt('Добавить объявление', 'Пришлите ссылку, при желании со своей пометкой: https://www.ss.lv/… заказ сайта для кафе. Бот страницу не открывает, ссылка просто сохраняется в списке.', 'd:a', 'ads')];
    case 'rm': return id === null ? [] : [{ image: 'help', text: `<b>Удалить лид №${id}?</b>\nЗапись и всё, что с ней связано (анализ, письма), будут стёрты без возможности восстановления.`, buttons: [[{ text: 'Да, удалить', data: `rmy:${id}` }, { text: 'Отмена', data: `ld:${id}:a` }]] }];
    case 'rmy': {
      if (id === null) return [];
      const ok = deleteLead(c.db, id);
      return [{ toast: ok ? 'Удалено' : 'Лид не найден' }, { image: 'done', text: ok ? `Лид №${id} и все данные о нём удалены.` : 'Такого лида нет.', buttons: [[{ text: 'Лиды', data: 'l:n' }], [MENU_BTN]] }];
    }
    case 'ck': {
      const l = id === null ? undefined : getLead(c.db, id);
      if (!l) return [{ toast: 'Лид не найден' }];
      const key = c.secrets.get('google_places_key');
      if (!key) return [{ toast: 'Нужен ключ Google Places (меню «Ключи»)' }];
      if (!l.name) return [{ toast: 'Этот лид уже найден через Google Maps как работающий' }];
      await emit({ text: 'Проверяю в Google Maps…', image: 'search', buttons: [] });
      let st;
      try {
        c.budget.reserve('places_text_pro');
        st = await checkOpenNow({ name: l.name, city: l.city }, { fetch: c.fetch, apiKey: key });
      } catch (e) {
        const why = e instanceof BudgetExceeded ? e.reason : e instanceof Error ? e.message : 'ошибка';
        return [await openLead(c, l.id, scOf(b), `Не удалось проверить: ${why}`)];
      }
      if (st === 'closed') {
        setStatus(c.db, l.id, 'dismissed');
        return afterAction(c, scOf(b), l.id, 'Google Maps: место закрыто. Лид отклонён.');
      }
      return [await openLead(c, l.id, scOf(b), st === 'open' ? 'Google Maps: место работает.' : 'Google Maps: не нашёл это место по названию. Проверьте вручную.')];
    }
    case 'an': {
      const l = id === null ? undefined : getLead(c.db, id);
      if (!l) return [{ toast: 'Лид не найден' }];
      if (l.web_state !== 'site' || !l.website) return [{ toast: 'Сайта нет, анализировать нечего' }];
      await emit({ text: 'Проверяю сайт…', image: 'search', buttons: [] });
      const out = await analyzeLead(pipe(c), l).catch((e) => e as Error);
      return [await openLead(c, l.id, undefined, out instanceof Error || !out ? `Не удалось проверить сайт: ${out instanceof Error ? out.message : 'ошибка'}` : 'Сайт проверен заново.')];
    }
    case 'lt': {
      if (id === null) return [];
      if (getLead(c.db, id)?.status === 'declined') return [await makeLetter(c, id, b)];
      if (b === undefined && latestLetter(c.db, id)) return [showLetter(c, id)];
      await emit({ text: 'Составляю письмо…', image: 'letter', buttons: [] });
      return [await makeLetter(c, id, b)];
    }
    case 'wa': {
      if (id === null) return [];
      if (getLead(c.db, id)?.status === 'declined') return [await makeWa(c, id, b)];
      if (b === undefined && latestLetter(c.db, id, 'wa')) return [showWa(c, id)];
      await emit({ text: 'Составляю сообщение…', image: 'letter', buttons: [] });
      return [await makeWa(c, id, b)];
    }
    case 'cc': case 'ccn': {
      if (id === null) return [];
      return [await makeConcept(c, id, emit, chatId)];
    }
    case 'dr': {
      if (id === null) return [];
      await emit({ text: 'Создаю черновик в Gmail…', image: 'letter', buttons: [] });
      const r = await makeDraft(c, id, b === 're' ? 'email_re' : 'email');
      return [...(r.toast ? [{ toast: r.toast }] : []), r.screen];
    }
    case 'ed': {
      if (b === 'rw' || b === 'rl') {
        const ch = b === 'rw' ? 'wa_re' : 'email_re';
        if (id === null || !latestLetter(c.db, id, ch)) return [{ toast: 'Сначала составьте напоминание' }];
        c.pending.set(chatId, { kind: 'rebody', id, alias: ch });
        return [prompt('Новый текст напоминания', 'Пришлите текст целиком, вместе с подписью. Длинные и средние тире бот заменит на запятые.', `${b}:${id}`)];
      }
      if (b === 'w') {
        const m = id === null ? undefined : latestLetter(c.db, id, 'wa');
        if (id === null || !m) return [{ toast: 'Сначала составьте сообщение' }];
        c.pending.set(chatId, { kind: 'wabody', id });
        return [prompt('Новый текст сообщения', 'Пришлите текст целиком, вместе с подписью. Длинные и средние тире бот заменит на запятые.', `wa:${id}`)];
      }
      const letter = id === null ? undefined : latestLetter(c.db, id);
      if (id === null || !letter) return [{ toast: 'Сначала составьте письмо' }];
      c.pending.set(chatId, { kind: b === 's' ? 'subject' : 'body', id });
      return [prompt(b === 's' ? 'Новая тема письма' : 'Новый текст письма', b === 's' ? `Сейчас: ${letter.subject}` : 'Пришлите текст целиком, вместе с подписью. Длинные и средние тире бот заменит на запятые.', `lt:${id}`)];
    }
    case 'em': {
      if (id === null) return [];
      c.pending.set(chatId, { kind: 'email', id });
      return [prompt('Адрес почты компании', 'Например info@компания.lv', `ld:${id}:a`)];
    }
    case 'lg': {
      if (id === null || !getLead(c.db, id)) return [{ toast: 'Лид не найден' }];
      const yes = b?.[0] === 'y';
      setLegal(c.db, id, yes ? 'confirmed' : 'not_entity');
      if (b === 'yrw' || b === 'yrl') return [{ toast: 'Отмечено: юрлицо' }, showReminder(c, id, b === 'yrw' ? 'wa' : 'email', 'Вы подтвердили, что это юрлицо. Ответственность за проверку на вас.')];
      if (b?.endsWith('w')) {
        await emit({ text: 'Составляю сообщение…', image: 'letter', buttons: [] });
        return [{ toast: 'Отмечено: юрлицо' }, await makeWa(c, id)];
      }
      return [{ toast: yes ? 'Отмечено: юрлицо' : 'Отмечено: не юрлицо' }, showLetter(c, id, yes ? 'Вы подтвердили, что это юрлицо (ответственность за проверку на вас). Теперь нажмите «Открыть письмо в почте».' : 'Отмечено как не юрлицо, письмо не создаётся.')];
    }
    case 'st': {
      const allowed: LeadStatus[] = ['sent', 'reminded', 'replied', 'declined'];
      if (id === null || !allowed.includes(b as LeadStatus)) return [{ toast: 'Не понял' }];
      const lead = getLead(c.db, id);
      if (!lead) return [{ toast: 'Лид не найден' }];
      if (lead.status === 'declined' || lead.status === 'noreply') return [{ toast: 'Компания отказалась или удалена, статус не меняю' }];
      setStatus(c.db, id, b as LeadStatus);
      const MSG: Record<string, string> = {
        sent: 'Лид перенесён в «Отправленные».',
        reminded: 'Лид перенесён в «Напоминания».',
        replied: 'Отлично! Лид перенесён в «Выполнено».',
        declined: 'Отказ записан, больше не предложу.',
      };
      // Нажато на карточке в списке: остаёмся в списке и показываем следующий лид.
      if (d) return afterAction(c, scOf(d), id, MSG[b!]!);
      const goto = b === 'sent' ? { text: 'Отправленные', data: 'l:s' } : b === 'reminded' ? { text: 'Напоминания', data: 'l:r' } : b === 'replied' ? { text: 'Выполнено', data: 'l:f' } : { text: 'Лиды', data: 'l:n' };
      return [{ toast: MSG[b!]! }, { image: 'done', text: MSG[b!]!, buttons: [goto.data === 'l:n' ? [goto] : [goto, { text: 'Лиды', data: 'l:n' }], [MENU_BTN]] }];
    }
    case 's': return runSearchScreen(c, emit);
    case 'c': return [citiesScreen(c)];
    case 'ct': return [categoriesScreen(c)];
    case 'cat': {
      if (!a || !categoryByKey(a)) return [{ toast: 'Не понял' }];
      const sel = c.settings().selection.categories;
      const nextSel = sel.includes(a) ? sel.filter((x) => x !== a) : [...sel, a];
      syncTargets(c.db, c.update({ selection: { categories: nextSel } }).selection);
      return [categoriesScreen(c)];
    }
    case 'ca': c.pending.set(chatId, { kind: 'city' }); return [prompt('Новый город', 'Название как в OpenStreetMap, например Rīga, Jelgava, Liepāja, Daugavpils.', 'c', 'cities')];
    case 'cd': {
      const cities = c.settings().selection.cities;
      const i = idOf(a);
      if (i === null || !cities[i]) return [citiesScreen(c)];
      const name = cities[i]!;
      syncTargets(c.db, c.update({ selection: { cities: cities.filter((_, j) => j !== i) } }).selection);
      return [citiesScreen(c, `Убрал: ${name}`)];
    }
    case 'se': return a === 'gm' ? [await modelScreen(c)] : settings(c, chatId, a);
    case 'gm': {
      if (!a || !/^gemini-[\w.-]{2,40}$/.test(a)) return [await modelScreen(c)];
      c.update({ geminiModel: a });
      return [await modelScreen(c, `Выбрана модель ${a}.`)];
    }
    case 'k': {
      const def = a ? KEY_DEFS[a] : undefined;
      if (!def || !a) return [keysScreen(c)];
      c.pending.set(chatId, { kind: 'key', alias: a });
      return [prompt(def.label, def.howTo, 'k', 'keys')];
    }
    case 'ku': {
      const def = a ? KEY_DEFS[a] : undefined;
      if (!def) return [keysScreen(c)];
      c.secrets.delete(def.name);
      return [keysScreen(c, `Удалил: ${def.hint}.`)];
    }
    case 'su': return [withMenu({ text: statusText(c), image: 'status', buttons: [[{ text: 'Обновить', data: 'su' }]] })];
    case 'hp': return [withMenu({ text: HELP_TEXT, image: 'help', buttons: [] })];
    case 'cl': return [{ image: 'help', text: '<b>Очистить чат?</b>\nБот удалит из чата все сообщения, кроме меню, резервной копии и уведомлений о новых лидах, которые пришли после этого обновления. Более старые уведомления бот не отслеживал, они тоже удалятся, но сами лиды останутся в разделе «Лиды».\n\nСообщения старше 48 часов, которые написали вы, Telegram удалять боту не даёт.', buttons: [[{ text: 'Да, очистить', data: 'cly' }, { text: 'Отмена', data: 'se' }]] }];
    case 'cly': {
      if (!c.cleanChat) return [{ toast: 'Очистка недоступна' }];
      await emit({ image: 'done', text: 'Чищу чат…', buttons: [] });
      const n = await c.cleanChat(chatId, emit).catch((e) => e as Error);
      if (n instanceof Error) return [{ image: 'done', text: `Не получилось очистить чат: ${esc(n.message)}`, buttons: [[MENU_BTN]] }];
      return [{ toast: 'Готово' }, settingsScreen(c, `Чат очищен (просмотрено сообщений: ${n}).`)];
    }
    case 'rs': c.restart(); return [{ image: 'done', text: 'Перезапускаюсь. Через 1-3 минуты это меню оживёт само, а если нет, отправьте боту любое сообщение.', buttons: [] }];
    default: return [{ toast: 'Неизвестное действие' }];
  }
}

function settings(c: BotCtx, chatId: number, key?: string): Reply[] {
  const s = c.settings();
  switch (key) {
    case undefined: return [settingsScreen(c)];
    case 'ads': c.update({ notify: { adsEnabled: !s.notify.adsEnabled } }); break;
    case 'osm': c.update({ search: { osmEnabled: !s.search.osmEnabled } }); break;
    case 'google': c.update({ search: { googleEnabled: !s.search.googleEnabled } }); break;
    case 'paid': c.update({ search: { googleAllowPaid: !s.search.googleAllowPaid } }); break;
    case 'lang': c.update({ messageLanguage: next(LANGS, s.messageLanguage) }); break;
    case 'th': c.update({ notify: { leadScoreThreshold: next(THRESH, THRESH.includes(s.notify.leadScoreThreshold) ? s.notify.leadScoreThreshold : 70) } }); break;
    case 'daily': c.update({ search: { googleDailyRequests: next(DAILY, DAILY.includes(s.search.googleDailyRequests) ? s.search.googleDailyRequests : 30) } }); break;
    case 'budget': c.update({ budget: { monthlyEurCap: next(BUDGET, BUDGET.includes(s.budget.monthlyEurCap) ? s.budget.monthlyEurCap : 15) } }); break;
    case 'quiet': {
      const i = QUIET.findIndex(([f, t]) => f === s.notify.quietFrom && t === s.notify.quietTo);
      const [from, to] = QUIET[(i + 1) % QUIET.length]!;
      c.update({ notify: { quietFrom: from, quietTo: to } });
      break;
    }
    case 'portfolio':
      c.pending.set(chatId, { kind: 'portfolio' });
      return [prompt('Ссылка на портфолио', 'Она добавляется в подпись писем, например https://мойсайт.lv', 'se', 'settings')];
    default: return [{ toast: 'Не понял' }];
  }
  return [settingsScreen(c, key === 'paid' && !s.search.googleAllowPaid ? 'Платные запросы Google разрешены. Они работают только в пределах месячного бюджета.' : undefined)];
}

// ---------- Ввод текстом ----------

async function onInput(c: BotCtx, chatId: number, text: string, p: Pending): Promise<Reply[]> {
  const retry = (title: string, body: string, cancel: string, image: string, notice: string) => [prompt(title, body, cancel, image, notice)];
  switch (p.kind) {
    case 'city': {
      const name = cleanCity(text);
      if (!name) return retry('Новый город', 'Название слишком короткое или содержит недопустимые символы.', 'c', 'cities', 'Не получилось, попробуйте ещё раз.');
      const cities = c.settings().selection.cities;
      if (cities.some((x) => x.toLowerCase() === name.toLowerCase())) { c.pending.delete(chatId); return [citiesScreen(c, `${name} уже в списке.`)]; }
      if (cities.length >= 20) { c.pending.delete(chatId); return [citiesScreen(c, 'Не больше 20 городов.')]; }
      c.pending.delete(chatId);
      const s = c.update({ selection: { cities: [...cities, name] } });
      return [citiesScreen(c, `Добавил: ${name}. Целей поиска: ${syncTargets(c.db, s.selection)}.`)];
    }
    case 'key': {
      const alias = p.alias ?? '';
      const r = saveKey(c, alias, text);
      if (!r.ok) return retry(KEY_DEFS[alias]?.label ?? 'Ключ', KEY_DEFS[alias]?.howTo ?? '', 'k', 'keys', r.text);
      c.pending.delete(chatId);
      return [keysScreen(c, r.text)];
    }
    case 'chan': {
      const name = parseChannelName(text);
      const list = c.settings().ads.channels;
      if (!name) return retry('Добавить канал', 'Ссылка вида https://t.me/имя_канала или @имя_канала', 'dc', 'ads', 'Не похоже на имя канала, попробуйте ещё раз.');
      if (list.some((x) => x.toLowerCase() === name.toLowerCase())) { c.pending.delete(chatId); return [channelsScreen(c, `@${name} уже в списке.`)]; }
      if (list.length >= 30) { c.pending.delete(chatId); return [channelsScreen(c, 'Не больше 30 каналов.')]; }
      const now = new Date(), age = c.settings().ads.maxAgeDays;
      let found;
      try { found = await fetchChannel(c.fetch, name, now, age); } catch (e) {
        return retry('Добавить канал', 'Ссылка вида https://t.me/имя_канала или @имя_канала', 'dc', 'ads', `Не получилось прочитать @${name}: ${e instanceof Error ? e.message : 'ошибка'}.`);
      }
      c.pending.delete(chatId);
      c.update({ ads: { channels: [...list, name] } });
      let created = 0;
      for (const ad of found) if (insertAd(c.db, ad, now, age) === 'created') created++;
      return [channelsScreen(c, `Добавил @${name}. Подходящих объявлений за последние ${age} дн.: ${found.length}, новых: ${created}.`)];
    }
    case 'ad': {
      const m = parseManual(text);
      if (!m) return retry('Добавить объявление', 'Нужна ссылка, начинающаяся с http:// или https://', 'd:a', 'ads', 'Не вижу ссылки, попробуйте ещё раз.');
      c.pending.delete(chatId);
      insertAd(c.db, { source: 'manual', extId: m.url, title: m.title, url: m.url, publishedAt: new Date().toISOString().slice(0, 10) }, new Date(), 365);
      const row = c.db.prepare("SELECT id FROM ads WHERE source = 'manual' AND ext_id = ?").get(m.url) as { id: number };
      setAdStatus(c.db, row.id, 'saved');
      return [adCard(c, getAd(c.db, row.id)!, 'a', 'Ссылка добавлена и сохранена.')];
    }
    case 'email': {
      const v = text.trim().toLowerCase();
      const id = p.id!;
      if (!EMAIL_RE.test(v)) return retry('Адрес почты компании', 'Например info@компания.lv', `ld:${id}:a`, 'input', 'Адрес выглядит неправильно, попробуйте ещё раз.');
      c.pending.delete(chatId);
      setEmail(c.db, id, v);
      return [latestLetter(c.db, id) ? showLetter(c, id, 'Адрес сохранён.') : await openLead(c, id, undefined, 'Адрес сохранён.')];
    }
    case 'subject': case 'body': {
      c.pending.delete(chatId);
      editLetter(c.db, latestLetter(c.db, p.id!)!.id, { [p.kind]: text });
      return [showLetter(c, p.id!, 'Сохранено. Тире заменены на запятые.')];
    }
    case 'wabody': {
      c.pending.delete(chatId);
      const m = latestLetter(c.db, p.id!, 'wa');
      if (!m) return [home(c)];
      editLetter(c.db, m.id, { body: text });
      return [showWa(c, p.id!, 'Сохранено. Тире заменены на запятые.')];
    }
    case 'rebody': {
      c.pending.delete(chatId);
      const ch = p.alias === 'wa_re' ? 'wa_re' : 'email_re';
      const m = latestLetter(c.db, p.id!, ch);
      if (!m) return [home(c)];
      editLetter(c.db, m.id, { body: text });
      return [showReminder(c, p.id!, ch === 'wa_re' ? 'wa' : 'email', 'Сохранено. Тире заменены на запятые.')];
    }
    case 'portfolio': {
      let url = '';
      try { const u = new URL(text.trim()); if (u.protocol === 'http:' || u.protocol === 'https:') url = u.toString(); } catch { /* ниже ошибка */ }
      if (!url) return retry('Ссылка на портфолио', 'Нужна ссылка вида https://мойсайт.lv', 'se', 'settings', 'Это не похоже на ссылку, попробуйте ещё раз.');
      c.pending.delete(chatId);
      c.update({ portfolioUrl: url });
      return [settingsScreen(c, 'Ссылка сохранена.')];
    }
  }
}

/** Любое сообщение владельца: ответ на вопрос бота или просто вызов меню. Команды и свободный текст другого смысла не имеют. */
export async function handleText(c: BotCtx, chatId: number, rawText: string): Promise<Reply[]> {
  const text = rawText.trim();
  const owner = c.settings().telegram.ownerId;
  if (owner === null) {
    const m = /^\/start(?:@\w+)?(?:\s+(\S+))?$/i.exec(text);
    if (!m) return [];
    const r = checkPairing(c, chatId, m[1] ?? '');
    if (!r.ok) return r.text ? [{ text: r.text }] : [];
    return [home(c, `Готово, бот привязан к вам, больше никто им пользоваться не сможет. Ваш Telegram ID: ${chatId}. Если это не тот ID, что зашит в коде бота, задайте его переменной OWNER_CHAT_ID, иначе после перезапуска бот не найдёт резервную копию.`)];
  }
  if (chatId !== owner) return [];
  const p = c.pending.get(chatId);
  if (p && !/^\/(start|menu)\b/i.test(text)) return onInput(c, chatId, text, p);
  c.pending.delete(chatId);
  return [home(c)];
}
