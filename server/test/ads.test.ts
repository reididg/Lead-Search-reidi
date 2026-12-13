import { describe, expect, it } from 'vitest';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { setupBot, paired, dataOf, screen } from './botharness.js';
import { adCount, adFirst, adNeighbor, fetchIub, insertAd, isWebJob, isWebTitle, parseCvmarketRss, parseIubDay, parseManual, prune, refreshAds, unnotifiedAds, markAdsNotified, getAd, type AdCandidate } from '../src/ads.js';
import { createBackup, restoreFrom } from '../src/backup.js';
import { openDb } from '../src/db.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const notice = (o: Record<string, unknown>) => ({
  name: 'Mājaslapas izstrāde', cpvType: '72413000-8', additionalCpvType: [], noticeType: 'pil-contract', identifier: 'id-1', procurementProcedureIdentifier: 'PROC-1',
  organizationData: { name: 'Jelgavas novada dome', internetAddress: 'https://jelgava.lv', websiteURIClient: 'https://eis.gov.lv/p/1' },
  contactPoint: { electronicMail: 'iepirkumi@jelgava.lv', telephone: '+371 63000000' },
  tenderingProcess: { documentsURL: 'https://www.eis.gov.lv/EKEIS/Procurement/1', deadlineReceiptTendersEndDate: '2026-12-30T12:00:00+02:00' }, lots: [], ...o,
});
const RSS = `<?xml version="1.0"?><rss><channel>
<item><link>https://www.cvmarket.lv/web-designer-riga-sia-x-1664911</link><pubDate>Sun, 13 Dec 2026 04:32:20 +0200</pubDate><title>Web Designer &amp; UI</title></item>
<item><link>https://www.cvmarket.lv/zales-darbinieks-riga-1664903</link><pubDate>Sun, 13 Dec 2026 06:07:41 +0200</pubDate><title>Zāles darbinieks</title></item>
<item><link>https://evil.example/web-designer-1</link><pubDate>Sun, 13 Dec 2026 06:07:41 +0200</pubDate><title>Web Designer</title></item>
</channel></rss>`;
const cand = (o: Partial<AdCandidate> = {}): AdCandidate => ({ source: 'iub', extId: 'A', title: 'Mājaslapa', url: 'https://x.lv/1', publishedAt: '2026-12-12', ...o });

describe('фильтры объявлений', () => {
  it('сайты и веб-услуги проходят, веб-камеры и прочее нет', () => {
    expect(isWebTitle('Tīmekļvietnes izstrāde un uzturēšana')).toBe(true);
    expect(isWebTitle('Iestādes MĀJASLAPAS atjaunošana')).toBe(true);
    expect(isWebTitle('Virtuālās realitātes briļļu un web kameras piegāde')).toBe(false);
    expect(isWebTitle('Ceļu remonts')).toBe(false);
    expect(isWebJob('Senior Web Designer')).toBe(true);
    expect(isWebJob('Frontend Developer')).toBe(true);
    expect(isWebJob('Zāles darbinieks')).toBe(false);
  });
});

describe('закупки IUB', () => {
  it('берёт открытые закупки по CPV и по названию, срок и контакты читаются', () => {
    const r = parseIubDay([notice({}), notice({ procurementProcedureIdentifier: 'P2', name: 'Vietnes izstrāde', cpvType: '79000000-4' })], '2026-12-12');
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ source: 'iub', extId: 'PROC-1', title: 'Mājaslapas izstrāde', org: 'Jelgavas novada dome', deadline: '2026-12-30', email: 'iepirkumi@jelgava.lv', phone: '+371 63000000', url: 'https://www.eis.gov.lv/EKEIS/Procurement/1' });
  });
  it('итоги, договоры и изменения, а также чужие темы отбрасываются', () => {
    const r = parseIubDay([notice({ noticeType: 'pil-concluded-contract' }), notice({ noticeType: 'pil-award' }), notice({ name: 'Ceļu remonts', cpvType: '45000000-7' }), notice({ name: 'Web kameras', cpvType: '30200000-1' }), 'мусор', null], '2026-12-12');
    expect(r).toEqual([]);
    expect(parseIubDay({ not: 'array' }, '2026-12-12')).toEqual([]);
  });
  it('срок в формате дд/мм/гггг тоже понимается', () => {
    const r = parseIubDay([notice({ tenderingProcess: { deadlineTimeComment: '18/12/2026' } })], '2026-12-12');
    expect(r[0]!.deadline).toBe('2026-12-18');
  });
  it('скачивает файлы за последние дни; отсутствующий файл не ошибка', async () => {
    const f = fakeFetch((url) => (url.endsWith('/13-12-2026.json') ? jsonResponse([notice({})]) : jsonResponse({}, 404)));
    const r = await fetchIub(f, NOW);
    expect(r).toHaveLength(1);
    expect(f.calls.map((c) => c.url)).toEqual([
      'https://open.iub.gov.lv/data/notice/2026/12/13-12-2026.json', 'https://open.iub.gov.lv/data/notice/2026/12/12-12-2026.json', 'https://open.iub.gov.lv/data/notice/2026/12/11-12-2026.json',
    ]);
  });
});

describe('CVMarket', () => {
  it('из ленты берутся только веб-вакансии со ссылкой на сам сайт', () => {
    const r = parseCvmarketRss(RSS, NOW);
    expect(r).toEqual([{ source: 'cvmarket', extId: '1664911', title: 'Web Designer & UI', url: 'https://www.cvmarket.lv/web-designer-riga-sia-x-1664911', publishedAt: '2026-12-13' }]);
  });
});

describe('база объявлений', () => {
  it('дубликаты не создаются, старые и просроченные отбрасываются', () => {
    const h = makeDb();
    expect(insertAd(h.db, cand(), NOW, 14)).toBe('created');
    expect(insertAd(h.db, cand(), NOW, 14)).toBe('duplicate');
    expect(insertAd(h.db, cand({ extId: 'B', publishedAt: '2026-11-01' }), NOW, 14)).toBe('old');
    expect(insertAd(h.db, cand({ extId: 'C', deadline: '2026-12-01' }), NOW, 14)).toBe('old');
    expect(adCount(h.db, 'n', NOW)).toBe(1);
  });
  it('просроченные по сроку подачи не показываются; листание и порядок', () => {
    const h = makeDb();
    for (const [i, d] of [[1, '2026-12-20'], [2, '2026-12-12'], [3, undefined]] as const) insertAd(h.db, cand({ extId: String(i), title: `T${i}`, deadline: d }), new Date('2026-12-10T00:00:00Z'), 14);
    expect(adCount(h.db, 'n', NOW)).toBe(2);
    const first = adFirst(h.db, 'n', NOW)!;
    expect(first.title).toBe('T3');
    expect(adNeighbor(h.db, 'n', NOW, first.id, 'older')!.title).toBe('T1');
    expect(adNeighbor(h.db, 'n', NOW, first.id, 'newer')).toBeUndefined();
  });
  it('уведомления: не отправленные ранее, ручные не считаются', () => {
    const h = makeDb();
    insertAd(h.db, cand(), NOW, 14);
    insertAd(h.db, cand({ source: 'manual', extId: 'm' }), NOW, 14);
    const list = unnotifiedAds(h.db, NOW);
    expect(list).toHaveLength(1);
    markAdsNotified(h.db, list.map((a) => a.id), NOW);
    expect(unnotifiedAds(h.db, NOW)).toHaveLength(0);
  });
  it('очистка стирает старые обычные объявления, сохранённые и ручные остаются', () => {
    const h = makeDb();
    insertAd(h.db, cand({ extId: '1' }), new Date('2026-10-01T00:00:00Z'), 400);
    insertAd(h.db, cand({ extId: '2' }), new Date('2026-10-01T00:00:00Z'), 400);
    insertAd(h.db, cand({ source: 'manual', extId: 'm' }), new Date('2026-10-01T00:00:00Z'), 14);
    h.db.prepare("UPDATE ads SET status = 'saved' WHERE ext_id = '2'").run();
    expect(prune(h.db, NOW, 14)).toBe(1);
    expect((h.db.prepare('SELECT COUNT(*) n FROM ads').get() as { n: number }).n).toBe(2);
  });
  it('обновление: сбой одного источника не мешает другому', async () => {
    const h = makeDb();
    const f = fakeFetch((url) => (url.includes('iub.gov.lv') ? jsonResponse({}, 500) : { ok: true, status: 200, text: async () => RSS, json: async () => ({}) } as never));
    const rep = await refreshAds(h.db, f, NOW, 14);
    expect(rep.created).toBe(1);
    expect(rep.errors).toEqual([]);
    const f2 = fakeFetch((url) => (url.includes('cvmarket') ? jsonResponse({}, 503) : jsonResponse([notice({})])));
    const rep2 = await refreshAds(h.db, f2, NOW, 14);
    expect(rep2.created).toBe(1);
    expect(rep2.errors[0]).toMatch(/CVMarket.*503/);
  });
  it('ссылка вручную: только http(s), пометка становится названием', () => {
    expect(parseManual('https://www.ss.lv/msg/1.html нужен сайт для кафе')).toEqual({ url: 'https://www.ss.lv/msg/1.html', title: 'нужен сайт для кафе' });
    expect(parseManual('javascript:alert(1)')).toBeNull();
    expect(parseManual('просто текст')).toBeNull();
    expect(parseManual('https://ss.lv/a')!.title).toBe('ss.lv/a');
  });
  it('резервная копия переносит объявления', async () => {
    const h = makeDb();
    insertAd(h.db, cand(), NOW, 14);
    const fresh = openDb(':memory:');
    restoreFrom(fresh, await createBackup(h.db));
    expect(adCount(fresh, 'n', NOW)).toBe(1);
  });
});

describe('объявления в меню', () => {
  const seed = (t: ReturnType<typeof setupBot>) => {
    const d = new Date().toISOString().slice(0, 10);
    insertAd(t.db, cand({ extId: '1', title: 'Первое', publishedAt: d }), new Date(), 14);
    insertAd(t.db, cand({ extId: '2', title: 'Второе <b>', org: 'Dome', deadline: '2099-01-01', email: 'a@b.lv', publishedAt: d }), new Date(), 14);
  };
  it('кнопка на главной показывает счётчик, раздел листается одной карточкой', async () => {
    const t = await paired(setupBot());
    seed(t);
    const home = screen(await t.say('x'));
    expect(dataOf(home)).toContain('d:n');
    expect(JSON.stringify(home.buttons)).toContain('Объявления (2)');
    const c1 = screen(await t.cb('d:n'));
    expect(c1.image).toBe('ads');
    expect(c1.text).toContain('Второе &lt;b&gt;');
    expect(c1.text).toContain('Срок подачи: <b>01.01.2099</b>');
    expect(c1.text).toContain('Объявление 1 из 2');
    expect((c1.buttons ?? []).flat().some((b) => b.url === 'https://x.lv/1')).toBe(true);
    const older = dataOf(c1).find((d) => d.startsWith('dn:n:older'))!;
    expect(screen(await t.cb(older)).text).toContain('Первое');
    expect((await t.cb(`dn:n:newer:${getAd(t.db, 2)!.id}`))[0]).toEqual({ toast: 'Это самое новое объявление' });
  });
  it('скрыть показывает следующее; сохранить переключается; пустой список', async () => {
    const t = await paired(setupBot());
    seed(t);
    const r = await t.cb('dh:2:n');
    expect(r[0]).toEqual({ toast: 'Скрыто' });
    expect(screen(r).text).toContain('Первое');
    const s = screen(await t.cb('ds:1:n'));
    expect(s.text).toContain('Сохранено');
    expect(getAd(t.db, 1)!.status).toBe('saved');
    expect(screen(await t.cb('d:n')).text).toMatch(/Новых объявлений нет/);
    expect(screen(await t.cb('d:a')).text).toContain('Первое');
    await t.cb('ds:1:a');
    expect(getAd(t.db, 1)!.status).toBe('new');
  });
  it('добавление ссылки: проверяется и сохраняется', async () => {
    const t = await paired(setupBot());
    await t.cb('da');
    expect(screen(await t.say('нет ссылки')).text).toMatch(/Не вижу ссылки/);
    expect(t.ctx.pending.has(111)).toBe(true);
    const r = screen(await t.say('https://www.ss.lv/msg/x.html нужен сайт кафе'));
    expect(r.text).toContain('нужен сайт кафе');
    expect(r.text).toContain('Ссылка добавлена');
    const ad = getAd(t.db, 1)!;
    expect(ad).toMatchObject({ source: 'manual', status: 'saved' });
    await t.cb('da'); await t.say('https://www.ss.lv/msg/x.html');
    expect((t.db.prepare('SELECT COUNT(*) n FROM ads').get() as { n: number }).n).toBe(1);
  });
  it('чужой чат объявления не открывает; настройка включает и выключает', async () => {
    const t = await paired(setupBot());
    expect(await t.cb('d:n', 222)).toEqual([]);
    await t.cb('se:ads');
    expect(t.settings().notify.adsEnabled).toBe(false);
  });
});
