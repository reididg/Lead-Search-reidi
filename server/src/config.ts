import { z } from 'zod';
import path from 'node:path';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATA_DIR: z.string().default('./data'),
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]{30,}$/, 'Токен выглядит как 123456789:AAH... (получите у @BotFather)'),
  TZ: z.string().default('Europe/Riga'),
  /** Только для тестов: адрес поддельного Bot API. */
  /** Порт для проверки «жив ли сервис» (на Render задаётся автоматически). Без него HTTP не запускается. */
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /** Ключ шифрования ключей API (32 байта в base64). Нужен там, где файловая система временная. */
  ENCRYPTION_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, 'ENCRYPTION_KEY: 32 байта в base64 (44 символа)').optional(),
  /** Ваш Telegram ID: по нему бот находит резервную копию после перезапуска. Бот присылает его при привязке. */
  // Telegram ID владельца. По умолчанию зашит в коде (по просьбе владельца), переменную в Render задавать не нужно.
  OWNER_CHAT_ID: z.coerce.number().int().positive().default(8976040526),
  /** Код привязки бота, который вы придумали сами (8-32 латинские буквы и цифры). Если не задан, генерируется случайный и пишется в журнал. */
  PAIRING_CODE: z.string().regex(/^[A-Za-z0-9]{8,32}$/, 'Код привязки: 8-32 латинские буквы и цифры').optional(),
  /** Свой сервер Overpass (через запятую). По умолчанию публичные зеркала. */
  OVERPASS_ENDPOINTS: z.string().optional(),
  TELEGRAM_API_ROOT: z.string().url().optional(),
  /** Публичный адрес сервиса: по нему Telegram скачивает картинки меню. Render задаёт RENDER_EXTERNAL_URL сам. */
  PUBLIC_URL: z.string().url().optional(),
  RENDER_EXTERNAL_URL: z.string().url().optional(),
});

export type Config = z.infer<typeof schema> & { dbPath: string; keyPath: string; assetBase?: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Ошибка настроек (.env):\n${lines.join('\n')}`);
  }
  const c = parsed.data;
  const base = (c.PUBLIC_URL ?? c.RENDER_EXTERNAL_URL)?.replace(/\/+$/, '');
  return { ...c, dbPath: path.resolve(c.DATA_DIR, 'leadhunter.db'), keyPath: path.resolve(c.DATA_DIR, 'secret.key'), assetBase: base ? `${base}/assets/menu` : undefined };
}
