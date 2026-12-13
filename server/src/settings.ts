import { z } from 'zod';
import type { Db } from './db.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Формат ЧЧ:ММ');

/** Все настройки приложения. Значения по умолчанию безопасные и недорогие. */
export const settingsSchema = z.object({
  portfolioUrl: z.string().url().or(z.literal('')).default(''),
  senderName: z.string().min(1).max(80).default('Aleksejs Berkmans'),
  defaultLanguage: z.enum(['lv', 'ru', 'en']).default('lv'),
  budget: z
    .object({
      monthlyEurCap: z.number().min(0).max(1000).default(15),
      dailyEurCap: z.number().min(0).max(200).default(1),
      placesShareOfMonthly: z.number().min(0).max(1).default(0.67),
      eurPerUsd: z.number().min(0.5).max(2).default(0.86),
    })
    .prefault({}),
  push: z
    .object({
      leadScoreThreshold: z.number().int().min(0).max(100).default(70),
      adsEnabled: z.boolean().default(true),
      quietFrom: hhmm.default('22:00'),
      quietTo: hhmm.default('08:00'),
      digestAt: hhmm.default('09:00'),
    })
    .prefault({}),
  ads: z.object({ maxAgeDays: z.number().int().min(1).max(90).default(14) }).prefault({}),
});

export type AppSettings = z.infer<typeof settingsSchema>;

export function getSettings(db: Db): AppSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const obj: Record<string, unknown> = {};
  for (const r of rows) obj[r.key] = JSON.parse(r.value);
  return settingsSchema.parse(obj);
}

/** Частичное обновление верхнего уровня; результат проверяется целиком. */
export function updateSettings(db: Db, patch: unknown): AppSettings {
  const current = getSettings(db);
  const merged = settingsSchema.parse({ ...current, ...(patch as object) });
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const [k, v] of Object.entries(merged)) upsert.run(k, JSON.stringify(v));
  })();
  return merged;
}
