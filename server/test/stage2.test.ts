import { describe, expect, it } from 'vitest';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { analyzeHtml, analyzeSite, extractEmails, extractRegcodes, getAnalysis, isPublicUrl, pickEmail } from '../src/analyze.js';
import { checkLegal, mayEmail } from '../src/legal.js';
import { composeFinal, hasBadDash, stripDashes, generateLetter, latestLetter } from '../src/letters.js';
import { buildMime, saveDraft, type ImapLike } from '../src/mail.js';
import { ingest, getLead, listLeads } from '../src/leads.js';
import { analyzeBatch, analyzeLead } from '../src/pipeline.js';
import { setupBot, paired, text, screen, OWNER, GEM } from './botharness.js';
import { createBackup, restoreFrom } from '../src/backup.js';
import { openDb } from '../src/db.js';
import type { Candidate } from '../src/sources/types.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const OLD_SITE = `<html><head><title>Kafejnīca</title></head><body><font>Sveiki</font><table></table>
 <p>Tālrunis 67123456, e-pasts info@kafe.lv, SIA "Kafe" Reģ. Nr. 40003123456</p><footer>© 2014 Kafe</footer></body></html>`;
const GOOD_SITE = `<html><head><title>Kafe</title><meta name="viewport" content="width=device-width"><meta name="description" content="Labākā kafejnīca pilsētā ar vietējiem produktiem"></head><body>${'<p>teksts teksts teksts </p>'.repeat(30)}<footer>© 2026</footer></body></html>`;

const cand = (o: Partial<Candidate> & { ref: string; name: string }): Candidate => ({ source: 'osm', city: 'Rīga', category: 'cafe', ...o });

describe('анализ сайта', () => {
  it('старый сайт получает высокую оценку и конкретные факты', () => {
    const a = analyzeHtml(OLD_SITE, 'http://kafe.lv/', 800, 200, NOW);
    expect(a.facts.viewport).toBe(false);
    expect(a.facts.https).toBe(false);
    expect(a.facts.copyrightYear).toBe(2014);
    expect(a.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['no_viewport', 'no_https', 'old_copyright', 'old_tech']));
    expect(a.score).toBeGreaterThanOrEqual(70);
    expect(a.emails).toEqual(['info@kafe.lv']);
    expect(a.regcodes).toEqual(['40003123456']);
    expect(a.legalForm).toBe('SIA');
  });
  it('нормальный современный сайт получает низкую оценку', () => {
    const a = analyzeHtml(GOOD_SITE, 'https://kafe.lv/', 500, 200, NOW);
    expect(a.score).toBeLessThan(20);
  });
  it('не открывающийся сайт: оценка высокая, причина записана', async () => {
    const a = await analyzeSite('https://kafe.lv', async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }, NOW);
    expect(a.fetchStatus).toBe('unreachable');
    expect(a.issues[0]!.ru).toMatch(/домен не найден/);
  });
  it('внутренние адреса не открываем', async () => {
    for (const u of ['http://localhost/x', 'http://127.0.0.1', 'http://192.168.1.5', 'http://10.0.0.1/', 'http://[::1]/', 'http://metadata.internal/']) expect(isPublicUrl(u)).toBe(false);
    expect(isPublicUrl('https://kafe.lv')).toBe(true);
    let called = false;
    const a = await analyzeSite('http://169.254.169.254/', async () => { called = true; throw new Error('x'); });
    expect(called).toBe(false);
    expect(a.fetchStatus).toBe('unreachable');
  });
  it('почта: служебные и картинки отбрасываются, предпочитается адрес на домене сайта', () => {
    const e = extractEmails('<a href="mailto:Info@Kafe.lv">x</a> logo@2x.png noreply@kafe.lv anna.ozola@gmail.com name@example.com');
    expect(e).toContain('info@kafe.lv');
    expect(e).not.toContain('logo@2x.png');
    expect(pickEmail(['anna.ozola@gmail.com', 'info@kafe.lv'], 'www.kafe.lv')).toBe('info@kafe.lv');
    expect(pickEmail(['anna.ozola@gmail.com'], 'kafe.lv')).toBeNull();
  });
  it('регистрационные номера: 11 цифр, телефоны не мешают', () => {
    expect(extractRegcodes('tel 67123456 reg 40003123456 un 20001234567')).toEqual(['40003123456']);
  });
  it('страница контактов подтягивается, если на главной нет почты', async () => {
    const pages: Record<string, string> = {
      'https://kafe.lv/': '<title>K</title><a href="/kontakti">Kontakti</a>',
      'https://kafe.lv/kontakti': 'Rakstiet: birojs@kafe.lv SIA "Kafe" 40003123456',
    };
    const a = await analyzeSite('https://kafe.lv/', async (u) => ({ status: 200, finalUrl: u, html: pages[u] ?? '', ms: 100 }), NOW);
    expect(a.emails).toEqual(['birojs@kafe.lv']);
    expect(a.regcodes).toEqual(['40003123456']);
  });
});

describe('юрлицо по реестру', () => {
  const rec = (o: Record<string, unknown>) => ({ name: 'SIA "KAFE"', name_in_quotes: 'KAFE', without_quotes: null, type: 'SIA', regcode: 40003123456, terminated: null, ...o });
  const reg = (records: unknown[]) => fakeFetch(() => jsonResponse({ success: true, result: { records } }));
  it('номер с сайта: SIA находится', async () => {
    const f = reg([rec({})]);
    const r = await checkLegal(f, { name: 'Kafe', city: 'Rīga' }, ['40003123456']);
    expect(r.state).toBe('entity');
    expect(f.calls[0]!.url).toContain('resource_id=25e80bf3');
  });
  it('индивидуальный коммерсант (IK) не юрлицо', async () => {
    const r = await checkLegal(reg([rec({ type: 'IK', name: 'IK "ANNA"' })]), { name: 'Anna', city: 'Rīga' }, ['40003123456']);
    expect(r.state).toBe('not_entity');
    expect(mayEmail(r.state)).toBe(false);
  });
  it('по точному названию; неточное совпадение не считается', async () => {
    expect((await checkLegal(reg([rec({})]), { name: 'Kafe', city: 'Rīga' }, [])).state).toBe('entity');
    expect((await checkLegal(reg([rec({ name_in_quotes: 'KAFE PLUS', name: 'SIA "KAFE PLUS"' })]), { name: 'Kafe', city: 'Rīga' }, [])).state).toBe('unknown');
  });
  it('реестр недоступен: не подтверждено, но без падения', async () => {
    const r = await checkLegal(fakeFetch(() => jsonResponse({}, 500)), { name: 'Kafe', city: 'Rīga' }, []);
    expect(r.state).toBe('unknown');
  });
});

describe('письма', () => {
  it('тире убираются, дефис внутри слов остаётся', () => {
    expect(stripDashes('Sveiki — es piedāvāju – sistēmu - tagad. E-pasts ir ok.')).toBe('Sveiki, es piedāvāju, sistēmu, tagad. E-pasts ir ok.');
    expect(hasBadDash(stripDashes('a — b – c − d - e'))).toBe(false);
    expect(hasBadDash('e-pasts')).toBe(false);
  });
  it('финальный текст: подпись, портфолио, строка отказа на нужном языке', () => {
    const s = { senderName: 'Aleksejs Berkmans', portfolioUrl: 'https://example.com/work' };
    const lv = composeFinal('Labdien!\nTeksts — ar domuzīmi.', 'lv', s);
    expect(lv).toContain('Ar cieņu,\nAleksejs Berkmans\nDarbu piemēri: https://example.com/work');
    expect(lv).toContain('Atteikties');
    expect(hasBadDash(lv.replace(/https?:\/\/\S+/g, ''))).toBe(false);
    expect(composeFinal('Hello', 'ru', s)).toContain('Отказаться');
    expect(composeFinal('Hello', 'en', { ...s, portfolioUrl: '' })).not.toContain('Portfolio');
  });
  function setupLead(web: Candidate['website'] = undefined) {
    const h = makeDb();
    h.update({ portfolioUrl: 'https://example.com/work' });
    const r = ingest(h.db, cand({ ref: 'node/1', name: 'Kafe', website: web, email: 'info@kafe.lv' }), NOW);
    return { ...h, id: (r as { id: number }).id };
  }
  const gemini = (json: unknown, status = 200) => fakeFetch(() => jsonResponse({ candidates: [{ content: { parts: [{ text: JSON.stringify(json) }] } }] }, status));
  it('Gemini получает факты, но не почту; ключ идёт в заголовке', async () => {
    const t = setupLead();
    const f = gemini({ subject: 'Mājaslapa — jums', body: 'Labdien! Es pamanīju, ka jums nav mājaslapas. Vai vēlaties redzēt piemērus? Varu izveidot vienkāršu modernu lapu, lai klienti jūs atrastu ātrāk un redzētu cenas un darba laiku.' });
    const l = await generateLetter({ db: t.db, fetch: f, apiKey: 'AIzaKEY', settings: t.settings, now: t.clock.get }, getLead(t.db, t.id)!, undefined, 'lv');
    const call = f.calls[0]!;
    expect(call.url).not.toContain('AIzaKEY');
    expect(call.headers?.['x-goog-api-key']).toBe('AIzaKEY');
    expect(call.body).not.toContain('info@kafe.lv');
    expect(call.body).toContain('could not find a website');
    expect(l.subject).toBe('Mājaslapa, jums');
    expect(l.body).toContain('Aleksejs Berkmans');
    expect(latestLetter(t.db, t.id)!.id).toBe(l.id);
  });
  it('модель 404: подбирается доступная flash-модель', async () => {
    const t = setupLead();
    let saved = '';
    const f = fakeFetch((url) => {
      if (url.includes('/models?pageSize')) return jsonResponse({ models: [{ name: 'models/gemini-9.0-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }] });
      if (url.includes('gemini-2.5-flash:')) return jsonResponse({}, 404);
      return jsonResponse({ candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Tēma', body: 'Labdien! '.repeat(8) }) }] } }] });
    });
    await generateLetter({ db: t.db, fetch: f, apiKey: 'K', settings: t.settings, saveModel: (m) => { saved = m; } }, getLead(t.db, t.id)!, undefined, 'en');
    expect(saved).toBe('gemini-9.0-flash');
  });
  it('503: повторяет, потом пробует запасную модель', async () => {
    const t = setupLead();
    const ok = jsonResponse({ candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Tēma', body: 'Labdien! '.repeat(8) }) }] } }] });
    const f = fakeFetch((url) => (url.includes('gemini-2.5-flash:') ? jsonResponse({}, 503) : ok));
    const sleeps: number[] = [];
    await generateLetter({ db: t.db, fetch: f, apiKey: 'K', settings: t.settings, sleep: async (ms) => { sleeps.push(ms); } }, getLead(t.db, t.id)!, undefined, 'en');
    expect(f.calls.filter((c) => c.url.includes('gemini-2.5-flash:')).length).toBe(2);
    expect(f.calls.at(-1)!.url).toContain('gemini-2.5-flash-lite:');
    expect(sleeps).toEqual([1500]);
  });
  it('основная модель перегружена: берёт следующие модели из списка аккаунта', async () => {
    const t = setupLead();
    const ok = jsonResponse({ candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Tēma', body: 'Labdien! '.repeat(8) }) }] } }] });
    const list = jsonResponse({ models: ['gemini-3.8-flash', 'gemini-3.0-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) });
    const f = fakeFetch((url) => (url.includes('/models?pageSize') ? list : url.includes('gemini-2.5-flash:') ? ok : jsonResponse({}, 503)));
    const settings = () => ({ ...t.settings(), geminiModel: 'gemini-3.8-flash' });
    await generateLetter({ db: t.db, fetch: f, apiKey: 'K', settings, sleep: async () => {} }, getLead(t.db, t.id)!, undefined, 'en');
    expect(f.calls.at(-1)!.url).toContain('gemini-2.5-flash:');
  });
  it('503 на всех моделях: понятное сообщение', async () => {
    const t = setupLead();
    const f = fakeFetch(() => jsonResponse({}, 503));
    await expect(generateLetter({ db: t.db, fetch: f, apiKey: 'K', settings: t.settings, sleep: async () => {} }, getLead(t.db, t.id)!, undefined, 'en')).rejects.toThrow(/перегружен/);
    expect(latestLetter(t.db, t.id)).toBeUndefined();
  });
  it('пустой или битый ответ Gemini даёт понятную ошибку и не сохраняется', async () => {
    const t = setupLead();
    await expect(generateLetter({ db: t.db, fetch: gemini({ subject: 'x', body: '' }), apiKey: 'K', settings: t.settings }, getLead(t.db, t.id)!, undefined, 'lv')).rejects.toThrow(/пустое/);
    expect(latestLetter(t.db, t.id)).toBeUndefined();
    await expect(generateLetter({ db: t.db, fetch: fakeFetch(() => jsonResponse({}, 429)), apiKey: 'K', settings: t.settings }, getLead(t.db, t.id)!, undefined, 'lv')).rejects.toThrow(/лимит/);
  });
});

describe('Gmail-черновик', () => {
  const fakeImap = () => {
    const log: { append?: { path: string; content: string; flags?: string[] }; user?: string; pass?: string; logout: number } = { logout: 0 };
    const factory = (user: string, pass: string): ImapLike => {
      log.user = user; log.pass = pass;
      return {
        connect: async () => {}, list: async () => [{ path: 'Papildus' }, { path: '[Gmail]/Melnraksti', specialUse: '\\Drafts' }],
        append: async (p, c, f) => { log.append = { path: p, content: c.toString('utf8'), flags: f }; },
        logout: async () => { log.logout++; },
      };
    };
    return { log, factory };
  };
  it('MIME: заголовки очищены, тема и текст в UTF-8', () => {
    const raw = buildMime({ from: 'a@gmail.com', to: 'b@kafe.lv\r\nBcc: evil@x.com', subject: 'Mājaslapa\r\nBcc: evil@x.com', body: 'Labdien!\nĀ', date: NOW }).toString('utf8');
    const head = raw.split('\r\n\r\n')[0]!;
    expect(head.split('\r\n').some((l) => l.startsWith('Bcc:'))).toBe(false);
    expect(head).toMatch(/Subject: =\?UTF-8\?B\?/);
    expect(head).toContain('Content-Type: text/plain; charset=UTF-8');
  });
  it('кладёт в папку «Черновики» (определяется по специальному признаку), с флагом Draft', async () => {
    const i = fakeImap();
    await saveDraft('a@gmail.com', 'pw', { from: 'A <a@gmail.com>', to: 'b@kafe.lv', subject: 'S', body: 'B' }, i.factory);
    expect(i.log.append?.path).toBe('[Gmail]/Melnraksti');
    expect(i.log.append?.flags).toContain('\\Draft');
    expect(i.log.logout).toBe(1);
  });
  it('ошибка входа даёт понятное сообщение и соединение закрывается', async () => {
    let out = 0;
    const factory = (): ImapLike => ({ connect: async () => { throw Object.assign(new Error('x'), { authenticationFailed: true }); }, list: async () => [], append: async () => {}, logout: async () => { out++; } });
    await expect(saveDraft('a@gmail.com', 'bad', { from: 'a', to: 'b@c.lv', subject: 's', body: 'b' }, factory)).rejects.toThrow(/пароль приложения/);
    expect(out).toBe(1);
  });
});

describe('конвейер и бот', () => {
  const REG = { success: true, result: { records: [{ name: 'SIA "KAFE"', name_in_quotes: 'KAFE', type: 'SIA', regcode: 40003123456, terminated: null }] } };
  const GEMINI = { candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Mājaslapa', body: 'Labdien! Pamanīju, ka jums nav mājaslapas. Vai vēlaties redzēt piemērus? Varu izveidot vienkāršu un modernu lapu, kas palīdzēs klientiem jūs atrast.' }) }] } }] };
  function setup(web?: string, registry: unknown = REG) {
    const i = { appended: [] as { path: string; content: string }[] };
    const t = setupBot((url) => {
      if (url.includes('datastore_search')) return jsonResponse(registry);
      if (url.includes('generativelanguage')) return jsonResponse(GEMINI);
      return jsonResponse({}, 404);
    }, {
      pageFetch: async (u) => ({ status: 200, finalUrl: u, html: OLD_SITE, ms: 300 }),
      imap: () => ({ connect: async () => {}, list: async () => [{ path: '[Gmail]/Drafts', specialUse: '\\Drafts' }], append: async (p, c) => { i.appended.push({ path: p, content: c.toString('utf8') }); }, logout: async () => {} }),
    });
    const r = ingest(t.db, cand({ ref: 'node/1', name: 'Kafe', website: web, email: web ? undefined : 'info@kafe.lv' }), NOW);
    return { ...t, i, id: (r as { id: number }).id };
  }
  const keys = (t: ReturnType<typeof setup>) => { t.secrets.set('gemini_api_key', GEM); t.secrets.set('gmail_address', 'me@gmail.com'); t.secrets.set('gmail_app_password', 'abcdabcdabcdabcd'); };
  const pair = async (t: ReturnType<typeof setup>) => { await paired(t); t.update({ portfolioUrl: 'https://example.com/work' }); };

  it('сайт: анализ, почта и юрлицо берутся с сайта и из реестра', async () => {
    const t = setup('https://kafe.lv');
    const out = await analyzeLead({ db: t.db, pageFetch: t.ctx.pageFetch, fetch: t.ctx.fetch, settings: t.settings, now: t.clock.get }, getLead(t.db, t.id)!);
    expect(out!.lead.email).toBe('info@kafe.lv');
    expect(out!.lead.legal_state).toBe('entity');
    expect(getAnalysis(t.db, t.id)!.score).toBeGreaterThanOrEqual(70);
  });
  it('лид с хорошим сайтом не показывается; со слабым показывается после анализа', async () => {
    const t = setup('https://kafe.lv');
    expect(listLeads(t.db, { status: 'new' })).toHaveLength(0);
    await analyzeBatch({ db: t.db, pageFetch: t.ctx.pageFetch, fetch: t.ctx.fetch, settings: t.settings }, 5, async () => {});
    expect(listLeads(t.db, { status: 'new' }).map((l) => l.id)).toEqual([t.id]);
    const good = setup('https://kafe.lv');
    good.ctx.pageFetch = async (u) => ({ status: 200, finalUrl: u, html: GOOD_SITE, ms: 200 });
    await analyzeBatch({ db: good.db, pageFetch: good.ctx.pageFetch, fetch: good.ctx.fetch, settings: good.settings }, 5, async () => {});
    expect(listLeads(good.db, { status: 'new' })).toHaveLength(0);
  });
  it('сбой одного сайта не останавливает остальных и не повторяется бесконечно', async () => {
    const t = setup('https://kafe.lv');
    ingest(t.db, cand({ ref: 'node/2', name: 'Cits', website: 'https://cits.lv' }), NOW);
    await analyzeBatch({ db: t.db, pageFetch: async (u) => { if (u.includes('kafe')) throw new Error('boom'); return { status: 200, finalUrl: u, html: OLD_SITE, ms: 1 }; }, fetch: t.ctx.fetch, settings: t.settings }, 5, async () => {});
    expect(getAnalysis(t.db, t.id)).toBeDefined();
    expect(getAnalysis(t.db, t.id + 1)).toBeDefined();
  });
  it('письмо без ключа Gemini: понятная подсказка', async () => {
    const t = setup(); await pair(t);
    expect(screen(await t.cb(`lt:${t.id}`)).text).toMatch(/ключ Gemini/);
  });
  it('поток: письмо, юрлицо по реестру, черновик, статусы', async () => {
    const t = setup(); await pair(t); keys(t);
    const r = screen(await t.cb(`lt:${t.id}`));
    expect(r.image).toBe('letter');
    expect(r.text).toContain('Ar cieņu');
    expect(r.text).toContain('юрлицо (по реестру)');
    expect(getLead(t.db, t.id)!.legal_state).toBe('entity');
    const d = await t.cb(`dr:${t.id}`);
    expect(text(d)).toMatch(/Черновик создан|лежит в Gmail/);
    expect(t.i.appended).toHaveLength(1);
    expect(t.i.appended[0]!.path).toBe('[Gmail]/Drafts');
    expect(getLead(t.db, t.id)!.status).toBe('draft');
    expect(text(await t.cb(`dr:${t.id}`))).toMatch(/уже создан/);
    expect(t.i.appended).toHaveLength(1);
    await t.cb(`st:${t.id}:declined`);
    expect(getLead(t.db, t.id)!.status).toBe('declined');
    expect(text(await t.cb(`lt:${t.id}`))).toMatch(/отказалась/);
  });
  it('повторное открытие письма не генерирует его заново', async () => {
    const t = setup(); await pair(t); keys(t);
    await t.cb(`lt:${t.id}`);
    const calls = t.fetch.calls.filter((c) => c.url.includes('generativelanguage')).length;
    await t.cb(`lt:${t.id}`);
    expect(t.fetch.calls.filter((c) => c.url.includes('generativelanguage')).length).toBe(calls);
    await t.cb(`lt:${t.id}:ru`);
    expect(t.fetch.calls.filter((c) => c.url.includes('generativelanguage')).length).toBe(calls + 1);
  });
  it('юрлицо не подтверждено: черновик не создаётся, пока вы не подтвердите', async () => {
    const t = setup(undefined, { success: true, result: { records: [] } }); await pair(t); keys(t);
    await t.cb(`lt:${t.id}`);
    const letter = screen(await t.cb(`lt:${t.id}`));
    expect((letter.buttons ?? []).flat()[0]).toMatchObject({ data: `lg:${t.id}:y` }); // подтверждение стоит первой кнопкой
    const ask = screen(await t.cb(`dr:${t.id}`));
    expect(ask.text).toMatch(/Сначала подтвердите, что это юрлицо/);
    expect((ask.text ?? "").length).toBeLessThan(700); // короткий экран, а не длинное письмо
    expect((ask.buttons ?? []).flat().map((b) => b.data)).toEqual([`lg:${t.id}:y`, `lg:${t.id}:n`, `lt:${t.id}`]);
    expect(t.i.appended).toHaveLength(0);
    await t.cb(`lg:${t.id}:y`);
    expect(text(await t.cb(`dr:${t.id}`))).toMatch(/лежит в Gmail/);
    expect(t.i.appended).toHaveLength(1);
  });
  it('физлицо (IK, «Это не юрлицо»): письмо не создаётся', async () => {
    const t = setup(); await pair(t); keys(t);
    await t.cb(`lt:${t.id}`);
    await t.cb(`lg:${t.id}:n`);
    expect(text(await t.cb(`dr:${t.id}`))).toMatch(/не юрлицо/);
    expect(t.i.appended).toHaveLength(0);
  });
  it('правка письма: тире вычищаются, адрес проверяется', async () => {
    const t = setup(); await pair(t);
    t.secrets.set('gemini_api_key', GEM);
    await t.cb(`lt:${t.id}`);
    await t.cb(`ed:${t.id}:s`);
    expect(screen(await t.say('Jauna — tēma')).text).toContain('Jauna, tēma');
    await t.cb(`ed:${t.id}:b`);
    expect(latestLetter(t.db, t.id)!.body).not.toContain('—');
    await t.say('Labdien — hei!');
    expect(latestLetter(t.db, t.id)!.body).toContain('Labdien, hei!');
    await t.cb(`em:${t.id}`);
    expect(text(await t.say('не-адрес'))).toMatch(/неправильно/);
    expect(t.ctx.pending.has(OWNER)).toBe(true);
    expect(text(await t.say('Boss@Kafe.lv'))).toMatch(/сохранён/);
    expect(getLead(t.db, t.id)!.email).toBe('boss@kafe.lv');
  });
  it('резервная копия переносит анализ и письма', async () => {
    const t = setup('https://kafe.lv'); await pair(t);
    await analyzeLead({ db: t.db, pageFetch: t.ctx.pageFetch, fetch: t.ctx.fetch, settings: t.settings }, getLead(t.db, t.id)!);
    t.secrets.set('gemini_api_key', GEM);
    await t.cb(`lt:${t.id}`);
    const buf = await createBackup(t.db);
    const fresh = openDb(':memory:');
    restoreFrom(fresh, buf);
    expect(getAnalysis(fresh, t.id)?.score).toBeGreaterThan(0);
    expect(latestLetter(fresh, t.id)).toBeDefined();
    expect(getLead(fresh, t.id)!.email).toBe('info@kafe.lv');
  });
});

describe('разбор ответа Gemini', () => {
  const ok = { subject: 'S', body: 'Labdien! '.repeat(8) };
  const reply = (parts: unknown[], finishReason = 'STOP') => jsonResponse({ candidates: [{ content: { parts }, finishReason }] });
  const run = (f: ReturnType<typeof fakeFetch>) => import('../src/llm.js').then((m) => m.generateJson(f, 'K', 'gemini-2.5-flash', 'p'));
  it('понимает JSON в обёртке ```json и со словами вокруг', async () => {
    expect(await run(fakeFetch(() => reply([{ text: '```json\n' + JSON.stringify(ok) + '\n```' }])))).toEqual(ok);
    expect(await run(fakeFetch(() => reply([{ text: 'Вот письмо: ' + JSON.stringify(ok) + ' Готово.' }])))).toEqual(ok);
  });
  it('мысли модели (thought) в ответ не попадают', async () => {
    expect(await run(fakeFetch(() => reply([{ text: 'думаю...', thought: true }, { text: JSON.stringify(ok) }])))).toEqual(ok);
  });
  it('отправляет схему и большой лимит; при 400 повторяет без отключения размышлений', async () => {
    let n = 0;
    const f = fakeFetch((_u, init) => { n++; const cfg = JSON.parse(init!.body!).generationConfig; return n === 1 ? (expect(cfg.thinkingConfig).toEqual({ thinkingBudget: 0 }), jsonResponse({}, 400)) : (expect(cfg.thinkingConfig).toBeUndefined(), expect(cfg.maxOutputTokens).toBe(8192), expect(cfg.responseSchema).toBeDefined(), reply([{ text: JSON.stringify(ok) }])); });
    expect(await run(f)).toEqual(ok);
    expect(n).toBe(2);
  });
  it('обрезанный ответ объясняется причиной', async () => {
    await expect(run(fakeFetch(() => reply([{ text: '{"subject":"S","body":"Lab' }], 'MAX_TOKENS')))).rejects.toThrow(/обрезан по длине/);
    await expect(run(fakeFetch(() => jsonResponse({ promptFeedback: { blockReason: 'SAFETY' } })))).rejects.toThrow(/SAFETY/);
    await expect(run(fakeFetch(() => reply([])))).rejects.toThrow(/пустой ответ/);
  });
});
