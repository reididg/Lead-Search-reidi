import { describe, it, expect } from 'vitest';
import { classifyWebsite, normalizeName, registrableDomain } from '../src/classify.js';
import { buildOverpassQuery, parseOverpass, searchOsm } from '../src/sources/osm.js';
import { checkOpenNow, parseTextSearch, searchGooglePage, TEXT_SEARCH_FIELD_MASK } from '../src/sources/google.js';
import { BudgetExceeded } from '../src/budget.js';
import { ingest, listLeads, getLead } from '../src/leads.js';
import { runSearch } from '../src/search.js';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { SecretStore } from '../src/secrets.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('классификация сайта', () => {
  it('нет сайта', () => {
    for (const v of [undefined, '', '  ', 'none', '-', 'не url']) expect(classifyWebsite(v).state).toBe('none');
  });
  it('соцсети и ссылки-визитки', () => {
    for (const v of ['https://www.facebook.com/kafe', 'instagram.com/kafe', 'https://linktr.ee/x', 'https://m.facebook.com/p', 'https://taplink.cc/a', 'https://t.me/x', 'wa.me/371'])
      expect(classifyWebsite(v).state, v).toBe('social');
  });
  it('настоящий сайт, схема добавляется', () => {
    const c = classifyWebsite('kafe.lv/en');
    expect(c).toMatchObject({ state: 'site', domain: 'kafe.lv', url: 'https://kafe.lv/en' });
    expect(classifyWebsite('https://www.mysite.com.lv').domain).toBe('mysite.com.lv');
  });
  it('facebook.com.evil.lv не считается соцсетью', () => {
    expect(classifyWebsite('https://facebook.com.evil.lv').state).toBe('site');
  });
  it('нормализация имени', () => {
    expect(normalizeName('SIA "Kafejnīca Rīga"')).toBe(normalizeName('kafejnica riga'));
    expect(registrableDomain('shop.example.lv')).toBe('example.lv');
  });
});

describe('OpenStreetMap', () => {
  it('запрос содержит город и все условия категории', () => {
    const q = buildOverpassQuery('Rīga', ['["shop"="hairdresser"]', '["shop"="beauty"]']);
    expect(q).toContain('["name"="Rīga"]');
    expect(q).toContain('["shop"="hairdresser"]');
    expect(q).toContain('["shop"="beauty"]');
  });
  it('кавычки в названии города экранируются', () => {
    expect(buildOverpassQuery('A"B', ['["a"="b"]'])).toContain('A\\"B');
  });
  it('разбор: сайт, соцсеть, без имени и заброшенные пропускаются', () => {
    const json = { elements: [
      { type: 'node', id: 1, tags: { name: 'A', website: 'https://a.lv', phone: '+371 1' } },
      { type: 'node', id: 2, tags: { name: 'B', 'contact:facebook': 'https://facebook.com/b' } },
      { type: 'node', id: 3, tags: { amenity: 'cafe' } },
      { type: 'way', id: 4, tags: { name: 'D', 'disused:amenity': 'cafe' } },
      { type: 'way', id: 5, tags: { name: 'E', 'addr:street': 'Brīvības iela', 'addr:housenumber': '5', 'addr:city': 'Rīga' } },
    ] };
    const r = parseOverpass(json, 'Rīga', 'cafe');
    expect(r.map((x) => x.ref)).toEqual(['node/1', 'node/2', 'way/5']);
    expect(r[2]!.address).toBe('Brīvības iela 5, Rīga');
    expect(classifyWebsite(r[1]!.website).state).toBe('social');
  });
  it('переключается на запасной сервер при 429 и 504', async () => {
    const f = fakeFetch((url) => (url.includes('overpass-api.de') ? jsonResponse({}, 429) : url.includes('private.coffee') ? jsonResponse({}, 504) : jsonResponse({ elements: [{ type: 'node', id: 9, tags: { name: 'Z' } }] })));
    const r = await searchOsm({ city: 'Rīga', category: 'cafe' }, { fetch: f, endpoints: ['https://overpass-api.de/a', 'https://overpass.private.coffee/a', 'https://c.example/a'] });
    expect(r).toHaveLength(1);
    expect(f.calls).toHaveLength(3);
  });
  it('страница-ошибка с кодом 200 не ломает поиск: берётся следующее зеркало', async () => {
    const page = '<?xml version="1.0"?><html><body><p><strong style="color:#FF0000">Error</strong>: runtime error: open64: 2 No such file </p></body></html>';
    const f = fakeFetch((url) => (url.includes('overpass-api.de') ? { ok: true, status: 200, text: async () => page, json: async () => { throw new SyntaxError('x'); } } : jsonResponse({ elements: [{ type: 'node', id: 9, tags: { name: 'Z' } }] })));
    const r = await searchOsm({ city: 'Rīga', category: 'cafe' }, { fetch: f, endpoints: ['https://overpass-api.de/a', 'https://b.example/a'] });
    expect(r).toHaveLength(1);
  });
  it('если все зеркала не ответили, в ошибке видно причину по каждому', async () => {
    const page = '<html><body><strong>Error</strong>: runtime error: open64: 2 No such file </body></html>';
    const f = fakeFetch(() => ({ ok: true, status: 200, text: async () => page, json: async () => { throw new SyntaxError('x'); } }));
    await expect(searchOsm({ city: 'Rīga', category: 'cafe' }, { fetch: f, endpoints: ['https://a.example/x', 'https://b.example/x'] })).rejects.toThrow(/a\.example: runtime error.*b\.example: runtime error/);
  });
  it('403 (адрес заблокирован одним сервером) не останавливает поиск', async () => {
    const f = fakeFetch((url) => (url.includes('overpass-api.de') ? jsonResponse({}, 403) : jsonResponse({ elements: [{ type: 'node', id: 9, tags: { name: 'Z' } }] })));
    const r = await searchOsm({ city: 'Rīga', category: 'cafe' }, { fetch: f, endpoints: ['https://overpass-api.de/a', 'https://b.example/a'] });
    expect(r).toHaveLength(1);
  });
  it('ошибка запроса (400) не перебирает серверы', async () => {
    const f = fakeFetch(() => jsonResponse({}, 400));
    await expect(searchOsm({ city: 'X', category: 'cafe' }, { fetch: f })).rejects.toThrow(/400/);
    expect(f.calls).toHaveLength(1);
  });
  it('некорректный ответ даёт понятную ошибку', async () => {
    expect(() => parseOverpass({ foo: 1 }, 'a', 'b')).toThrow(/elements/);
  });
});

describe('Google Places', () => {
  it('запрос: ключ в заголовке, маска полей, латышская фраза, не в URL', async () => {
    const f = fakeFetch(() => jsonResponse({ places: [] }));
    await searchGooglePage({ city: 'Rīga', category: 'salon' }, { fetch: f, apiKey: 'KEY123' });
    const c = f.calls[0]!;
    expect(c.url).toBe('https://places.googleapis.com/v1/places:searchText');
    expect(c.url).not.toContain('KEY123');
    expect(c.headers!['X-Goog-Api-Key']).toBe('KEY123');
    expect(c.headers!['X-Goog-FieldMask']).toBe(TEXT_SEARCH_FIELD_MASK);
    expect(JSON.parse(c.body!)).toMatchObject({ textQuery: 'skaistumkopšanas salons Rīga', languageCode: 'lv', regionCode: 'LV', pageSize: 20 });
  });
  it('закрытые места пропускаются', () => {
    const r = parseTextSearch({ places: [
      { id: 'a', displayName: { text: 'A' }, businessStatus: 'OPERATIONAL' },
      { id: 'b', displayName: { text: 'B' }, businessStatus: 'CLOSED_PERMANENTLY' },
      { id: 'c' },
      { id: 'd', displayName: { text: 'D' }, businessStatus: 'CLOSED_TEMPORARILY' },
    ], nextPageToken: 't' }, 'Rīga', 'cafe');
    expect(r.candidates.map((x) => x.ref)).toEqual(['a']);
    expect(r.nextPageToken).toBe('t');
  });
  it('403 даёт понятное сообщение без ключа', async () => {
    const f = fakeFetch(() => jsonResponse({ error: { message: 'API key not valid' } }, 403));
    const err = (await searchGooglePage({ city: 'R', category: 'cafe' }, { fetch: f, apiKey: 'SECRETKEY' }).then(() => null, (e: unknown) => e)) as Error;
    expect(err.message).toMatch(/ключ/);
    expect(err.message).not.toContain('SECRETKEY');
  });
});

describe('checkOpenNow', () => {
  const run = (places: unknown[]) => checkOpenNow({ name: 'Rīts', city: 'Rīga' }, { fetch: fakeFetch(() => jsonResponse({ places })), apiKey: 'K' });
  it('работает, закрыто, не найдено или другое место', async () => {
    expect(await run([{ id: '1', displayName: { text: 'Rīts' }, businessStatus: 'OPERATIONAL' }])).toBe('open');
    expect(await run([{ id: '1', displayName: { text: 'RĪTS' }, businessStatus: 'CLOSED_PERMANENTLY' }])).toBe('closed');
    expect(await run([{ id: '1', displayName: { text: 'Cits kafe' }, businessStatus: 'CLOSED_PERMANENTLY' }])).toBe('unknown');
    expect(await run([])).toBe('unknown');
  });
  it('в запросе только поля Pro и ключ в заголовке', async () => {
    const f = fakeFetch(() => jsonResponse({ places: [] }));
    await checkOpenNow({ name: 'Rīts', city: 'Rīga' }, { fetch: f, apiKey: 'K' });
    expect(f.calls[0]!.headers!['X-Goog-FieldMask']).toBe('places.id,places.displayName,places.businessStatus');
    expect(f.calls[0]!.url).not.toContain('K');
  });
});

describe('бюджет', () => {
  it('бесплатный лимит с запасом, платные запросы выключены', () => {
    const { budget, update, db } = makeDb();
    update({ search: { googleDailyRequests: 1000 } });
    for (let i = 0; i < 950; i++) budget.reserve('places_text_enterprise');
    expect(() => budget.reserve('places_text_enterprise')).toThrow(/Бесплатный месячный лимит/);
    const n = (db.prepare('SELECT SUM(units) n FROM usage_ledger').get() as { n: number }).n;
    expect(n).toBe(950); // отказ ничего не записал
  });
  it('дневной лимит и сброс на следующий день', () => {
    const { budget, update, clock } = makeDb();
    update({ search: { googleDailyRequests: 2 } });
    budget.reserve('places_text_enterprise'); budget.reserve('places_text_enterprise');
    expect(() => budget.reserve('places_text_enterprise')).toThrow(BudgetExceeded);
    clock.set('2026-12-14T10:00:00Z');
    expect(() => budget.reserve('places_text_enterprise')).not.toThrow();
  });
  it('платные запросы разрешены: считаются деньги и режутся по бюджету', () => {
    const { budget, update } = makeDb();
    update({ search: { googleAllowPaid: true, googleDailyRequests: 1000 }, budget: { monthlyEurCap: 1, dailyEurCap: 10, placesShareOfMonthly: 1, eurPerUsd: 1 } });
    for (let i = 0; i < 950; i++) budget.reserve('places_text_enterprise'); // бесплатные
    let paid = 0;
    expect(() => { for (let i = 0; i < 100; i++) { budget.reserve('places_text_enterprise'); paid++; } }).toThrow(/бюджет/i);
    expect(paid).toBe(28); // 28 * 0.035 = 0.98 евро, 29-й превысил бы 1 евро
    expect(budget.costThisMonth('google_places')).toBeCloseTo(0.98, 5);
  });
  it('OSM имеет свой дневной лимит', () => {
    const { budget, update } = makeDb();
    update({ search: { osmDailyQueries: 1 } });
    budget.reserve('osm_overpass');
    expect(() => budget.reserve('osm_overpass')).toThrow(/OpenStreetMap/);
  });
});

describe('дубли и политика данных Google', () => {
  const base = { city: 'Rīga', category: 'cafe' };
  it('тот же источник и ref', () => {
    const { db } = makeDb();
    const a = ingest(db, { ...base, source: 'osm', ref: 'node/1', name: 'Kafe' });
    const b = ingest(db, { ...base, source: 'osm', ref: 'node/1', name: 'Kafe' });
    expect(a.action).toBe('created'); expect(b).toEqual({ action: 'duplicate', id: (a as { id: number }).id });
  });
  it('OSM и Google об одном месте склеиваются по имени', () => {
    const { db } = makeDb();
    const a = ingest(db, { ...base, source: 'osm', ref: 'node/1', name: 'SIA "Kafejnīca Mēness"' });
    const g = ingest(db, { ...base, source: 'google', ref: 'ChIJ1', name: 'Kafejnica Meness' });
    expect(g.action).toBe('merged');
    expect(getLead(db, (a as { id: number }).id)!.google_place_id).toBe('ChIJ1');
    expect((db.prepare('SELECT COUNT(*) n FROM leads').get() as { n: number }).n).toBe(1);
  });
  it('склейка по домену при разных названиях', () => {
    const { db } = makeDb();
    ingest(db, { ...base, source: 'osm', ref: 'node/1', name: 'Alfa', website: 'https://www.shared.lv' });
    expect(ingest(db, { ...base, source: 'google', ref: 'g1', name: 'Beta', website: 'https://shared.lv/contact' }).action).toBe('merged');
  });
  it('разные компании с одной страницей facebook не склеиваются', () => {
    const { db } = makeDb();
    ingest(db, { ...base, source: 'osm', ref: 'node/1', name: 'Alfa', website: 'https://facebook.com/a' });
    expect(ingest(db, { ...base, source: 'osm', ref: 'node/2', name: 'Beta', website: 'https://facebook.com/b' }).action).toBe('created');
  });
  it('одноимённые в разных городах не склеиваются', () => {
    const { db } = makeDb();
    ingest(db, { ...base, source: 'osm', ref: 'node/1', name: 'Kafe' });
    expect(ingest(db, { ...base, city: 'Liepāja', source: 'osm', ref: 'node/2', name: 'Kafe' }).action).toBe('created');
  });
  it('для Google в БД нет имени, сайта и телефона', () => {
    const { db } = makeDb();
    const r = ingest(db, { ...base, source: 'google', ref: 'ChIJ9', name: 'Secret Name', website: 'https://secret.lv', phone: '+371 123' }) as { id: number };
    const row = getLead(db, r.id)!;
    expect(row).toMatchObject({ google_place_id: 'ChIJ9', name: null, website: null, phone: null, address: null, web_state: 'site' });
    const dump = JSON.stringify(db.prepare('SELECT * FROM leads').all());
    expect(dump).not.toContain('Secret'); expect(dump).not.toContain('secret.lv');
  });
});

describe('поисковый прогон', () => {
  const setup = (osm: unknown, google?: unknown) => {
    const h = makeDb();
    h.db.prepare('INSERT INTO search_targets (city, category) VALUES (?,?)').run('Rīga', 'cafe');
    const fetch = fakeFetch((url) => (url.includes('places.googleapis') ? jsonResponse(google ?? { places: [] }) : jsonResponse(osm)));
    const notified: { id: number; name: string; source: string }[] = [];
    const deps = {
      db: h.db, fetch, settings: h.settings, budget: h.budget, now: h.clock.get,
      googleKey: () => (google ? 'KEY' : undefined),
      notify: async (l: { id: number }, live: { name: string; source: string }) => { notified.push({ id: l.id, ...live }); },
      warn: async () => {},
    };
    return { ...h, fetch, deps, notified };
  };
  const osm = { elements: [
    { type: 'node', id: 1, tags: { name: 'Bez Sajta', phone: '+371 22222222' } },
    { type: 'node', id: 2, tags: { name: 'Tikai FB', website: 'https://facebook.com/x', email: 'fb@tikai.lv' } },
    { type: 'node', id: 3, tags: { name: 'Ar Sajtu', website: 'https://arsaitu.lv', phone: '+371 29999999' } },
  ] };

  it('уведомляет только о лидах без сайта и с соцсетью', async () => {
    const t = setup(osm);
    const rep = await runSearch(t.deps);
    expect(rep).toMatchObject({ scans: 1, created: 3, duplicates: 0 });
    expect(t.notified.map((n) => n.name)).toEqual(['Bez Sajta', 'Tikai FB']);
    expect(listLeads(t.db).map((l) => l.name).sort()).toEqual(['Bez Sajta', 'Tikai FB']);
  });
  it('повторный прогон сразу не ходит в сеть, через неделю даёт 0 новых', async () => {
    const t = setup(osm);
    await runSearch(t.deps);
    const calls = t.fetch.calls.length;
    await runSearch(t.deps);
    expect(t.fetch.calls.length).toBe(calls);
    t.clock.set('2026-12-21T10:00:00Z');
    const rep = await runSearch(t.deps);
    expect(rep).toMatchObject({ scans: 1, created: 0, duplicates: 3 });
    expect(t.notified).toHaveLength(2);
  });
  it('ручной повторный поиск сразу ходит в сеть, не дублирует найденное и добавляет только новое и упущенное', async () => {
    const data = { elements: [
      { type: 'node', id: 1, tags: { name: 'Bez Sajta', phone: '+371 22222222' } },
      { type: 'node', id: 4, tags: { name: 'Bez Kontakta' } },
    ] };
    const t = setup(data);
    const first = await runSearch(t.deps, { force: true });
    expect(first).toMatchObject({ scans: 1, created: 2, notified: 1 });
    // сразу же ещё раз: сеть опрашивается заново, но ничего нового нет
    const calls = t.fetch.calls.length;
    const again = await runSearch(t.deps, { force: true });
    expect(t.fetch.calls.length).toBe(calls + 1);
    expect(again).toMatchObject({ scans: 1, created: 0, notified: 0 });
    expect(again.duplicates).toBe(2);
    // в OSM появилась новая компания, а у прежней без контакта появился телефон
    data.elements.push({ type: 'node', id: 5, tags: { name: 'Jauns', phone: '+371 25555555' } });
    (data.elements[1] as { tags: Record<string, string> }).tags.phone = '+371 26666666';
    const third = await runSearch(t.deps, { force: true });
    expect(third).toMatchObject({ created: 1, notified: 2 });
    expect(t.notified.map((n) => n.name)).toEqual(['Bez Sajta', 'Bez Kontakta', 'Jauns']);
    expect(listLeads(t.db)).toHaveLength(3);
    // отклонённый лид повторный поиск не возвращает
    t.db.prepare("UPDATE leads SET status = 'dismissed' WHERE name = 'Jauns'").run();
    await runSearch(t.deps, { force: true });
    expect(listLeads(t.db, { status: 'new' }).map((l) => l.name).sort()).toEqual(['Bez Kontakta', 'Bez Sajta']);
    expect(t.notified).toHaveLength(3);
  });
  it('Google: страница тратит бюджет, дубль OSM склеивается, имя не хранится', async () => {
    const t = setup(osm, { places: [
      { id: 'g1', displayName: { text: 'Bez Sajta' }, businessStatus: 'OPERATIONAL', nationalPhoneNumber: '27777777' },
      { id: 'g2', displayName: { text: 'Jauns Google' }, businessStatus: 'OPERATIONAL', websiteUri: 'https://instagram.com/jauns', nationalPhoneNumber: '26666666' },
    ] });
    const rep = await runSearch(t.deps);
    expect(rep.merged).toBe(1);
    expect(t.budget.unitsThisMonth('places_text_enterprise')).toBe(1);
    const g = t.db.prepare("SELECT * FROM leads WHERE google_place_id = 'g2'").get() as { name: string | null; web_state: string };
    expect(g).toMatchObject({ name: null, web_state: 'social' });
    expect(t.notified.find((n) => n.source === 'google')!.name).toBe('Jauns Google');
  });
  it('лид из OSM, который Google считает закрытым, не показывается и отклоняется', async () => {
    const t = setup(osm, { places: [{ id: 'x', displayName: { text: 'Bez Sajta' }, businessStatus: 'CLOSED_PERMANENTLY' }] });
    const rep = await runSearch(t.deps);
    expect(rep.closed).toBe(1);
    expect(t.notified.map((n) => n.name)).not.toContain('Bez Sajta');
    expect(listLeads(t.db, { status: 'dismissed' }).map((l) => l.name)).toContain('Bez Sajta');
    expect(t.budget.unitsThisMonth('places_text_pro')).toBeGreaterThan(0);
  });
  it('лид из OSM, который Google считает работающим, показывается', async () => {
    const t = setup(osm, { places: [{ id: 'x', displayName: { text: 'Bez Sajta' }, businessStatus: 'OPERATIONAL' }] });
    const rep = await runSearch(t.deps);
    expect(rep.closed ?? 0).toBe(0);
    expect(t.notified.map((n) => n.name)).toContain('Bez Sajta');
  });
  it('исчерпанный бюджет Google останавливает поиск и возвращается как предупреждение', async () => {
    const t = setup(osm, { places: [] });
    t.update({ search: { googleDailyRequests: 0 } });
    const rep = await runSearch(t.deps);
    expect(rep.warnings.join()).toMatch(/Дневной лимит/);
    expect(t.fetch.calls.some((c) => c.url.includes('places.googleapis'))).toBe(false);
  });
  it('ошибка OSM фиксируется и не валит прогон', async () => {
    const t = setup(osm);
    const bad = fakeFetch(() => jsonResponse({}, 400));
    const rep = await runSearch({ ...t.deps, fetch: bad });
    expect(rep.scans).toBe(0);
    expect(rep.warnings[0]).toMatch(/OpenStreetMap/);
  });
});

describe('настройки', () => {
  it('частичное обновление вложенного объекта не сбрасывает соседние поля', () => {
    const { update, settings } = makeDb();
    update({ search: { googleAllowPaid: true, osmDailyQueries: 7 } });
    update({ search: { googleDailyRequests: 2 } });
    expect(settings().search).toMatchObject({ googleAllowPaid: true, osmDailyQueries: 7, googleDailyRequests: 2 });
  });
  it('неверное значение отклоняется и ничего не меняет', () => {
    const { update, settings } = makeDb();
    expect(() => update({ search: { googleDailyRequests: 99999 } })).toThrow();
    expect(settings().search.googleDailyRequests).toBe(30);
  });
});

describe('хранилище ключей', () => {
  it('шифрует в БД, расшифровывает, переживает перезапуск', () => {
    const { db } = makeDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-key-'));
    const kp = path.join(dir, 'secret.key');
    const s1 = new SecretStore(db, kp);
    s1.set('gemini_api_key', 'AIzaSy-test-value');
    const raw = (db.prepare('SELECT enc FROM secrets').get() as { enc: Buffer }).enc;
    expect(raw.toString('utf8')).not.toContain('AIzaSy');
    expect(new SecretStore(db, kp).get('gemini_api_key')).toBe('AIzaSy-test-value');
    expect((fs.statSync(kp).mode & 0o777)).toBe(0o600);
    expect(s1.get('google_places_key')).toBeUndefined();
  });
  it('чужой ключ шифрования не расшифровывает', () => {
    const { db } = makeDb();
    const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'a-')), d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'b-'));
    new SecretStore(db, path.join(d1, 'k')).set('gemini_api_key', 'x');
    expect(() => new SecretStore(db, path.join(d2, 'k')).get('gemini_api_key')).toThrow();
  });
});
