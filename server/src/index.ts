import path from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Scheduler } from './scheduler.js';
import { buildApp } from './app.js';
import { purgeExpiredSessions } from './auth.js';

const config = loadConfig();
process.env.TZ = config.TZ;
const db = openDb(config.dbPath);

const logger = { info: (o: unknown, m?: string) => console.log(m ?? '', o), error: (o: unknown, m?: string) => console.error(m ?? '', o) };
const scheduler = new Scheduler(db, logger);
scheduler.register({ name: 'purge-sessions', intervalSeconds: 3600, run: () => void purgeExpiredSessions(db) });

const app = await buildApp({
  config, db, scheduler, logger: true,
  webDist: path.resolve(import.meta.dirname, '../../web/dist'),
});
scheduler.start();
await app.listen({ host: config.HOST, port: config.PORT });

const shutdown = async (sig: string) => {
  app.log.info(`${sig}: остановка`);
  await scheduler.stop();
  await app.close();
  db.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
