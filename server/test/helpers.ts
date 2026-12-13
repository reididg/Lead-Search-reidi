import { openDb } from '../src/db.js';
import { getSettings, updateSettings } from '../src/settings.js';
import { BudgetGuard } from '../src/budget.js';
import type { FetchFn } from '../src/sources/types.js';

export function makeDb() {
  const db = openDb(':memory:');
  let now = new Date('2026-12-13T10:00:00Z');
  const clock = { get: () => now, set: (d: string) => { now = new Date(d); } };
  const settings = () => getSettings(db);
  const budget = new BudgetGuard(db, settings, clock.get);
  return { db, clock, settings, budget, update: (p: unknown) => updateSettings(db, p) };
}

export function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body };
}

export function fakeFetch(handler: (url: string, init?: { body?: string; headers?: Record<string, string> }) => ReturnType<typeof jsonResponse>): FetchFn & { calls: { url: string; body?: string; headers?: Record<string, string> }[] } {
  const calls: { url: string; body?: string; headers?: Record<string, string> }[] = [];
  const f = (async (url: string, init?: { body?: string; headers?: Record<string, string> }) => { calls.push({ url, body: init?.body, headers: init?.headers }); return handler(url, init); }) as FetchFn & { calls: typeof calls };
  f.calls = calls;
  return f;
}
