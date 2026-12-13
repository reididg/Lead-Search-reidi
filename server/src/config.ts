import { z } from 'zod';
import path from 'node:path';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATA_DIR: z.string().default('./data'),
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]{30,}$/, 'Токен выглядит как 123456789:AAH... (получите у @BotFather)'),
  TZ: z.string().default('Europe/Riga'),
  /** Только для тестов: адрес поддельного Bot API. */
  /** Код привязки бота, который вы придумали сами (8-32 латинские буквы и цифры). Если не задан, генерируется случайный и пишется в журнал. */
  PAIRING_CODE: z.string().regex(/^[A-Za-z0-9]{8,32}$/, 'Код привязки: 8-32 латинские буквы и цифры').optional(),
  /** Свой сервер Overpass (через запятую). По умолчанию публичные зеркала. */
  OVERPASS_ENDPOINTS: z.string().optional(),
  TELEGRAM_API_ROOT: z.string().url().optional(),
});

export type Config = z.infer<typeof schema> & { dbPath: string; keyPath: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Ошибка настроек (.env):\n${lines.join('\n')}`);
  }
  const c = parsed.data;
  return { ...c, dbPath: path.resolve(c.DATA_DIR, 'leadhunter.db'), keyPath: path.resolve(c.DATA_DIR, 'secret.key') };
}
