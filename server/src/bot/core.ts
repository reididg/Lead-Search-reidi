import { timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.js';
import type { AppSettings } from '../settings.js';
import { SECRET_NAMES, type SecretName, type SecretStore } from '../secrets.js';
import { BudgetExceeded, type BudgetGuard } from '../budget.js';
import { CATEGORIES, categoryByKey } from '../categories.js';
import { FailLimiter } from '../limiter.js';
import { cleanCity, syncTargets } from '../targets.js';
import { browseCount, browseFirst, browseNeighbor, browsePosition, deleteLead, leadStats, setStatus, type Lead, type Scope } from '../leads.js';
import { fetchGoogleDetails } from '../sources/google.js';
import type { FetchFn } from '../sources/types.js';
import type { SearchReport } from '../search.js';
import { esc, leadButtons, leadText, navButtons, viewFromLead } from './format.js';
import { getAnalysis, type PageFetchFn } from '../analyze.js';
import type { ImapFactory } from '../mail.js';
import { analyzeCmd, editCmd, emailCmd, legalCmd, makeDraft, makeLetter, statusCb } from './outreach.js';

export interface Button { text: string; data?: string; url?: string }
export interface Reply {
  text?: string;
  buttons?: Button[][];
  deleteIncoming?: boolean;   // удалить сообщение пользователя (там мог быть ключ)
  edit?: boolean;             // заменить сообщение, под которым нажата кнопка
  toast?: string;             // короткое всплывающее сообщение
  clearButtons?: boolean;
  silent?: boolean;
}

export interface BotCtx {
  db: Db;
  settings: () => AppSettings;
  update: (patch: unknown) => AppSettings;
  secrets: SecretStore;
  budget: BudgetGuard;
  fetch: FetchFn;
  pageFetch: PageFetchFn;
  imap: ImapFactory;
  pairing: { code: string; limiter: FailLimiter };
  runSearch: () => Promise<SearchReport>;
  send: (chatId: number, r: Reply) => Promise<void>;
  jobs: () => unknown[];
  state: { searching: boolean };
  restart: () => void;
}

// Старые ключи Google начинаются с AIza, новые с AQ. (с точкой внутри).
const GOOGLE_KEY = /^(?:AIza|AQ\.)[\w.-]{26,}$/;
const KEY_ALIASES: Record<string, { name: SecretName; hint: string; check: (v: string) => string | null }> = {
  gemini: { name: 'gemini_api_key', hint: 'ключ Gemini', check: (v) => (GOOGLE_KEY.test(v) ? null : 'Ключ Gemini начинается с AIza или AQ., без пробелов, не короче 30 символов') },
  places: { name: 'google_places_key', hint: 'ключ Google Places', check: (v) => (GOOGLE_KEY.test(v) ? null : 'Ключ Google начинается с AIza или AQ., без пробелов, не короче 30 символов') },
  gmail: { name: 'gmail_address', hint: 'адрес Gmail', check: (v) => (/^[^\s@]+@gmail\.com$/i.test(v) ? null : 'Нужен адрес вида имя@gmail.com') },
  gmailpass: { name: 'gmail_app_password', hint: 'пароль приложения Gmail', check: (v) => (/^[a-z]{16}$/.test(v) ? null : 'Пароль приложения состоит из 16 латинских букв (пробелы можно оставить)') },
};

const yesNo = (b: boolean) => (b ? 'да' : 'нет');
const hasKey = (c: BotCtx, n: SecretName) => (c.secrets.has(n) ? 'есть' : 'нет');

export const HELP = [
  '<b>LeadHunter</b>: ищу в Латвии бизнесы, которым нужен сайт.',
  '',
  '/status: состояние, лимиты, ключи',
  '/setup: что подключить и как',
  '/city добавить Rīga, /city удалить Rīga, /city: города',
  '/cats: выбрать категории',
  '/search: искать сейчас',
  '/leads: новые лиды (листаются кнопками)',
  '/all: все найденные лиды (листаются кнопками)',
  '/budget: расходы и лимиты',
  '/set: настройки (список: /set)',
  '/letter 12 [lv|ru|en]: составить письмо для лида',
  '/analyze 12: проверить сайт лида',
  '/email 12 адрес: указать почту, /legal 12 yes: подтвердить юрлицо',
  '/subject 12 текст, /body 12 текст: править письмо',
  '/delete 12: удалить лид и данные о нём',
  '/update: перезапуск и обновление до новой версии',
].join('\n');

export async function handleText(c: BotCtx, chatId: number, rawText: string): Promise<Reply[]> {
  const text = rawText.trim();
  const m = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  const cmd = m?.[1]?.toLowerCase();
  const arg = (m?.[2] ?? '').trim();
  const owner = c.settings().telegram.ownerId;

  if (owner === null) {
    if (cmd !== 'start') return [];
    return pair(c, chatId, arg);
  }
  if (chatId !== owner) return []; // чужим не отвечаем вообще

  if (!cmd) return [{ text: 'Не понял. Команды: /help' }];
  switch (cmd) {
    case 'start': case 'help': return [{ text: HELP }];
    case 'status': return [{ text: status(c) }];
    case 'setup': return [{ text: setup(c) }];
    case 'key': return key(c, arg);
    case 'unkey': return unkey(c, arg);
    case 'city': return city(c, arg);
    case 'cats': return [catsReply(c)];
    case 'search': return search(c, chatId);
    case 'leads': return browseStart(c, 'new');
    case 'all': return browseStart(c, 'all');
    case 'budget': return [{ text: budgetText(c) }];
    case 'set': return set(c, arg);
    case 'delete': return del(c, arg);
    case 'letter': { const [n, lang] = arg.split(/\s+/); return /^\d+$/.test(n ?? '') ? makeLetter(c, Number(n), lang?.toLowerCase()) : [{ text: 'Формат: /letter НОМЕР [lv|ru|en]' }]; }
    case 'analyze': return analyzeCmd(c, arg, (l) => showLead(c, l));
    case 'legal': return legalCmd(c, arg);
    case 'email': return emailCmd(c, arg);
    case 'subject': case 'body': return editCmd(c, cmd, arg);
    case 'update': c.restart(); return [{ text: 'Перезапускаюсь. Если бот работает как служба, он сам скачает новую версию. Подождите 1-3 минуты и отправьте /status.' }];
    default: return [{ text: 'Такой команды нет. /help' }];
  }
}

function pair(c: BotCtx, chatId: number, code: string): Reply[] {
  const k = String(chatId);
  const wait = c.pairing.limiter.blockedFor(k);
  if (wait > 0) return [];
  if (!code) return [{ text: 'Введите код привязки из журнала сервера: /start КОД' }];
  const a = Buffer.from(code.toUpperCase()), b = Buffer.from(c.pairing.code);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    c.pairing.limiter.fail(k);
    return [{ text: 'Код не подошёл.' }];
  }
  c.pairing.limiter.reset(k);
  c.update({ telegram: { ownerId: chatId } });
  return [{ text: `Готово, бот привязан к вам. Больше никто им пользоваться не сможет.\n\n${HELP}\n\nНачните с /setup\n\nВаш Telegram ID: <code>${chatId}</code>. Если это не тот ID, что зашит в коде бота, задайте его в настройках сервера переменной OWNER_CHAT_ID, иначе после перезапуска бот не найдёт резервную копию.` }];
}

function status(c: BotCtx): string {
  const s = c.settings();
  const st = leadStats(c.db);
  const b = c.budget.summary();
  const lastScan = c.db.prepare('SELECT MAX(last_run_at) t FROM scans').get() as { t: string | null };
  const targets = (c.db.prepare('SELECT COUNT(*) n FROM search_targets WHERE enabled = 1').get() as { n: number }).n;
  return [
    '<b>Ключи</b>',
    `Gemini: ${hasKey(c, 'gemini_api_key')}`,
    `Google Places: ${hasKey(c, 'google_places_key')} (включён: ${yesNo(s.search.googleEnabled)})`,
    `Gmail: ${hasKey(c, 'gmail_address')}, пароль приложения: ${hasKey(c, 'gmail_app_password')}`,
    '',
    `<b>Поиск</b>: городов ${s.selection.cities.length}, категорий ${s.selection.categories.length}, целей ${targets}`,
    `Последний прогон: ${lastScan.t ?? 'ещё не было'}`,
    `Показываются только лиды, у которых есть почта или WhatsApp: ${browseCount(c.db, 'all', s.notify.leadScoreThreshold)}`,
    `Лидов: новых ${st.byStatus.new ?? 0}, отложено ${st.byStatus.snoozed ?? 0}, отклонено ${st.byStatus.dismissed ?? 0}`,
    `Без сайта ${st.byState.none ?? 0}, соцсеть ${st.byState.social ?? 0}, сайт (ждут анализа) ${st.byState.site ?? 0}`,
    '',
    `Google сегодня: ${b.googleToday}/${b.googleDailyCap}, за месяц ${b.googleTextMonth}/${b.googleTextFree} бесплатных`,
  ].join('\n');
}

function setup(c: BotCtx): string {
  const out = ['<b>Что подключить</b> (всё по желанию, ничего не платное по умолчанию)', ''];
  out.push(`1. Города: ${c.settings().selection.cities.length ? 'готово' : 'добавьте командой /city добавить Rīga'}`);
  out.push(
    `2. OpenStreetMap: работает сразу, ключ не нужен.`,
    '',
    `3. Gemini (письма и оценка дизайна): ${hasKey(c, 'gemini_api_key')}`,
    '   Откройте aistudio.google.com/apikey, создайте ключ и отправьте мне: /key gemini ВАШ_КЛЮЧ',
    '',
    `4. Google Places (больше бизнесов): ${hasKey(c, 'google_places_key')}`,
    '   В Google Cloud включите Places API (New), привяжите карту, затем в «Квоты» поставьте лимит Text Search 30 запросов в день, создайте ключ и отправьте: /key places ВАШ_КЛЮЧ',
    '',
    `5. Gmail (черновики): ${hasKey(c, 'gmail_address')} / ${hasKey(c, 'gmail_app_password')}`,
    '   Включите двухэтапную защиту Google, на myaccount.google.com/apppasswords создайте пароль приложения.',
    '   Отправьте: /key gmail имя@gmail.com и /key gmailpass ПАРОЛЬ',
    '',
    'Сообщение с ключом я сразу удаляю из чата, а сам ключ храню в зашифрованном виде.',
  );
  return out.join('\n');
}

function key(c: BotCtx, arg: string): Reply[] {
  const [alias, ...rest] = arg.split(/\s+/);
  const def = alias ? KEY_ALIASES[alias.toLowerCase()] : undefined;
  const base = { deleteIncoming: true };
  if (!def) return [{ ...base, text: 'Формат: /key gemini|places|gmail|gmailpass ЗНАЧЕНИЕ' }];
  let value = rest.join(' ').trim();
  if (def.name === 'gmail_app_password') value = value.replace(/\s+/g, '');
  if (!value) return [{ ...base, text: `Формат: /key ${alias} ЗНАЧЕНИЕ` }];
  const err = def.check(value);
  if (err) return [{ ...base, text: `Не сохранил: ${err}.` }];
  c.secrets.set(def.name, value);
  return [{ ...base, text: `Сохранил: ${def.hint}. Сообщение с ним удалено из чата.` }];
}

function unkey(c: BotCtx, arg: string): Reply[] {
  const def = KEY_ALIASES[arg.toLowerCase()];
  if (!def) return [{ text: 'Формат: /unkey gemini|places|gmail|gmailpass' }];
  c.secrets.delete(def.name);
  return [{ text: `Удалил: ${def.hint}.` }];
}

function city(c: BotCtx, arg: string): Reply[] {
  const m = /^(добавить|удалить|add|del)\s+([\s\S]+)$/i.exec(arg);
  const cities = c.settings().selection.cities;
  if (!m) return [{ text: `Города: ${cities.length ? cities.map(esc).join(', ') : 'не выбраны'}\n\nДобавить: /city добавить Rīga\nУдалить: /city удалить Rīga\nНазвание должно совпадать с OpenStreetMap, например Rīga, Jelgava, Liepāja, Daugavpils.` }];
  const name = cleanCity(m[2]!);
  if (!name) return [{ text: 'Название города слишком короткое или содержит недопустимые символы.' }];
  const adding = /^(добавить|add)$/i.test(m[1]!);
  const next = adding ? (cities.some((x) => x.toLowerCase() === name.toLowerCase()) ? cities : [...cities, name]) : cities.filter((x) => x.toLowerCase() !== name.toLowerCase());
  if (adding && next.length > 20) return [{ text: 'Не больше 20 городов.' }];
  const s = c.update({ selection: { cities: next } });
  const n = syncTargets(c.db, s.selection);
  return [{ text: `${adding ? 'Добавил' : 'Убрал'}: ${esc(name)}. Городов: ${next.length}, целей поиска: ${n}.` }];
}

function catsReply(c: BotCtx): Reply {
  const sel = new Set(c.settings().selection.categories);
  return {
    text: 'Категории для поиска (нажмите, чтобы включить или выключить):',
    buttons: CATEGORIES.map((k) => [{ text: `${sel.has(k.key) ? '✓' : '·'} ${k.label}`, data: `cat:${k.key}` }]),
  };
}

async function search(c: BotCtx, chatId: number): Promise<Reply[]> {
  if (c.state.searching) return [{ text: 'Поиск уже идёт.' }];
  if (!c.settings().selection.cities.length) return [{ text: 'Сначала добавьте город: /city добавить Rīga' }];
  c.state.searching = true;
  try {
    await c.send(chatId, { text: 'Ищу. Это может занять несколько минут.' });
    const r = await c.runSearch();
    const lines = [`Готово. Проверено целей: ${r.scans}, новых: ${r.created}, склеено дублей: ${r.merged + r.duplicates}.`];
    if (r.noContact) lines.push(`Без почты и WhatsApp пропущено: ${r.noContact} (они не показываются).`);
    if (r.scans === 0 && !r.warnings.length) lines.push('Все цели уже проверялись недавно. Добавьте город или категорию.');
    for (const w of r.warnings.slice(0, 5)) lines.push(`⚠ ${esc(w)}`);
    return [{ text: lines.join('\n') }];
  } finally {
    c.state.searching = false;
  }
}

async function showLead(c: BotCtx, l: Lead, scope?: 'n' | 'a'): Promise<Reply> {
  let details;
  if (!l.name && l.google_place_id) {
    const key = c.secrets.get('google_places_key');
    if (!key) return { text: `№${l.id}: данные Google, нужен ключ Google Places, чтобы показать название.` };
    try {
      c.budget.reserve('places_details_enterprise');
      details = await fetchGoogleDetails(l.google_place_id, { fetch: c.fetch, apiKey: key });
    } catch (e) {
      const why = e instanceof BudgetExceeded ? e.reason : e instanceof Error ? e.message : 'ошибка';
      return { text: `№${l.id}: не удалось подгрузить данные Google (${esc(why)}).`, buttons: leadButtons(l, scope) };
    }
  }
  return { text: leadText(l, viewFromLead(l, details), getAnalysis(c.db, l.id)), buttons: leadButtons(l, scope) };
}

const SC: Record<'n' | 'a', Scope> = { n: 'new', a: 'all' };
const threshold = (c: BotCtx) => c.settings().notify.leadScoreThreshold;

/** Карточка лида при листании: номер в списке и две кнопки перехода. */
async function browseCard(c: BotCtx, l: Lead, sc: 'n' | 'a'): Promise<Reply> {
  const card = await showLead(c, l, sc);
  const th = threshold(c);
  const total = browseCount(c.db, SC[sc], th);
  const pos = browsePosition(c.db, SC[sc], th, l.id);
  const where = pos ? `<b>Лид ${pos} из ${total}</b>` : `<b>Всего в списке: ${total}</b>`;
  return { text: `${card.text}\n\n${where}`, buttons: [navButtons(sc, l.id), ...(card.buttons ?? [])] };
}

function emptyBrowse(c: BotCtx, scope: Scope): Reply {
  return { text: scope === 'new' ? 'Новых лидов с контактами нет. Попробуйте /search или посмотрите все найденные: /all' : 'Пока нет ни одного лида, у которого есть почта или WhatsApp. Попробуйте /search.' };
}

async function browseStart(c: BotCtx, scope: Scope): Promise<Reply[]> {
  const first = browseFirst(c.db, scope, threshold(c));
  if (!first) return [emptyBrowse(c, scope)];
  return [await browseCard(c, first, scope === 'new' ? 'n' : 'a')];
}

async function navigate(c: BotCtx, sc: 'n' | 'a', dir: 'newer' | 'older', id: number): Promise<Reply[]> {
  const next = browseNeighbor(c.db, SC[sc], threshold(c), id, dir);
  if (!next) return [{ toast: dir === 'older' ? 'Это самый старый лид' : 'Это самый новый лид' }];
  return [{ ...(await browseCard(c, next, sc)), edit: true }];
}

/** После «Отложить» или «Отклонить» при листании: показываем следующий лид (старее, иначе новее). */
async function afterAction(c: BotCtx, sc: 'n' | 'a', id: number, toast: string): Promise<Reply[]> {
  const th = threshold(c);
  const next = browseNeighbor(c.db, SC[sc], th, id, 'older') ?? browseNeighbor(c.db, SC[sc], th, id, 'newer');
  if (!next) return [{ toast }, { ...emptyBrowse(c, SC[sc]), edit: true }];
  return [{ toast }, { ...(await browseCard(c, next, sc)), edit: true }];
}

function budgetText(c: BotCtx): string {
  const s = c.settings(), b = c.budget.summary();
  return [
    '<b>Лимиты и расходы</b>',
    `Google Text Search: сегодня ${b.googleToday} из ${b.googleDailyCap}, за месяц ${b.googleTextMonth} из ${b.googleTextFree} бесплатных`,
    `Платные запросы Google: ${s.search.googleAllowPaid ? 'РАЗРЕШЕНЫ' : 'выключены'}, потрачено в этом месяце ${b.googleCostMonthEur.toFixed(2)} €`,
    `OpenStreetMap сегодня: ${b.osmToday} из ${b.osmDailyCap}`,
    `Месячный бюджет: ${s.budget.monthlyEurCap} €, дневной: ${s.budget.dailyEurCap} €`,
  ].join('\n');
}

const SET_HELP = [
  '<b>Настройки</b>',
  '/set google on|off: Google Places',
  '/set osm on|off: OpenStreetMap',
  '/set paid on|off: платные запросы Google (по умолчанию off)',
  '/set daily 30: запросов Google в день',
  '/set budget 15: месячный бюджет в евро',
  '/set lang lv|ru|en: язык писем',
  '/set portfolio https://...: ссылка на портфолио',
  '/set threshold 70: порог оценки для уведомления',
  '/set quiet 22:00 08:00: тихие часы',
].join('\n');

function set(c: BotCtx, arg: string): Reply[] {
  const [k, ...v] = arg.split(/\s+/).filter(Boolean);
  if (!k) return [{ text: SET_HELP }];
  const onOff = (x?: string) => (x === 'on' ? true : x === 'off' ? false : null);
  const num = (x?: string) => (x !== undefined && /^\d+(\.\d+)?$/.test(x) ? Number(x) : null);
  let patch: unknown = null;
  switch (k.toLowerCase()) {
    case 'google': { const b = onOff(v[0]); if (b !== null) patch = { search: { googleEnabled: b } }; break; }
    case 'osm': { const b = onOff(v[0]); if (b !== null) patch = { search: { osmEnabled: b } }; break; }
    case 'paid': { const b = onOff(v[0]); if (b !== null) patch = { search: { googleAllowPaid: b } }; break; }
    case 'daily': { const n = num(v[0]); if (n !== null) patch = { search: { googleDailyRequests: n } }; break; }
    case 'budget': { const n = num(v[0]); if (n !== null) patch = { budget: { monthlyEurCap: n } }; break; }
    case 'lang': if (['lv', 'ru', 'en'].includes(v[0] ?? '')) patch = { defaultLanguage: v[0] }; break;
    case 'portfolio': if (v[0]) patch = { portfolioUrl: v[0] }; break;
    case 'threshold': { const n = num(v[0]); if (n !== null) patch = { notify: { leadScoreThreshold: n } }; break; }
    case 'quiet': if (v[0] && v[1]) patch = { notify: { quietFrom: v[0], quietTo: v[1] } }; break;
  }
  if (!patch) return [{ text: `Не понял.\n\n${SET_HELP}` }];
  try {
    c.update(patch);
  } catch {
    return [{ text: 'Значение не подходит. Проверьте формат: /set' }];
  }
  return [{ text: k === 'paid' && v[0] === 'on' ? 'Платные запросы Google разрешены. Работают только в пределах месячного бюджета (/budget).' : 'Сохранено.' }];
}

function del(c: BotCtx, arg: string): Reply[] {
  const id = /^\d+$/.test(arg) ? Number(arg) : null;
  if (id === null) return [{ text: 'Формат: /delete НОМЕР' }];
  return [{ text: deleteLead(c.db, id) ? `Лид №${id} и все данные о нём удалены.` : 'Такого лида нет.' }];
}

export async function handleCallback(c: BotCtx, chatId: number, data: string): Promise<Reply[]> {
  if (chatId !== c.settings().telegram.ownerId) return [];
  const [kind, a, b, d] = data.split(':');
  if (kind === 'cat' && a && categoryByKey(a)) {
    const sel = c.settings().selection.categories;
    const next = sel.includes(a) ? sel.filter((x) => x !== a) : [...sel, a];
    const s = c.update({ selection: { categories: next } });
    syncTargets(c.db, s.selection);
    return [{ ...catsReply(c), edit: true }];
  }
  if (kind === 'nav' && (a === 'n' || a === 'a') && (b === 'newer' || b === 'older') && d && /^\d+$/.test(d)) return navigate(c, a, b, Number(d));
  if (kind === 'lead' && b && /^\d+$/.test(b)) {
    const id = Number(b);
    const sc = d === 'n' || d === 'a' ? d : null;
    if (a === 'snooze' || a === 'dismiss') {
      if (!setStatus(c.db, id, a === 'snooze' ? 'snoozed' : 'dismissed')) return [{ toast: 'Лид не найден' }];
      const toast = a === 'snooze' ? 'Отложено' : 'Отклонено';
      return sc ? afterAction(c, sc, id, toast) : [{ toast, clearButtons: true }];
    }
    if (a === 'letter') return makeLetter(c, id, d);
    if (a === 'draft') return makeDraft(c, id);
    if (a === 'st') return statusCb(c, id, d);
  }
  return [{ toast: 'Неизвестное действие' }];
}

