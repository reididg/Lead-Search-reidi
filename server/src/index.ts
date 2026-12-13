import { randomBytes } from 'node:crypto';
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
import { leadButtons, leadText, viewFromLead } from './bot/format.js';
import type { FetchFn } from './sources/types.js';

const config = loadConfig();
process.env.TZ = config.TZ;
const db = openDb(config.dbPath);
const settings = () => getSettings(db);
const secrets = new SecretStore(db, config.keyPath);
const budget = new BudgetGuard(db, settings);
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const fetchFn = fetch as unknown as FetchFn;

syncTargets(db, settings().selection);

// Код привязки живёт только в памяти и пишется в журнал. Он нужен, пока бот ни к кому не привязан.
const pairingCode = (config.PAIRING_CODE ?? randomBytes(4).toString('hex')).toUpperCase();
if (settings().telegram.ownerId === null) {
  log(config.PAIRING_CODE
    ? 'Бот ещё не привязан. Откройте его в Telegram и отправьте /start и ваш код привязки.'
    : `Бот ещё не привязан. Откройте его в Telegram и отправьте: /start ${pairingCode}`);
}

const state = { searching: false };
const warned = new Map<string, string>();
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
      await send(owner, { text: leadText(lead, view), buttons: leadButtons(lead.id), silent });
    },
    warn: async (text: string) => {
      const owner = settings().telegram.ownerId;
      const day = new Date().toISOString().slice(0, 10);
      if (owner === null || warned.get(text) === day) return;
      warned.set(text, day);
      await send(owner, { text: `⚠ ${text}` });
    },
  });
  return {
    db, settings, update: (p) => updateSettings(db, p), secrets, budget, fetch: fetchFn,
    pairing: { code: pairingCode, limiter: new FailLimiter() },
    runSearch: () => runSearch(searchDeps()),
    send, jobs: () => scheduler.list(), state,
    // Выход с кодом 0: служба (systemd или Docker) перезапустит процесс и подтянет новую версию.
    restart: () => { setTimeout(() => void shutdown('/update'), 2000); },
  };
}, log, config.TELEGRAM_API_ROOT);

scheduler.register({
  name: 'search', intervalSeconds: 6 * 3600,
  run: async () => {
    if (state.searching || !settings().selection.cities.length) return;
    state.searching = true;
    try {
      const r = await tg.ctx.runSearch();
      for (const w of r.warnings) {
        const owner = settings().telegram.ownerId, day = new Date().toISOString().slice(0, 10);
        if (owner !== null && warned.get(w) !== day) { warned.set(w, day); await tg.send(owner, { text: `⚠ ${w}` }); }
      }
      log(`Поиск: целей ${r.scans}, новых ${r.created}, дублей ${r.duplicates + r.merged}`);
    } finally {
      state.searching = false;
    }
  },
});
scheduler.start();

const shutdown = async (sig: string) => {
  log(`${sig}: остановка`);
  await tg.bot.stop();
  await scheduler.stop();
  db.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await tg.bot.start({ onStart: (me) => log(`Бот @${me.username} запущен`) });
