import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { verifyPassword } from './password.js';
import { COOKIE_NAME, LoginLimiter, createSession, destroySession, isValidSession } from './auth.js';
import { getSettings, updateSettings } from './settings.js';
import type { Scheduler } from './scheduler.js';

export interface AppDeps {
  config: Config;
  db: Db;
  scheduler: Scheduler;
  limiter?: LoginLimiter;
  webDist?: string;
  logger?: boolean;
}

const PUBLIC_PATHS = new Set(['/api/health', '/api/auth/login']);

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, scheduler } = deps;
  const limiter = deps.limiter ?? new LoginLimiter();
  const app = Fastify({ logger: deps.logger ?? false, trustProxy: true, bodyLimit: 1_000_000 });
  await app.register(cookie);

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store');
    if (config.cookieSecure) reply.header('Strict-Transport-Security', 'max-age=31536000');
  });

  // Защита от CSRF: изменяющие запросы принимаем только со своего Origin.
  const ownOrigin = new URL(config.PUBLIC_URL).origin;
  app.addHook('onRequest', async (req, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
    const origin = req.headers.origin;
    if (origin && origin !== ownOrigin && config.NODE_ENV === 'production') {
      return reply.code(403).send({ error: 'Чужой источник запроса' });
    }
  });

  app.addHook('onRequest', async (req, reply) => {
    const p = req.url.split('?')[0] ?? '';
    if (!p.startsWith('/api/') || PUBLIC_PATHS.has(p)) return;
    if (!isValidSession(db, req.cookies[COOKIE_NAME])) {
      return reply.code(401).send({ error: 'Нужен вход' });
    }
  });

  app.get('/api/health', async () => ({ ok: true }));

  app.post('/api/auth/login', async (req, reply) => {
    const ip = req.ip;
    const wait = limiter.blockedFor(ip);
    if (wait > 0) {
      reply.header('Retry-After', String(Math.ceil(wait / 1000)));
      return reply.code(429).send({ error: 'Слишком много попыток. Подождите и повторите.' });
    }
    const body = z.object({ password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!body.success || !(await verifyPassword(body.data.password, config.APP_PASSWORD_HASH))) {
      limiter.fail(ip);
      return reply.code(401).send({ error: 'Неверный пароль' });
    }
    limiter.reset(ip);
    const s = createSession(db, config.SESSION_TTL_DAYS, req.headers['user-agent']);
    reply.setCookie(COOKIE_NAME, s.token, {
      httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/', expires: s.expires,
    });
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    destroySession(db, req.cookies[COOKIE_NAME]);
    reply.clearCookie(COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async () => ({ ok: true }));

  app.get('/api/settings', async () => getSettings(db));
  app.put('/api/settings', async (req, reply) => {
    try {
      return updateSettings(db, req.body ?? {});
    } catch (e) {
      if (e instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Неверные настройки', issues: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
      }
      throw e;
    }
  });

  app.get('/api/system/jobs', async () => scheduler.list());

  const dist = deps.webDist;
  if (dist && fs.existsSync(path.join(dist, 'index.html'))) {
    await app.register(fastifyStatic, { root: dist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Не найдено' });
      return reply.sendFile('index.html');
    });
  }
  return app;
}
