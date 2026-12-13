import { z } from 'zod';
import type { Db } from './db.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Формат ЧЧ:ММ');

/** Все настройки приложения. Значения по умолчанию безопасные и недорогие. */
export const settingsSchema = z.object({
  portfolioUrl: z.string().url().or(z.literal('')).default(''),
  senderName: z.string().min(1).max(80).default('Aleksejs Berkmans'),
  defaultLanguage: z.enum(['lv', 'ru', 'en']).default('lv'),
  /** auto: язык выбирается по сайту и названию компании; defaultLanguage нужен, когда признаков нет. */
  messageLanguage: z.enum(['auto', 'lv', 'ru', 'en']).default('auto'),
  /** Модель Gemini для писем. Если она исчезнет, бот сам подберёт доступную flash-модель. */
  geminiModel: z.string().regex(/^gemini-[\w.-]{2,40}$/).default('gemini-2.5-flash'),
  budget: z
    .object({
      monthlyEurCap: z.number().min(0).max(1000).default(15),
      dailyEurCap: z.number().min(0).max(200).default(1),
      placesShareOfMonthly: z.number().min(0).max(1).default(0.67),
      eurPerUsd: z.number().min(0.5).max(2).default(0.86),
    })
    .prefault({}),
  notify: z
    .object({
      leadScoreThreshold: z.number().int().min(0).max(100).default(70),
      adsEnabled: z.boolean().default(true),
      quietFrom: hhmm.default('22:00'),
      quietTo: hhmm.default('08:00'),
      digestAt: hhmm.default('09:00'),
    })
    .prefault({}),
  search: z
    .object({
      osmEnabled: z.boolean().default(true),
      googleEnabled: z.boolean().default(true),
      googleAllowPaid: z.boolean().default(false),
      googleDailyRequests: z.number().int().min(0).max(1000).default(30),
      googleMaxPages: z.number().int().min(1).max(3).default(1),
      osmDailyQueries: z.number().int().min(0).max(1000).default(100),
      rescanDaysOsm: z.number().int().min(1).max(365).default(7),
      rescanDaysGoogle: z.number().int().min(1).max(365).default(30),
      targetsPerRun: z.number().int().min(1).max(50).default(4),
    })
    .prefault({}),
  selection: z
    .object({
      cities: z.array(z.string().min(1).max(60)).max(20).default([]),
      categories: z.array(z.string()).max(30).default(['cafe', 'salon', 'autoservice', 'clinic']),
    })
    .prefault({}),
  telegram: z.object({ ownerId: z.number().int().nullable().default(null), panelId: z.number().int().nullable().default(null), keepIds: z.array(z.number().int()).max(2000).default([]) }).prefault({}),
  ads: z.object({ maxAgeDays: z.number().int().min(1).max(90).default(14), seedVersion: z.number().int().min(0).default(0), channels: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{3,31}$/)).max(30).default([]) }).prefault({}),
});

export type AppSettings = z.infer<typeof settingsSchema>;

export function getSettings(db: Db): AppSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const obj: Record<string, unknown> = {};
  for (const r of rows) obj[r.key] = JSON.parse(r.value);
  return settingsSchema.parse(obj);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  return out;
}

/** Частичное обновление с глубоким слиянием: незатронутые вложенные поля сохраняются. Результат проверяется целиком. */
export function updateSettings(db: Db, patch: unknown): AppSettings {
  const current = getSettings(db);
  const merged = settingsSchema.parse(deepMerge(current, isObj(patch) ? patch : {}));
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const [k, v] of Object.entries(merged)) upsert.run(k, JSON.stringify(v));
  })();
  return merged;
}
