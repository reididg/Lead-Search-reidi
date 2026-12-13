import { z } from 'zod';
import path from 'node:path';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATA_DIR: z.string().default('./data'),
  PUBLIC_URL: z.string().url().default('http://localhost:3000'),
  APP_PASSWORD_HASH: z.string().min(1, 'APP_PASSWORD_HASH не задан. Запустите: npm run hash-password'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  TZ: z.string().default('Europe/Riga'),
});

export type Config = z.infer<typeof schema> & { dbPath: string; cookieSecure: boolean };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Ошибка настроек (.env):\n${lines.join('\n')}`);
  }
  const c = parsed.data;
  const secure = c.COOKIE_SECURE ? c.COOKIE_SECURE === 'true' : c.PUBLIC_URL.startsWith('https://');
  return { ...c, dbPath: path.resolve(c.DATA_DIR, 'leadhunter.db'), cookieSecure: secure };
}
