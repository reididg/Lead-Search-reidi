import { timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.js';
import type { AppSettings } from '../settings.js';
import type { SecretName, SecretStore } from '../secrets.js';
import type { BudgetGuard } from '../budget.js';
import type { FailLimiter } from '../limiter.js';
import { browseCount, leadStats } from '../leads.js';
import type { FetchFn } from '../sources/types.js';
import type { SearchReport } from '../search.js';
import type { PageFetchFn } from '../analyze.js';
import type { ImapFactory } from '../mail.js';
import type { Btn } from './format.js';

export type Button = Btn;
export interface Reply {
  text?: string;
  buttons?: Button[][];
  /** Имя картинки раздела (server/assets/menu/<имя>.png). Показывается над текстом меню. */
  image?: string;
  toast?: string;             // короткое всплывающее сообщение
  silent?: boolean;
  /** Картинки, которые бот присылает отдельными сообщениями (скриншоты концепта). */
  photos?: { data: Buffer; caption?: string }[];
}

/** Что бот ждёт от владельца следующим сообщением (ввод города, ключа, текста письма и т.п.). */
export interface Pending {
  kind: 'city' | 'ad' | 'chan' | 'key' | 'email' | 'subject' | 'body' | 'wabody' | 'rebody' | 'portfolio';
  alias?: string;   // для ключей
  id?: number;      // для писем и почты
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
  runSearch: (opts?: { force?: boolean }) => Promise<SearchReport>;
  /** Адрес страницы, которая открывает письмо в почте (нужен публичный адрес сервиса). */
  mailUrl?: (letterId: number) => string | undefined;
  /** Адрес страницы концепта сайта (нужен публичный адрес сервиса). */
  conceptUrl?: (c: { lead_id: number; created_at: string }) => string | undefined;
  /** Адрес фото концепта на самом боте. */
  photoUrl?: (leadId: number, idx: number) => string | undefined;
  /** Отправка отдельного сообщения. Используется только для уведомлений о новых лидах. */
  send: (chatId: number, r: Reply) => Promise<void>;
  jobs: () => unknown[];
  state: { searching: boolean };
  pending: Map<number, Pending>;
  /** Короткие сообщения для владельца (предупреждения, восстановление данных). Показываются в меню, а не отдельными сообщениями. */
  notices: string[];
  restart: () => void;
  /** Удалить из чата всё, кроме меню, уведомлений о лидах и резервной копии. Возвращает, сколько сообщений просмотрено. */
  cleanChat?: (chatId: number, emit: (r: Reply) => Promise<void>) => Promise<number>;
}

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Старые ключи Google начинаются с AIza, новые с AQ. (с точкой внутри).
const GOOGLE_KEY = /^(?:AIza|AQ\.)[\w.-]{26,}$/;
export interface KeyDef { name: SecretName; label: string; hint: string; check: (v: string) => string | null; howTo: string }
export const KEY_DEFS: Record<string, KeyDef> = {
  gemini: {
    name: 'gemini_api_key', label: 'Gemini (письма)', hint: 'ключ Gemini',
    check: (v) => (GOOGLE_KEY.test(v) ? null : 'Ключ Gemini начинается с AIza или AQ., без пробелов, не короче 30 символов'),
    howTo: 'Откройте aistudio.google.com/apikey, создайте ключ и пришлите его сюда одним сообщением.',
  },
  places: {
    name: 'google_places_key', label: 'Google Places (поиск)', hint: 'ключ Google Places',
    check: (v) => (GOOGLE_KEY.test(v) ? null : 'Ключ Google начинается с AIza или AQ., без пробелов, не короче 30 символов'),
    howTo: 'В Google Cloud включите Places API (New), в «Квотах» поставьте лимит Text Search 30 запросов в день, создайте ключ и пришлите его сюда.',
  },
  gmail: {
    name: 'gmail_address', label: 'Gmail: адрес', hint: 'адрес Gmail',
    check: (v) => (/^[^\s@]+@gmail\.com$/i.test(v) ? null : 'Нужен адрес вида имя@gmail.com'),
    howTo: 'Пришлите ваш адрес Gmail, например имя@gmail.com.',
  },
  pexels: {
    name: 'pexels_api_key', label: 'Pexels (фото для концептов)', hint: 'ключ Pexels',
    check: (v) => (/^[A-Za-z0-9_-]{20,80}$/.test(v) ? null : 'Ключ Pexels состоит из латинских букв и цифр, без пробелов'),
    howTo: 'Необязательно, но фото будут намного лучше. Откройте pexels.com/api, зарегистрируйтесь бесплатно, нажмите «Your API Key» и пришлите ключ сюда.',
  },
  unsplash: {
    name: 'unsplash_access_key', label: 'Unsplash (фото, лучшее качество)', hint: 'ключ Unsplash',
    check: (v) => (/^[A-Za-z0-9_-]{20,80}$/.test(v) ? null : 'Нужен Access Key: латинские буквы, цифры, без пробелов'),
    howTo: 'Необязательно. На unsplash.com/developers создайте приложение (New Application) и пришлите Access Key.',
  },
  pixabay: {
    name: 'pixabay_api_key', label: 'Pixabay (фото)', hint: 'ключ Pixabay',
    check: (v) => (/^[0-9]{5,12}-[0-9a-f]{20,30}$/i.test(v) ? null : 'Ключ Pixabay выглядит как 12345678-abcdef0123456789abcdef012'),
    howTo: 'Необязательно. Зарегистрируйтесь на pixabay.com, откройте pixabay.com/api/docs, там ключ виден сразу. Пришлите его сюда.',
  },
  gmailpass: {
    name: 'gmail_app_password', label: 'Gmail: пароль приложения', hint: 'пароль приложения Gmail',
    check: (v) => (/^[a-z]{16}$/.test(v) ? null : 'Пароль приложения состоит из 16 латинских букв (пробелы можно оставить)'),
    howTo: 'Включите двухэтапную защиту Google, на myaccount.google.com/apppasswords создайте пароль приложения и пришлите его сюда.',
  },
};

/** Сохраняет ключ. Возвращает текст результата для показа в меню. Само сообщение с ключом удаляет адаптер Telegram. */
export function saveKey(c: BotCtx, alias: string, raw: string): { ok: boolean; text: string } {
  const def = KEY_DEFS[alias];
  if (!def) return { ok: false, text: 'Неизвестный ключ.' };
  let value = raw.trim();
  if (def.name === 'gmail_app_password') value = value.replace(/\s+/g, '');
  const err = def.check(value);
  if (err) return { ok: false, text: `Не сохранил: ${err}.` };
  c.secrets.set(def.name, value);
  return { ok: true, text: `Сохранил: ${def.hint}. Сообщение с ним удалено из чата.` };
}

const yesNo = (b: boolean) => (b ? 'да' : 'нет');
export const hasKey = (c: BotCtx, n: SecretName) => (c.secrets.has(n) ? 'есть' : 'нет');

export const HELP_TEXT = [
  '<b>Как это работает</b>',
  'Бот ищет в Латвии бизнесы, которым нужен сайт: без сайта, с соцсетью вместо сайта или со старым сайтом. Лид показывается, только если есть почта или номер для WhatsApp.',
  '',
  '1. «Города и категории»: выберите, где искать.',
  '2. «Искать сейчас» или подождите: бот ищет сам раз в несколько часов и присылает уведомление о новом лиде.',
  '3. «Лиды»: листайте кнопками, откройте WhatsApp или составьте письмо.',
  '4. Письмо уходит в черновики Gmail, отправляете вы сами. Писать можно только юрлицам (SIA, AS и т.п.).',
  '5. Отправили письмо или сообщение: нажмите «Отправил», лид уйдёт в «Отправленные». Через 3 дня там появится отметка «Пора напомнить», бот составит напоминание.',
  '6. После напоминания лид переходит в «Напоминания»: нажмите «Поступил ответ» (лид уйдёт в «Выполнено») или «Ответа нет» (лид удалится и больше не появится при поиске).',
  '',
  'Ключи и пароли хранятся зашифрованными, а сообщение с ключом бот сразу удаляет.',
].join('\n');

const STARTED = new Date();
/** Какая сборка сейчас работает: на Render номер коммита подставляется сам. */
export const buildInfo = () => {
  const commit = (process.env.RENDER_GIT_COMMIT ?? process.env.GIT_COMMIT ?? '').slice(0, 7);
  return `${commit || 'номер не известен'}, запущен ${STARTED.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
};

export function statusText(c: BotCtx): string {
  const s = c.settings();
  const st = leadStats(c.db);
  const b = c.budget.summary();
  const lastScan = c.db.prepare('SELECT MAX(last_run_at) t FROM scans').get() as { t: string | null };
  const targets = (c.db.prepare('SELECT COUNT(*) n FROM search_targets WHERE enabled = 1').get() as { n: number }).n;
  return [
    '<b>Статус</b>',
    `Версия: ${buildInfo()}, схема базы ${(c.db.prepare('SELECT MAX(id) m FROM _migrations').get() as { m: number }).m}`,
    `Gemini: ${hasKey(c, 'gemini_api_key')} · Google Places: ${hasKey(c, 'google_places_key')} (включён: ${yesNo(s.search.googleEnabled)})`,
    `Gmail: ${hasKey(c, 'gmail_address')}, пароль приложения: ${hasKey(c, 'gmail_app_password')}`,
    '',
    `Поиск: городов ${s.selection.cities.length}, категорий ${s.selection.categories.length}, целей ${targets}`,
    `Последний прогон: ${lastScan.t ?? 'ещё не было'}`,
    `Лидов с почтой или WhatsApp: ${browseCount(c.db, 'leads', s.notify.leadScoreThreshold)}`,
    `Новых ${st.byStatus.new ?? 0}, отложено ${st.byStatus.snoozed ?? 0}, отклонено ${st.byStatus.dismissed ?? 0}`,
    `Воронка: отправлено ${st.byStatus.sent ?? 0}, напоминаний ${st.byStatus.reminded ?? 0}, ответили ${st.byStatus.replied ?? 0}, без ответа ${st.byStatus.noreply ?? 0}, отказов ${st.byStatus.declined ?? 0}`,
    ...((st.byStatus.replied ?? 0) + (st.byStatus.noreply ?? 0) > 0 ? [`Ответили ${Math.round(((st.byStatus.replied ?? 0) / ((st.byStatus.replied ?? 0) + (st.byStatus.noreply ?? 0))) * 100)}% от завершённых (ответили и без ответа)`] : []),
    `Без сайта ${st.byState.none ?? 0}, соцсеть ${st.byState.social ?? 0}, сайт (анализ) ${st.byState.site ?? 0}`,
    '',
    '<b>Лимиты</b>',
    `Google Text Search: сегодня ${b.googleToday} из ${b.googleDailyCap}, за месяц ${b.googleTextMonth} из ${b.googleTextFree} бесплатных`,
    `Платные запросы Google: ${s.search.googleAllowPaid ? 'РАЗРЕШЕНЫ' : 'выключены'}, потрачено в этом месяце ${b.googleCostMonthEur.toFixed(2)} €`,
    `OpenStreetMap сегодня: ${b.osmToday} из ${b.osmDailyCap}`,
    `Бюджет: ${s.budget.monthlyEurCap} € в месяц, ${s.budget.dailyEurCap} € в день`,
  ].join('\n');
}

/** Проверка кода привязки. Возвращает null, если код не нужен или чат молчит. */
export function checkPairing(c: BotCtx, chatId: number, code: string): { ok: boolean; text?: string } {
  const k = String(chatId);
  if (c.pairing.limiter.blockedFor(k) > 0) return { ok: false };
  if (!code) return { ok: false, text: 'Введите код привязки из журнала сервера: /start КОД' };
  const a = Buffer.from(code.toUpperCase()), b = Buffer.from(c.pairing.code);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    c.pairing.limiter.fail(k);
    return { ok: false, text: 'Код не подошёл.' };
  }
  c.pairing.limiter.reset(k);
  c.update({ telegram: { ownerId: chatId } });
  return { ok: true };
}
