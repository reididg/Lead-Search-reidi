import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { handleCallback, handleText } from '../src/bot/menu.js';
import type { BotCtx, Reply } from '../src/bot/core.js';
import { SecretStore } from '../src/secrets.js';
import { FailLimiter } from '../src/limiter.js';
import { runSearch } from '../src/search.js';

export const OWNER = 111, STRANGER = 222, CODE = 'ABCD1234';
export const GEM = 'AIza' + 'x'.repeat(35);

export function setupBot(handler: Parameters<typeof fakeFetch>[0] = () => jsonResponse({ elements: [] }), extra: Partial<BotCtx> = {}) {
  const h = makeDb();
  const sent: { chatId: number; r: Reply }[] = [];
  const fetch = fakeFetch(handler);
  const secrets = new SecretStore(h.db, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-')), 'k'));
  const restarts = { n: 0 };
  const ctx: BotCtx = {
    db: h.db, settings: h.settings, update: h.update, secrets, budget: h.budget, fetch,
    pageFetch: async () => { throw new Error('нет сети'); },
    imap: () => { throw new Error('IMAP не должен вызываться'); },
    pairing: { code: CODE, limiter: new FailLimiter() },
    send: async (chatId, r) => { sent.push({ chatId, r }); },
    jobs: () => [], state: { searching: false }, pending: new Map(), notices: [],
    restart: () => { restarts.n++; },
    runSearch: (opts) => runSearch({
      db: h.db, fetch, settings: h.settings, budget: h.budget, now: h.clock.get,
      googleKey: () => (secrets.has('google_places_key') ? secrets.get('google_places_key') : undefined),
      notify: async (lead, live) => { await ctx.send(OWNER, { text: `${live.name}#${lead.id}` }); },
      warn: async () => {},
    }, opts),
    ...extra,
  };
  const progress: Reply[] = [];
  const say = (text: string, chat = OWNER) => handleText(ctx, chat, text);
  const cb = (data: string, chat = OWNER) => handleCallback(ctx, chat, data, async (r) => { progress.push(r); });
  return { ...h, ctx, say, cb, sent, secrets, fetch, restarts, progress };
}
export type Bot = ReturnType<typeof setupBot>;
export const paired = async (t: Bot) => { await t.say(`/start ${CODE}`); return t; };
export const text = (r: Reply[]) => r.map((x) => x.text ?? x.toast ?? '').join('\n');
export const dataOf = (r?: Reply) => (r?.buttons ?? []).flat().map((b) => b.data).filter(Boolean) as string[];
export const screen = (r: Reply[]) => r.find((x) => x.text)!;
