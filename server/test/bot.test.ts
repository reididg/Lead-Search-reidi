import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { handleCallback, handleText, type BotCtx, type Reply } from '../src/bot/core.js';
import { SecretStore } from '../src/secrets.js';
import { FailLimiter } from '../src/limiter.js';
import { runSearch } from '../src/search.js';
import { isQuietHours } from '../src/quiet.js';
import { listLeads } from '../src/leads.js';

const OWNER = 111, STRANGER = 222, CODE = 'ABCD1234';
const GEM = 'AIza' + 'x'.repeat(35);

function setup(handler: Parameters<typeof fakeFetch>[0] = () => jsonResponse({ elements: [] }), extra: Partial<Pick<BotCtx, 'pageFetch' | 'imap'>> = {}) {
  const h = makeDb();
  const sent: { chatId: number; r: Reply }[] = [];
  const fetch = fakeFetch(handler);
  const secrets = new SecretStore(h.db, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-')), 'k'));
  const state = { searching: false };
  const restarts = { n: 0 };
  const ctx: BotCtx = {
    db: h.db, settings: h.settings, update: h.update, secrets, budget: h.budget, fetch,
    pageFetch: extra.pageFetch ?? (async () => { throw new Error('нет сети'); }),
    imap: extra.imap ?? (() => { throw new Error('IMAP не должен вызываться'); }),
    pairing: { code: CODE, limiter: new FailLimiter() },
    send: async (chatId, r) => { sent.push({ chatId, r }); },
    jobs: () => [], state, restart: () => { restarts.n++; },
    runSearch: () => runSearch({
      db: h.db, fetch, settings: h.settings, budget: h.budget, now: h.clock.get,
      googleKey: () => (secrets.has('google_places_key') ? secrets.get('google_places_key') : undefined),
      notify: async (lead, live) => { await ctx.send(OWNER, { text: `${live.name}#${lead.id}` }); },
      warn: async () => {},
    }),
  };
  const say = async (text: string, chat = OWNER) => handleText(ctx, chat, text);
  return { ...h, ctx, say, sent, secrets, fetch, restarts };
}
const paired = async (t: ReturnType<typeof setup>) => { await t.say(`/start ${CODE}`); return t; };
const text = (r: Reply[]) => r.map((x) => x.text ?? '').join('\n');

describe('привязка', () => {
  it('до привязки бот отвечает только на /start с правильным кодом', async () => {
    const t = setup();
    expect(await t.say('/status')).toEqual([]);
    expect(text(await t.say('/start неверный'))).toMatch(/не подошёл/);
    expect(t.settings().telegram.ownerId).toBeNull();
    expect(text(await t.say(`/start ${CODE.toLowerCase()}`))).toMatch(/привязан/);
    expect(t.settings().telegram.ownerId).toBe(OWNER);
  });
  it('после 5 неверных кодов чат блокируется, даже верный код не работает', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) await t.say('/start 00000000', STRANGER);
    expect(await t.say(`/start ${CODE}`, STRANGER)).toEqual([]);
    expect(t.settings().telegram.ownerId).toBeNull();
  });
  it('после привязки чужие игнорируются полностью, в том числе кнопки', async () => {
    const t = await paired(setup());
    expect(await t.say('/status', STRANGER)).toEqual([]);
    expect(await t.say(`/start ${CODE}`, STRANGER)).toEqual([]);
    expect(await handleCallback(t.ctx, STRANGER, 'lead:dismiss:1')).toEqual([]);
    expect(t.settings().telegram.ownerId).toBe(OWNER);
  });
});

describe('обновление', () => {
  it('/update перезапускает только по команде владельца', async () => {
    const t = await paired(setup());
    expect(await t.say('/update', STRANGER)).toEqual([]);
    expect(t.restarts.n).toBe(0);
    expect(text(await t.say('/update'))).toMatch(/Перезапускаюсь/);
    expect(t.restarts.n).toBe(1);
  });
  it('до привязки /update не работает', async () => {
    const t = setup();
    expect(await t.say('/update')).toEqual([]);
    expect(t.restarts.n).toBe(0);
  });
});

describe('конфиг', () => {
  it('код привязки проверяется', async () => {
    const { loadConfig } = await import('../src/config.js');
    const base = { TELEGRAM_BOT_TOKEN: '123456789:AAHfakefakefakefakefakefakefakefake1' };
    expect(loadConfig({ ...base, PAIRING_CODE: 'MyCode12345' }).PAIRING_CODE).toBe('MyCode12345');
    expect(() => loadConfig({ ...base, PAIRING_CODE: 'short' })).toThrow(/Код привязки/);
    expect(() => loadConfig({ ...base, PAIRING_CODE: 'has space 123' })).toThrow();
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: 'bad' })).toThrow(/BotFather/);
  });
});

describe('ключи', () => {
  it('сохраняет, удаляет сообщение пользователя и не повторяет ключ в ответе', async () => {
    const t = await paired(setup());
    const r = await t.say(`/key gemini ${GEM}`);
    expect(r[0]!.deleteIncoming).toBe(true);
    expect(r[0]!.text).not.toContain(GEM);
    expect(t.secrets.get('gemini_api_key')).toBe(GEM);
    expect(text(await t.say('/status'))).toMatch(/Gemini: есть/);
    expect(text(await t.say('/status'))).not.toContain(GEM);
  });
  it('принимает новый формат ключа Google (AQ. с точкой)', async () => {
    const t = await paired(setup());
    const k = 'AQ.' + 'Ab8R'.repeat(12);
    const r = await t.say(`/key gemini ${k}`);
    expect(r[0]!.deleteIncoming).toBe(true);
    expect(t.secrets.get('gemini_api_key')).toBe(k);
  });
  it('неверный формат не сохраняется, но сообщение всё равно удаляется', async () => {
    const t = await paired(setup());
    const r = await t.say('/key gemini секретная-строка');
    expect(r[0]!.deleteIncoming).toBe(true);
    expect(r[0]!.text).not.toContain('секретная');
    expect(t.secrets.has('gemini_api_key')).toBe(false);
  });
  it('пароль приложения принимается с пробелами как их показывает Google', async () => {
    const t = await paired(setup());
    await t.say('/key gmailpass abcd efgh ijkl mnop');
    expect(t.secrets.get('gmail_app_password')).toBe('abcdefghijklmnop');
    expect(text(await t.say('/key gmail не-почта'))).toMatch(/gmail\.com/);
  });
  it('/unkey удаляет', async () => {
    const t = await paired(setup());
    await t.say(`/key places ${GEM}`);
    await t.say('/unkey places');
    expect(t.secrets.has('google_places_key')).toBe(false);
  });
});

describe('города, категории, настройки', () => {
  it('города создают цели поиска = города × категории; повтор не дублирует', async () => {
    const t = await paired(setup());
    await t.say('/city добавить Rīga');
    await t.say('/city добавить rīga');
    await t.say('/city add Jelgava');
    const n = (t.db.prepare('SELECT COUNT(*) n FROM search_targets WHERE enabled = 1').get() as { n: number }).n;
    expect(n).toBe(2 * 4);
    await t.say('/city удалить Jelgava');
    expect((t.db.prepare('SELECT COUNT(*) n FROM search_targets WHERE enabled = 1').get() as { n: number }).n).toBe(4);
  });
  it('кнопки категорий переключают и пересчитывают цели', async () => {
    const t = await paired(setup());
    await t.say('/city добавить Rīga');
    const r = await handleCallback(t.ctx, OWNER, 'cat:gym');
    expect(r[0]!.edit).toBe(true);
    expect(t.settings().selection.categories).toContain('gym');
    await handleCallback(t.ctx, OWNER, 'cat:cafe');
    expect(t.settings().selection.categories).not.toContain('cafe');
    expect((t.db.prepare("SELECT COUNT(*) n FROM search_targets WHERE enabled = 1 AND category = 'cafe'").get() as { n: number }).n).toBe(0);
    expect((await handleCallback(t.ctx, OWNER, 'cat:evil'))[0]!.toast).toBeTruthy();
  });
  it('опасные символы в названии города вычищаются', async () => {
    const t = await paired(setup());
    await t.say('/city добавить Rīga<script>"');
    expect(t.settings().selection.cities).toEqual(['Rīgascript']);
  });
  it('/set меняет значения и отклоняет неверные', async () => {
    const t = await paired(setup());
    await t.say('/set paid on');
    expect(t.settings().search.googleAllowPaid).toBe(true);
    await t.say('/set daily 12');
    expect(t.settings().search).toMatchObject({ googleDailyRequests: 12, googleAllowPaid: true });
    expect(text(await t.say('/set daily 999999'))).toMatch(/не подходит/);
    expect(text(await t.say('/set quiet 25:00 08:00'))).toMatch(/не подходит/);
    await t.say('/set quiet 23:00 07:00');
    expect(t.settings().notify).toMatchObject({ quietFrom: '23:00', quietTo: '07:00' });
  });
});

describe('поиск и лиды из бота', () => {
  const osm = { elements: [{ type: 'node', id: 1, tags: { name: 'Bez Sajta', phone: '+371 22222222' } }, { type: 'node', id: 2, tags: { name: 'FB Only', website: 'https://facebook.com/x', email: 'fb@only.lv' } }] };
  it('/search без города подсказывает, что делать', async () => {
    const t = await paired(setup());
    expect(text(await t.say('/search'))).toMatch(/добавьте город/);
  });
  it('/search находит лидов, шлёт карточки, /leads показывает, кнопки меняют статус', async () => {
    const t = await paired(setup(() => jsonResponse(osm)));
    await t.say('/city добавить Rīga');
    const r = await t.say('/search');
    expect(text(r)).toMatch(/новых: 2/);
    expect(t.sent.map((s) => s.r.text)).toContain('Ищу. Это может занять несколько минут.');
    t.sent.length = 0;
    const shown = await t.say('/leads');
    expect(shown).toHaveLength(1); // одна карточка, а не все сразу
    expect(shown[0]!.text).toMatch(/OpenStreetMap/);
    expect(shown[0]!.text).toMatch(/Лид 1 из 2/);
    expect(shown[0]!.buttons!.flat().map((b) => b.data).filter(Boolean)).toEqual([expect.stringMatching(/^nav:n:newer:\d+$/), expect.stringMatching(/^nav:n:older:\d+$/), expect.stringMatching(/^lead:letter:\d+$/), expect.stringMatching(/^lead:snooze:\d+:n$/), expect.stringMatching(/^lead:dismiss:\d+:n$/)]);
    const id = listLeads(t.db)[0]!.id;
    const d = await handleCallback(t.ctx, OWNER, `lead:dismiss:${id}`);
    expect(d[0]).toMatchObject({ toast: 'Отклонено', clearButtons: true });
    expect(listLeads(t.db, { status: 'new' })).toHaveLength(1);
    expect(listLeads(t.db, { status: 'new' })).toHaveLength(1);
    expect(text(await t.say('/status'))).toMatch(/отклонено 1/);
  });
  it('параллельный /search не запускается дважды', async () => {
    const t = await paired(setup(() => jsonResponse(osm)));
    await t.say('/city добавить Rīga');
    t.ctx.state.searching = true;
    expect(text(await t.say('/search'))).toMatch(/уже идёт/);
  });
  it('/leads для места из Google подгружает название живым запросом и не сохраняет его', async () => {
    const t = await paired(setup((url) => (url.includes('places.googleapis.com/v1/places/') ? jsonResponse({ displayName: { text: 'Live Name' }, nationalPhoneNumber: '+371 2', formattedAddress: 'Adr 1' }) : jsonResponse({ elements: [] }))));
    t.secrets.set('google_places_key', GEM);
    t.db.prepare(`INSERT INTO leads (google_place_id, city, category, web_state, wa_basis, fp_name, created_at, updated_at) VALUES ('ChIJ1','Rīga','cafe','none','mobile','x','2026-12-13','2026-12-13')`).run();
    const r = await t.say('/leads');
    expect(r[0]!.text).toContain('Live Name');
    expect(r[0]!.text).toContain('Google Maps');
    expect(JSON.stringify(t.db.prepare('SELECT * FROM leads').all())).not.toContain('Live Name');
    expect(t.budget.unitsThisMonth('places_details_enterprise')).toBe(1);
  });
  it('/leads без ключа Google не падает', async () => {
    const t = await paired(setup());
    t.db.prepare(`INSERT INTO leads (google_place_id, city, category, web_state, wa_basis, fp_name, created_at, updated_at) VALUES ('ChIJ1','Rīga','cafe','none','mobile','x','2026-12-13','2026-12-13')`).run();
    const r = await t.say('/leads');
    expect(r[0]!.text).toMatch(/нужен ключ Google Places/);
  });
  it('/delete стирает лид', async () => {
    const t = await paired(setup(() => jsonResponse(osm)));
    await t.say('/city добавить Rīga'); await t.say('/search');
    const id = listLeads(t.db)[0]!.id;
    expect(text(await t.say(`/delete ${id}`))).toMatch(/удалены/);
    expect(listLeads(t.db)).toHaveLength(1);
    expect(text(await t.say('/delete 99999'))).toMatch(/нет/);
  });
  it('названия из OSM экранируются в HTML', async () => {
    const t = await paired(setup(() => jsonResponse({ elements: [{ type: 'node', id: 7, tags: { name: '<b>Evil</b> & Co', phone: '+371 22222222' } }] })));
    await t.say('/city добавить Rīga'); await t.say('/search'); t.sent.length = 0;
    const r = await t.say('/leads');
    expect(r[0]!.text).toContain('&lt;b&gt;Evil&lt;/b&gt; &amp; Co');
  });
});

describe('тихие часы', () => {
  it('переход через полночь и часовой пояс Риги (UTC+2 зимой)', () => {
    // 23:30 UTC = 01:30 Рига
    expect(isQuietHours(new Date('2026-12-13T23:30:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(true);
    // 08:00 UTC = 10:00 Рига
    expect(isQuietHours(new Date('2026-12-13T08:00:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(false);
    // граница: 06:00 UTC = 08:00 Рига, конец полуоткрыт
    expect(isQuietHours(new Date('2026-12-13T06:00:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(false);
    expect(isQuietHours(new Date('2026-12-13T05:59:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(true);
    expect(isQuietHours(new Date('2026-12-13T12:00:00Z'), '13:00', '15:00', 'UTC')).toBe(false);
    expect(isQuietHours(new Date('2026-12-13T12:00:00Z'), '10:00', '10:00', 'UTC')).toBe(false);
  });
});
