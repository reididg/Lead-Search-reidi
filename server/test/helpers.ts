import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { Scheduler } from '../src/scheduler.js';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/password.js';
import { LoginLimiter } from '../src/auth.js';

export const PASSWORD = 'correct horse battery';

export async function makeApp(extra: Record<string, string> = {}) {
  const config = loadConfig({
    NODE_ENV: 'test', APP_PASSWORD_HASH: await hashPassword(PASSWORD),
    PUBLIC_URL: 'http://localhost:3000', DATA_DIR: './data-test', ...extra,
  });
  const db = openDb(':memory:');
  const scheduler = new Scheduler(db, { info() {}, error() {} });
  const app = await buildApp({ config, db, scheduler, limiter: new LoginLimiter() });
  return { app, db, scheduler, config };
}

export async function login(app: Awaited<ReturnType<typeof makeApp>>['app']) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: PASSWORD } });
  const c = res.cookies.find((x) => x.name === 'lh_session');
  return { res, cookie: c ? `lh_session=${c.value}` : '' };
}
