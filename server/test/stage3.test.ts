import { describe, expect, it } from 'vitest';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { deriveWa, latvianMobile, waFromLink, waFromPage, formatPhone } from '../src/contact.js';
import { browseCount, browseFirst, browseNeighbor, browsePosition, ensureContacts, getLead, ingest, isContactable, listLeads } from '../src/leads.js';
import { runSearch } from '../src/search.js';
import { analyzeLead } from '../src/pipeline.js';
import { setupBot, dataOf, screen, OWNER } from './botharness.js';
import type { Reply } from '../src/bot/core.js';
import type { Candidate } from '../src/sources/types.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const cand = (o: Partial<Candidate> & { ref: string; name: string }): Candidate => ({ source: 'osm', city: 'Rīga', category: 'cafe', ...o });

describe('контакты: почта или WhatsApp', () => {
  it('латвийские мобильные номера распознаются, городские нет', () => {
    expect(latvianMobile('+371 26 123 456')).toBe('37126123456');
    expect(latvianMobile('26123456')).toBe('37126123456');
    expect(latvianMobile('00371 26123456')).toBe('37126123456');
    expect(latvianMobile('+371 67 123 456')).toBeNull();
    expect(latvianMobile('67123456')).toBeNull();
    expect(latvianMobile('+44 7911 123456')).toBeNull();
  });
  it('явный WhatsApp надёжнее мобильного номера', () => {
    expect(deriveWa({ phone: '+371 26123456' })).toEqual({ number: '37126123456', basis: 'mobile' });
    expect(deriveWa({ whatsapp: '+371 29 000 000', phone: '+371 26123456' })).toEqual({ number: '37129000000', basis: 'link' });
    expect(deriveWa({ website: 'https://wa.me/37129000000' })).toEqual({ number: '37129000000', basis: 'link' });
    expect(deriveWa({ phone: '67123456' })).toBeNull();
    expect(deriveWa({ phone: '67123456;+371 22222222' })?.basis).toBe('mobile');
  });
  it('ссылки WhatsApp в разных форматах', () => {
    expect(waFromLink('<a href="https://api.whatsapp.com/send?phone=37129000000&text=hi">')).toBe('37129000000');
    expect(waFromLink('https://wa.me/+37129000000?text=x')).toBe('37129000000');
    expect(waFromLink('https://example.com')).toBeNull();
  });
  it('номера со страницы сайта: tel-ссылка, +371, подпись; без шума', () => {
    expect(waFromPage('<a href="tel:+37126123456">Zvaniet</a>')?.number).toBe('37126123456');
    expect(waFromPage('Tālrunis: 26 123 456')?.number).toBe('37126123456');
    expect(waFromPage('<a href="https://wa.me/37129000000">WA</a> tel 26123456')).toEqual({ number: '37129000000', basis: 'link' });
    expect(waFromPage('Cena 20123456 eiro, reģ 40003123456')).toBeNull();
    expect(waFromPage('Tel. 67123456')).toBeNull();
  });
  it('форматирование номера', () => { expect(formatPhone('37126123456')).toBe('+371 26 123 456'); });
});

describe('фильтр по контактам', () => {
  const noContact = cand({ ref: 'node/1', name: 'Bez Kontaktiem' });
  const withEmail = cand({ ref: 'node/2', name: 'Ar Pastu', email: 'info@pasts.lv' });
  const withMobile = cand({ ref: 'node/3', name: 'Ar Mobilo', phone: '+371 26123456' });
  const landline = cand({ ref: 'node/4', name: 'Tikai Pilsetas', phone: '+371 67123456' });

  it('в списке только лиды с почтой или мобильным; городской номер не считается', () => {
    const h = makeDb();
    for (const c of [noContact, withEmail, withMobile, landline]) ingest(h.db, c, NOW);
    expect(listLeads(h.db).map((l) => l.name).sort()).toEqual(['Ar Mobilo', 'Ar Pastu']);
    expect(browseCount(h.db, 'leads', 70)).toBe(2);
  });
  it('поиск уведомляет только о лидах с контактом и считает пропущенные', async () => {
    const h = makeDb();
    const els = [noContact, withEmail, withMobile, landline].map((c, i) => ({ type: 'node', id: i + 1, tags: { name: c.name, ...(c.email ? { email: c.email } : {}), ...(c.phone ? { phone: c.phone } : {}) } }));
    const notified: string[] = [];
    h.update({ selection: { cities: ['Rīga'], categories: ['cafe'] } });
    h.db.prepare("INSERT INTO search_targets (city, category) VALUES ('Rīga','cafe')").run();
    const rep = await runSearch({ db: h.db, fetch: fakeFetch(() => jsonResponse({ elements: els })), settings: h.settings, budget: h.budget, googleKey: () => undefined, now: h.clock.get, notify: async (_l, live) => { notified.push(live.name); }, warn: async () => {} });
    expect(notified.sort()).toEqual(['Ar Mobilo', 'Ar Pastu']);
    expect(rep.created).toBe(4);
    expect(rep.noContact).toBe(2);
  });
  it('если при повторном поиске контакт появился в карте, лид показывается', async () => {
    const h = makeDb();
    h.db.prepare("INSERT INTO search_targets (city, category) VALUES ('Rīga','cafe')").run();
    const notified: string[] = [];
    const run = (tags: Record<string, string>) => runSearch({ db: h.db, fetch: fakeFetch(() => jsonResponse({ elements: [{ type: 'node', id: 1, tags: { name: 'Vēlāk', ...tags } }] })), settings: h.settings, budget: h.budget, googleKey: () => undefined, now: h.clock.get, notify: async (_l, live) => { notified.push(live.name); }, warn: async () => {} });
    await run({});
    expect(notified).toEqual([]);
    h.clock.set('2026-12-25T10:00:00Z');
    await run({ phone: '+371 26123456' });
    expect(notified).toEqual(['Vēlāk']);
    h.clock.set('2027-01-10T10:00:00Z');
    await run({ phone: '+371 26123456' });
    expect(notified).toEqual(['Vēlāk']); // повторно не шлём
  });
  it('Google: номер не хранится, остаётся только признак', () => {
    const h = makeDb();
    const r = ingest(h.db, { source: 'google', ref: 'ChIJ1', city: 'Rīga', category: 'cafe', name: 'Google Kafe', phone: '26123456' }, NOW) as { id: number };
    const l = getLead(h.db, r.id)!;
    expect(l.phone).toBeNull();
    expect(l.whatsapp).toBeNull();
    expect(l.wa_basis).toBe('mobile');
    expect(isContactable(l)).toBe(true);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM leads').all())).not.toContain('26123456');
  });
  it('старые лиды без признака получают его из сохранённого телефона', () => {
    const h = makeDb();
    h.db.prepare(`INSERT INTO leads (osm_ref, city, category, name, phone, web_state, fp_name, created_at, updated_at) VALUES ('node/9','Rīga','cafe','Vecais','+371 26123456','none','x','2026-12-13','2026-12-13')`).run();
    expect(listLeads(h.db)).toHaveLength(0);
    expect(ensureContacts(h.db)).toBe(1);
    expect(listLeads(h.db)).toHaveLength(1);
    expect(ensureContacts(h.db)).toBe(0);
  });
  it('анализ сайта находит почту или WhatsApp, и лид с хорошей оценкой становится показываемым', async () => {
    const h = makeDb();
    const id = (ingest(h.db, cand({ ref: 'node/5', name: 'Ar Sajtu', website: 'https://sajts.lv' }), NOW) as { id: number }).id;
    const html = '<html><title>S</title><font>x</font><a href="https://wa.me/37129000000">WA</a>© 2012</html>';
    await analyzeLead({ db: h.db, pageFetch: async (u) => ({ status: 200, finalUrl: u, html, ms: 100 }), fetch: fakeFetch(() => jsonResponse({ success: true, result: { records: [] } })), settings: h.settings, now: h.clock.get }, getLead(h.db, id)!);
    const l = getLead(h.db, id)!;
    expect(l.wa_basis).toBe('link');
    expect(l.whatsapp).toBe('37129000000');
    expect(listLeads(h.db).map((x) => x.id)).toEqual([id]);
  });
});

describe('листание лидов кнопками', () => {
  function setup(n = 3) {
    const t = setupBot(() => jsonResponse({}, 404));
    t.update({ telegram: { ownerId: OWNER } });
    const ids = Array.from({ length: n }, (_, i) => (ingest(t.db, cand({ ref: `node/${i + 1}`, name: `Lead ${i + 1}`, email: `l${i + 1}@x.lv`, phone: i === 0 ? '+371 26123456' : undefined }), NOW) as { id: number }).id);
    return { ...t, ids };
  }
  const nav = (r: Reply, dir: string, sc = 'n') => dataOf(r).find((d) => d.startsWith(`nv:${sc}:${dir}`))!;

  it('«Новые лиды» показывает одну карточку с двумя кнопками и счётчиком, а не все сразу', async () => {
    const t = setup(5);
    const r = await t.cb('l:n');
    expect(r).toHaveLength(1);
    expect(r[0]!.text).toContain('Lead 5');
    expect(r[0]!.text).toContain('Лид 1 из 5');
    expect(r[0]!.image).toBe('leads');
    expect(r[0]!.buttons![0]!.map((b) => b.text)).toEqual(['◀ Новее', 'Старее ▶']);
  });
  it('кнопки листают, на краях подсказка', async () => {
    const t = setup(3);
    const first = screen(await t.cb('l:n'));
    const r2 = screen(await t.cb(nav(first, 'older')));
    expect(r2.text).toContain('Lead 2');
    expect(r2.text).toContain('Лид 2 из 3');
    const r3 = screen(await t.cb(nav(r2, 'older')));
    expect(r3.text).toContain('Lead 1');
    expect(await t.cb(nav(r3, 'older'))).toEqual([{ toast: 'Это самый старый лид' }]);
    expect(await t.cb(nav(first, 'newer'))).toEqual([{ toast: 'Это самый новый лид' }]);
    expect(screen(await t.cb(nav(r3, 'newer'))).text).toContain('Lead 2');
  });
  it('«Отклонить» сразу показывает следующий лид и убирает отклонённый из списка', async () => {
    const t = setup(3);
    const first = screen(await t.cb('l:n'));
    expect(dataOf(first).some((d) => d.startsWith('sn:'))).toBe(false);
    const r = await t.cb(dataOf(first).find((d) => d.startsWith('dm:'))!);
    expect(r[0]).toEqual({ toast: 'Отклонено' });
    expect(r[1]!.text).toContain('Lead 2');
    expect(r[1]!.text).toContain('Лид 1 из 2');
    expect(browseCount(t.db, 'leads', 70)).toBe(2);
  });
  it('когда лидов не осталось, сообщение вместо пустой карточки', async () => {
    const t = setup(1);
    const first = screen(await t.cb('l:n'));
    const r = await t.cb(dataOf(first).find((d) => d.startsWith('dm:'))!);
    expect(screen(r).text).toMatch(/Лидов с почтой или WhatsApp пока нет/);
    expect(screen(await t.cb('l:n')).text).toMatch(/нет/);
  });
  it('единый список «Лиды»: новые и с черновиком остаются, отправленные и отклонённые уходят; старые кнопки «Все лиды» ведут туда же', async () => {
    const t = setup(4);
    t.db.prepare("UPDATE leads SET status = 'sent' WHERE id = ?").run(t.ids[3]);
    t.db.prepare("UPDATE leads SET status = 'dismissed' WHERE id = ?").run(t.ids[2]);
    t.db.prepare("UPDATE leads SET status = 'draft' WHERE id = ?").run(t.ids[1]);
    const list = screen(await t.cb('l:n'));
    expect(list.text).toContain('Лид 1 из 2');
    expect(list.text).toContain('Lead 2');
    expect(list.text).toContain('Статус: черновик создан');
    expect(nav(list, 'older')).toMatch(/^nv:n:older:/);
    expect(screen(await t.cb('l:a')).text).toContain('Лид 1 из 2');
  });
  it('карточка с WhatsApp получает кнопку-ссылку', async () => {
    const t = setup(3);
    const r = screen(await t.cb(nav(screen(await t.cb('l:n')), 'older'))); // Lead 2
    const r2 = screen(await t.cb(nav(r, 'older'))); // Lead 1: есть мобильный
    const wa = (r2.buttons ?? []).flat().find((b) => b.url);
    expect(wa?.url).toBe('https://wa.me/37126123456');
    expect(r2.text).toMatch(/WhatsApp: \+371 26 123 456, мобильный номер/);
  });
  it('соседи и позиции согласованы', () => {
    const t = setup(4);
    const [a, b, c, d] = t.ids as [number, number, number, number];
    expect(browseFirst(t.db, 'leads', 70)!.id).toBe(d);
    expect(browseNeighbor(t.db, 'leads', 70, d, 'older')!.id).toBe(c);
    expect(browseNeighbor(t.db, 'leads', 70, a, 'older')).toBeNull();
    expect(browsePosition(t.db, 'leads', 70, b)).toBe(3);
  });
  it('чужой чат кнопками листать не может', async () => {
    const t = setup(2);
    expect(await t.cb('nv:a:older:2', 999)).toEqual([]);
  });
  it('уведомление о новом лиде открывает карточку в меню', async () => {
    const t = setup(2);
    const r = screen(await t.cb(`ld:${t.ids[0]}:n`));
    expect(r.text).toContain('Lead 1');
    expect(dataOf(r)).toContain('h');
  });
});
