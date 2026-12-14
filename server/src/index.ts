import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Scheduler } from './scheduler.js';
import { getSettings, updateSettings } from './settings.js';
import { SecretStore } from './secrets.js';
import { BudgetGuard } from './budget.js';
import { FailLimiter } from './limiter.js';
import { runSearch } from './search.js';
import { syncTargets } from './targets.js';
import { isQuietHours } from './quiet.js';
import { createTelegram } from './bot/telegram.js';
import { leadText, notifyButtons, viewFromLead } from './bot/format.js';
import type { FetchFn } from './sources/types.js';
import { createBackup, restoreFrom, stateHash } from './backup.js';
import { downloadBackup, uploadBackup } from './bot/backup-telegram.js';
import { pageFetch } from './pagefetch.js';
import { realImap } from './mail.js';
import { analyzeBatch } from './pipeline.js';
import { getAnalysis } from './analyze.js';
import { esc } from './bot/core.js';
import { markAdsNotified, refreshAds, seedChannels, unnotifiedAds } from './ads.js';
import { ensureContacts, isContactable, markNotified } from './leads.js';
import { handleMailRequest, mailUrl } from './mailpage.js';
import { conceptCsp, conceptUrl, handleConceptRequest } from './concept.js';
import { handlePhotoRequest, photoUrl } from './photoproxy.js';

const config = loadConfig();
process.env.TZ = config.TZ;
// Лёгкий HTTP-ответ для внешнего пинга: он не даёт бесплатному серверу заснуть.
// Картинки меню: Telegram скачивает их отсюда, когда показывает меню. Отдаём только файлы из одной папки по белому списку имён.
const assetDir = new URL('../assets/menu/', import.meta.url);
const assets = new Map<string, Buffer>();
try {
  for (const f of fs.readdirSync(assetDir)) if (/^[a-z]+\.png$/.test(f)) assets.set(f, fs.readFileSync(new URL(f, assetDir)));
} catch { /* без картинок меню работает текстом */ }
const assetVersion = createHash('sha256').update(Buffer.concat([...assets.values()])).digest('hex').slice(0, 8);
const publicBase = config.assetBase?.replace(/\/assets\/menu$/, '');
const web = config.PORT ? http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url ?? '').startsWith('/p/')) {
    void handlePhotoRequest(db, secrets, fetchFn, req.url ?? '').then((r) => {
      res.statusCode = r?.status ?? 404; res.setHeader('content-type', r?.type ?? 'text/plain'); res.setHeader('cache-control', r?.status === 200 ? 'public, max-age=86400' : 'no-store'); res.setHeader('x-robots-tag', 'noindex'); res.end(r?.body ?? 'not found');
    }).catch(() => { res.statusCode = 500; res.end('error'); });
    return;
  }
  const m = /^\/assets\/menu\/([a-z]+\.png)(?:\?.*)?$/.exec(req.url ?? '');
  const img = m ? assets.get(m[1]!) : undefined;
  if (img) { res.statusCode = 200; res.setHeader('content-type', 'image/png'); res.setHeader('cache-control', 'public, max-age=86400'); res.end(img); return; }
  if (req.method === 'GET' && (req.url ?? '').startsWith('/m/')) {
    const page = handleMailRequest(db, secrets, req.url ?? '');
    if (page) { res.statusCode = page.status; res.setHeader('content-type', 'text/html; charset=utf-8'); res.setHeader('cache-control', 'no-store'); res.setHeader('referrer-policy', 'no-referrer'); res.end(page.html); return; }
  }
  if (req.method === 'GET' && (req.url ?? '').startsWith('/c/')) {
    const page = handleConceptRequest(db, secrets, req.url ?? '');
    if (page) { res.statusCode = page.status; res.setHeader('content-type', 'text/html; charset=utf-8'); res.setHeader('cache-control', 'no-store'); res.setHeader('referrer-policy', 'no-referrer'); res.setHeader('x-robots-tag', 'noindex, nofollow'); res.setHeader('content-security-policy', conceptCsp(publicBase)); res.end(page.html); return; }
  }
  res.statusCode = 200; res.setHeader('content-type', 'text/plain'); res.end('ok');
}).listen(config.PORT, '0.0.0.0') : null;
const db = openDb(config.dbPath);
const settings = () => getSettings(db);
const secrets = new SecretStore(db, config.keyPath, config.ENCRYPTION_KEY);
const budget = new BudgetGuard(db, settings);
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const fetchFn = fetch as unknown as FetchFn;

syncTargets(db, settings().selection);
ensureContacts(db);

// Код привязки живёт только в памяти и пишется в журнал. Он нужен, пока бот ни к кому не привязан.
const pairingCode = (config.PAIRING_CODE ?? randomBytes(4).toString('hex')).toUpperCase();
if (settings().telegram.ownerId === null) {
  log(config.PAIRING_CODE
    ? 'Бот ещё не привязан. Откройте его в Telegram и отправьте /start и ваш код привязки.'
    : `Бот ещё не привязан. Откройте его в Telegram и отправьте: /start ${pairingCode}`);
}

const state = { searching: false };
const warned = new Map<string, string>();
const notices: string[] = [];
const pending = new Map<number, import('./bot/core.js').Pending>();
/** Предупреждение попадает в меню (а не отдельным сообщением); одинаковое не чаще раза в сутки. */
const notice = (text: string) => {
  const day = new Date().toISOString().slice(0, 10);
  if (warned.get(text) === day) return;
  warned.set(text, day);
  notices.push(`⚠ ${text}`);
};
const scheduler = new Scheduler(db, { info: (o, m) => log(`${m ?? ''} ${JSON.stringify(o)}`), error: (o, m) => log(`ОШИБКА ${m ?? ''} ${JSON.stringify(o)}`) });

const tg = createTelegram(config.TELEGRAM_BOT_TOKEN, (send) => {
  const searchDeps = () => ({
    db, fetch: fetchFn, settings, budget,
    osmEndpoints: config.OVERPASS_ENDPOINTS?.split(',').map((x) => x.trim()).filter(Boolean),
    googleKey: () => (secrets.has('google_places_key') ? secrets.get('google_places_key') : undefined),
    notify: async (lead: import('./leads.js').Lead, live: { name: string; source: 'osm' | 'google' }) => {
      const owner = settings().telegram.ownerId;
      if (owner === null) return;
      const n = settings().notify;
      const silent = isQuietHours(new Date(), n.quietFrom, n.quietTo, config.TZ);
      const view = viewFromLead(lead, live.source === 'google' ? { name: live.name } : undefined);
      await send(owner, { text: leadText(lead, view), buttons: notifyButtons(lead), silent });
    },
    warn: async (text: string) => { notice(text); },
  });
  return {
    db, settings, update: (p) => updateSettings(db, p), secrets, budget, fetch: fetchFn, pageFetch, imap: realImap,
    pairing: { code: pairingCode, limiter: new FailLimiter() },
    runSearch: (opts) => runSearch(searchDeps(), opts),
    mailUrl: (id) => (publicBase ? mailUrl(publicBase, secrets, id) : undefined),
    conceptUrl: (c) => (publicBase ? conceptUrl(publicBase, secrets, c) : undefined),
    photoUrl: (l, i) => (publicBase ? photoUrl(publicBase, secrets, l, i) : undefined),
    send, jobs: () => scheduler.list(), state, pending, notices,
    // Выход с кодом 0: служба (systemd или Docker) перезапустит процесс и подтянет новую версию.
    restart: () => { setTimeout(() => void shutdown('/update'), 2000); },
  };
}, log, config.TELEGRAM_API_ROOT, { assetBase: assets.size ? config.assetBase : undefined, assetVersion, keepIds: () => (lastBackupMsg ? [lastBackupMsg] : []) });

scheduler.register({
  name: 'search', intervalSeconds: 6 * 3600,
  run: async () => {
    if (state.searching || !settings().selection.cities.length) return;
    state.searching = true;
    try {
      const r = await tg.ctx.runSearch();
      for (const w of r.warnings) notice(w);
      log(`Поиск: целей ${r.scans}, новых ${r.created}, дублей ${r.duplicates + r.merged}`);
    } finally {
      state.searching = false;
    }
  },
});
// Проверка сайтов: небольшими порциями, чтобы не нагружать чужие серверы и бесплатный хостинг.
scheduler.register({
  name: 'analyze', intervalSeconds: 300,
  run: async () => {
    const n = await analyzeBatch({ db, pageFetch, fetch: fetchFn, settings }, 5, async ({ lead, analysis }) => {
      const owner = settings().telegram.ownerId, nt = settings().notify;
      if (owner === null || lead.notified_at || lead.status !== 'new' || analysis.score < nt.leadScoreThreshold || !isContactable(lead)) return;
      const silent = isQuietHours(new Date(), nt.quietFrom, nt.quietTo, config.TZ);
      await tg.send(owner, { text: leadText(lead, viewFromLead(lead), getAnalysis(db, lead.id)), buttons: notifyButtons(lead), silent });
      markNotified(db, lead.id);
    });
    if (n) log(`Проверено сайтов: ${n}`);
  },
});
// Объявления: заказчики в Telegram-каналах и госзакупки. Раз в час, новые приходят уведомлением, не больше 5 за раз.
scheduler.register({
  name: 'ads', intervalSeconds: 3600,
  run: async () => {
    const s = settings();
    if (!s.notify.adsEnabled) return;
    const now = new Date();
    const rep = await refreshAds(db, fetchFn, now, s.ads.maxAgeDays, s.ads.channels);
    for (const e of rep.errors) notice(`Объявления, ${e}`);
    log(`Объявления: новых ${rep.created}, повторов ${rep.duplicates}, устаревших ${rep.old}${rep.errors.length ? `, ошибок ${rep.errors.length}` : ''}`);
    const owner = s.telegram.ownerId;
    if (owner === null) return;
    const fresh = unnotifiedAds(db, now);
    const silent = isQuietHours(now, s.notify.quietFrom, s.notify.quietTo, config.TZ);
    for (const ad of fresh.slice(0, 5)) {
      await tg.send(owner, {
        text: [`<b>Новое объявление</b>`, esc(ad.title.length > 160 ? `${ad.title.slice(0, 160)}…` : ad.title), ...(ad.org ? [esc(ad.org)] : []),
          `Бюджет: ${ad.budget ? esc(ad.budget) : 'не указан'}`,
          ...[ad.tg, ad.phone, ad.email].filter(Boolean).map((x) => esc(x!)),
          ...(ad.deadline ? [`Срок подачи: ${ad.deadline.split('-').reverse().join('.')}`] : [])].join('\n'),
        buttons: [[{ text: 'Открыть в меню', data: `dv:${ad.id}:n` }, { text: 'Открыть объявление', url: ad.url }]], silent,
      });
    }
    if (fresh.length > 5) await tg.send(owner, { text: `Ещё новых объявлений: ${fresh.length - 5}`, buttons: [[{ text: 'Открыть в меню', data: 'd:n' }]], silent });
    markAdsNotified(db, fresh.map((a) => a.id), now);
  },
});
// --- Резервная копия в Telegram (для серверов с временной памятью) ---
let lastHash = '';
let lastBackupMsg: number | undefined;
let pinWarned = false;

async function doBackup(): Promise<void> {
  const owner = settings().telegram.ownerId;
  if (owner === null) return;
  const h = stateHash(db);
  if (h === lastHash) return;
  const r = await uploadBackup(tg.bot.api, owner, await createBackup(db), lastBackupMsg);
  lastBackupMsg = r.messageId;
  lastHash = h;
  if (!r.pinned && !pinWarned) {
    pinWarned = true;
    notice('Не удалось закрепить резервную копию. Закрепите вручную сообщение с файлом leadhunter-backup.db, иначе после перезапуска данные не восстановятся.');
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${what}: нет ответа за ${ms / 1000} с`)), ms))]);

async function restoreOnStart(): Promise<void> {
  const owner = config.OWNER_CHAT_ID;
  if (settings().telegram.ownerId !== null || !owner) return;
  let restored = false;
  try {
    const r = await withTimeout(downloadBackup(tg.bot.api, config.TELEGRAM_BOT_TOKEN, owner, config.TELEGRAM_API_ROOT), 30_000, 'Поиск резервной копии');
    if (!r) log('Резервной копии в чате нет');
    else {
      const counts = restoreFrom(db, r.buf);
      syncTargets(db, settings().selection);
      ensureContacts(db);
      lastBackupMsg = r.messageId;
      lastHash = stateHash(db);
      restored = true;
      log(`Данные восстановлены из копии: ${JSON.stringify(counts)}`);
      notices.push(`Бот перезапускался. Данные восстановлены из резервной копии: лидов ${counts.leads ?? 0}, целей поиска ${counts.search_targets ?? 0}.`);
    }
  } catch (e) {
    log(`Не удалось восстановить данные: ${e instanceof Error ? e.message : String(e)}`);
  }
  // OWNER_CHAT_ID задаёт владелец в настройках сервера, поэтому ему можно доверять:
  // без копии привязываем бота к этому чату сами, чтобы он не молчал.
  if (settings().telegram.ownerId === null) {
    updateSettings(db, { telegram: { ownerId: owner } });
    log(`Бот привязан к OWNER_CHAT_ID ${owner}`);
  }
  if (!restored) notices.push('Бот перезапустился и не нашёл резервной копии, поэтому города, ключи и найденные лиды придётся добавить заново. Бот уже привязан к вам.');
}
await restoreOnStart();
{
  const bad = secrets.unreadable();
  if (bad.length) notices.push(`Сохранённые ключи не удалось расшифровать (${bad.join(', ')}): после перезапуска изменился ключ шифрования. Введите их заново в меню «Ключи», пока не появится письмо «Для черновиков нужен Gmail». Чтобы это не повторялось, задайте ENCRYPTION_KEY в настройках Render (docs/RENDER.md).`);
  else if (!config.ENCRYPTION_KEY && process.env.RENDER) notices.push('На Render не задан ENCRYPTION_KEY: после каждого перезапуска ключи (Gemini, Gmail) станут нечитаемыми, и их придётся вводить заново. Добавьте переменную ENCRYPTION_KEY, как описано в docs/RENDER.md.');
}
{
  const seed = seedChannels(settings().ads.channels, settings().ads.seedVersion);
  if (seed) { updateSettings(db, { ads: { channels: seed.channels, seedVersion: seed.version } }); log(`Каналы объявлений: ${seed.channels.join(', ')}`); }
}
// Меню показываем сразу после запуска: старое сообщение обновляется, а если его нет, создаётся новое.
{
  const owner = settings().telegram.ownerId;
  if (owner !== null && (notices.length || settings().telegram.panelId === null)) {
    await tg.showHome(owner).catch((e) => log(`Не удалось показать меню: ${e instanceof Error ? e.message : e}`));
  }
  await tg.bot.api.setMyCommands([{ command: 'menu', description: 'Открыть меню' }]).catch(() => {});
}

scheduler.register({ name: 'backup', intervalSeconds: 300, run: () => doBackup() });
scheduler.start();


const shutdown = async (sig: string) => {
  log(`${sig}: остановка`);
  await tg.bot.stop();
  await scheduler.stop();
  // Последняя копия перед остановкой (с таймаутом, чтобы не зависнуть).
  await Promise.race([doBackup().catch((e) => log(`Копия при остановке не удалась: ${e instanceof Error ? e.message : e}`)), new Promise((r) => setTimeout(r, 10_000))]);
  web?.close();
  db.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await tg.bot.start({ onStart: (me) => log(`Бот @${me.username} запущен`) });
