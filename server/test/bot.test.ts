import { describe, it, expect } from 'vitest';
import { jsonResponse } from './helpers.js';
import { setupBot, paired, text, dataOf, screen, OWNER, STRANGER, CODE, GEM } from './botharness.js';
import { isQuietHours } from '../src/quiet.js';
import { listLeads, browseCount } from '../src/leads.js';

describe('привязка', () => {
  it('до привязки бот отвечает только на /start с правильным кодом', async () => {
    const t = setupBot();
    expect(await t.say('/status')).toEqual([]);
    expect(text(await t.say('/start неверный'))).toMatch(/не подошёл/);
    const ok = await t.say(`/start ${CODE.toLowerCase()}`);
    expect(screen(ok).text).toMatch(/привязан к вам/);
    expect(screen(ok).text).toContain(`Telegram ID: ${OWNER}`);
    expect(t.settings().telegram.ownerId).toBe(OWNER);
  });
  it('после 5 неверных кодов чат блокируется, даже верный код не работает', async () => {
    const t = setupBot();
    for (let i = 0; i < 5; i++) await t.say('/start неверный', STRANGER);
    expect(await t.say(`/start ${CODE}`, STRANGER)).toEqual([]);
    expect(t.settings().telegram.ownerId).toBeNull();
  });
  it('после привязки чужие игнорируются полностью, в том числе кнопки', async () => {
    const t = await paired(setupBot());
    expect(await t.say('/start', STRANGER)).toEqual([]);
    expect(await t.say('привет', STRANGER)).toEqual([]);
    expect(await t.cb('h', STRANGER)).toEqual([]);
    expect(await t.cb('rs', STRANGER)).toEqual([]);
    expect(t.restarts.n).toBe(0);
  });
});

describe('меню', () => {
  it('любое сообщение владельца открывает главное меню с картинкой и кнопками', async () => {
    const t = await paired(setupBot());
    for (const msg of ['привет', '/menu', '/search', '/start']) {
      const r = screen(await t.say(msg));
      expect(r.image).toBe('home');
      expect(dataOf(r)).toEqual(['l:n', 'l:s', 'l:r', 'l:f', 'd:n', 's', 'c', 'se', 'k', 'su', 'hp']);
    }
  });
  it('главное меню подсказывает первый шаг и показывает счётчики', async () => {
    const t = await paired(setupBot());
    expect(screen(await t.say('x')).text).toMatch(/добавьте город/);
    t.update({ selection: { cities: ['Rīga'] } });
    expect(screen(await t.say('x')).text).toMatch(/ключ Gemini/);
  });
  it('предупреждения показываются в меню один раз', async () => {
    const t = await paired(setupBot());
    t.ctx.notices.push('⚠ Google: превышена квота');
    expect(screen(await t.say('x')).text).toContain('превышена квота');
    expect(screen(await t.say('x')).text).not.toContain('превышена квота');
  });
  it('все экраны меню открываются и ведут назад в меню', async () => {
    const t = await paired(setupBot());
    for (const d of ['l:n', 'l:s', 'l:r', 'l:f', 'd:n', 'c', 'ct', 'se', 'k', 'su', 'hp']) {
      const r = screen(await t.cb(d));
      expect(r.image, d).toBeTruthy();
      expect(dataOf(r).some((x) => x === 'h' || x === 'c' || x === 'l:n')).toBe(true);
    }
  });
  it('неизвестная кнопка не ломает бота', async () => {
    const t = await paired(setupBot());
    expect(await t.cb('zzz:1:2')).toEqual([{ toast: 'Неизвестное действие' }]);
  });
  it('перезапуск только по кнопке владельца', async () => {
    const t = await paired(setupBot());
    await t.cb('rs');
    expect(t.restarts.n).toBe(1);
  });
});

describe('ключи через меню', () => {
  it('нажатие просит ключ, ответ сохраняется и не повторяется в тексте меню', async () => {
    const t = await paired(setupBot());
    const prompt = screen(await t.cb('k:gemini'));
    expect(prompt.image).toBe('keys');
    expect(t.ctx.pending.get(OWNER)).toMatchObject({ kind: 'key', alias: 'gemini' });
    const r = screen(await t.say(GEM));
    expect(r.text).toContain('Сохранил: ключ Gemini');
    expect(r.text).not.toContain(GEM);
    expect(t.secrets.get('gemini_api_key')).toBe(GEM);
    expect(t.ctx.pending.has(OWNER)).toBe(false);
    expect(screen(await t.cb('su')).text).toMatch(/Gemini: есть/);
    expect(screen(await t.cb('su')).text).not.toContain(GEM);
  });
  it('новый формат ключа Google (AQ. с точкой) принимается', async () => {
    const t = await paired(setupBot());
    await t.cb('k:gemini');
    await t.say('AQ.' + 'Ab8R'.repeat(12));
    expect(t.secrets.has('gemini_api_key')).toBe(true);
  });
  it('неверный формат не сохраняется, бот просит повторить', async () => {
    const t = await paired(setupBot());
    await t.cb('k:gemini');
    const r = screen(await t.say('секретная-строка'));
    expect(r.text).toMatch(/Не сохранил|Не получилось|AIza/);
    expect(t.secrets.has('gemini_api_key')).toBe(false);
    expect(t.ctx.pending.has(OWNER)).toBe(true);
  });
  it('пароль приложения принимается с пробелами как их показывает Google', async () => {
    const t = await paired(setupBot());
    await t.cb('k:gmailpass');
    await t.say('abcd efgh ijkl mnop');
    expect(t.secrets.get('gmail_app_password')).toBe('abcdefghijklmnop');
  });
  it('удаление ключа и отмена ввода', async () => {
    const t = await paired(setupBot());
    t.secrets.set('gemini_api_key', GEM);
    expect(screen(await t.cb('ku:gemini')).text).toMatch(/Удалил/);
    expect(t.secrets.has('gemini_api_key')).toBe(false);
    await t.cb('k:gemini');
    await t.cb('cx');
    expect(t.ctx.pending.has(OWNER)).toBe(false);
    expect(screen(await t.say(GEM)).image).toBe('home');
    expect(t.secrets.has('gemini_api_key')).toBe(false);
  });
});

describe('города, категории, настройки', () => {
  it('города создают цели поиска = города × категории; повтор не дублирует', async () => {
    const t = await paired(setupBot());
    await t.cb('ca');
    expect(screen(await t.say('Rīga')).text).toMatch(/Добавил: Rīga\. Целей поиска: 4/);
    await t.cb('ca');
    expect(screen(await t.say('rīga')).text).toMatch(/уже в списке/);
    await t.cb('ca'); await t.say('Jelgava');
    expect(t.settings().selection.cities).toEqual(['Rīga', 'Jelgava']);
    expect((t.db.prepare('SELECT COUNT(*) n FROM search_targets').get() as { n: number }).n).toBe(8);
    const r = screen(await t.cb('cd:0'));
    expect(r.text).toMatch(/Убрал: Rīga/);
    expect(t.settings().selection.cities).toEqual(['Jelgava']);
  });
  it('кнопки категорий переключают и пересчитывают цели', async () => {
    const t = await paired(setupBot());
    t.update({ selection: { cities: ['Rīga'] } });
    await t.cb('cat:gym');
    expect(t.settings().selection.categories).toContain('gym');
    await t.cb('cat:cafe');
    expect(t.settings().selection.categories).not.toContain('cafe');
    expect((t.db.prepare('SELECT COUNT(*) n FROM search_targets WHERE enabled = 1').get() as { n: number }).n).toBe(4);
  });
  it('опасные символы в названии города вычищаются, пустое не принимается', async () => {
    const t = await paired(setupBot());
    await t.cb('ca'); await t.say('Rīga"><script>');
    expect(t.settings().selection.cities[0]).not.toMatch(/[<>"]/);
    await t.cb('ca');
    expect(screen(await t.say('<>')).text).toMatch(/Не получилось/);
  });
  it('выбор модели Gemini из списка ключа', async () => {
    const models = ['gemini-3.8-flash', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-embedding-001', 'gemini-2.5-flash-image'].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: [n.includes('embedding') ? 'embedContent' : 'generateContent'] }));
    const t = await paired(setupBot((url) => (url.includes('/models?pageSize') ? jsonResponse({ models }) : jsonResponse({ elements: [] }))));
    const empty = screen(await t.cb('se:gm'));
    expect(empty.text).toMatch(/ключ Gemini/);
    t.secrets.set('gemini_api_key', GEM);
    const r = screen(await t.cb('se:gm'));
    const codes = (r.buttons ?? []).flat().map((b) => b.data);
    expect(codes).toEqual(['gm:gemini-3.8-flash', 'gm:gemini-2.5-pro', 'gm:gemini-2.5-flash', 'se']);
    await t.cb('gm:gemini-2.5-pro');
    expect(t.settings().geminiModel).toBe('gemini-2.5-pro');
    await t.cb('gm:evil model');
    expect(t.settings().geminiModel).toBe('gemini-2.5-pro');
  });
  it('настройки переключаются кнопками и не ломают соседние значения', async () => {
    const t = await paired(setupBot());
    await t.cb('se:osm'); expect(t.settings().search.osmEnabled).toBe(false);
    await t.cb('se:osm'); expect(t.settings().search.osmEnabled).toBe(true);
    expect(t.settings().messageLanguage).toBe('auto');
    await t.cb('se:lang'); expect(t.settings().messageLanguage).toBe('lv');
    await t.cb('se:lang'); expect(t.settings().messageLanguage).toBe('ru');
    await t.cb('se:lang'); await t.cb('se:lang'); expect(t.settings().messageLanguage).toBe('auto');
    await t.cb('se:th'); expect(t.settings().notify.leadScoreThreshold).toBe(80);
    await t.cb('se:quiet'); expect(t.settings().notify).toMatchObject({ quietFrom: '23:00', quietTo: '07:00', leadScoreThreshold: 80 });
    await t.cb('se:daily'); expect(t.settings().search.googleDailyRequests).toBe(50);
    await t.cb('se:budget'); expect(t.settings().budget.monthlyEurCap).toBe(20);
    expect(t.settings().search.googleAllowPaid).toBe(false);
    expect(screen(await t.cb('se:paid')).text).toMatch(/разрешены/);
    expect(t.settings().search.googleAllowPaid).toBe(true);
  });
  it('ссылка на портфолио проверяется', async () => {
    const t = await paired(setupBot());
    await t.cb('se:portfolio');
    expect(screen(await t.say('не ссылка')).text).toMatch(/не похоже на ссылку/);
    await t.say('javascript:alert(1)');
    expect(t.settings().portfolioUrl).toBe('');
    expect(screen(await t.say('https://example.com/work')).text).toMatch(/Ссылка сохранена/);
    expect(t.settings().portfolioUrl).toBe('https://example.com/work');
  });
});

describe('поиск и лиды из меню', () => {
  const osm = { elements: [{ type: 'node', id: 1, tags: { name: 'Bez Sajta', phone: '+371 22222222' } }, { type: 'node', id: 2, tags: { name: 'FB Only', website: 'https://facebook.com/x', email: 'fb@only.lv' } }] };
  it('поиск без города отправляет в раздел городов', async () => {
    const t = await paired(setupBot());
    expect(screen(await t.cb('s')).text).toMatch(/добавьте город/);
  });
  it('поиск показывает ход работы, итог и шлёт уведомления; лиды листаются по одному', async () => {
    const t = await paired(setupBot(() => jsonResponse(osm)));
    await t.cb('ca'); await t.say('Rīga');
    const r = await t.cb('s');
    expect(t.progress[0]!.text).toMatch(/Ищу/);
    expect(screen(r).text).toMatch(/Новых компаний: 2/);
    expect(t.sent.map((s) => s.r.text)).toHaveLength(2);
    expect(t.ctx.state.searching).toBe(false);
    const list = await t.cb('l:n');
    expect(list).toHaveLength(1);
    expect(screen(list).text).toMatch(/OpenStreetMap/);
    expect(screen(list).text).toMatch(/Лид 1 из 2/);
    const id = listLeads(t.db)[0]!.id;
    const d = await t.cb(`dm:${id}:n`);
    expect(d[0]).toEqual({ toast: 'Отклонено' });
    expect(screen(d).text).toMatch(/Лид 1 из 1/);
    expect(listLeads(t.db, { status: 'new' })).toHaveLength(1);
    expect(screen(await t.cb('su')).text).toMatch(/отклонено 1/);
  });
  it('параллельный поиск не запускается дважды', async () => {
    const t = await paired(setupBot(() => jsonResponse(osm)));
    t.update({ selection: { cities: ['Rīga'] } });
    t.ctx.state.searching = true;
    expect(await t.cb('s')).toEqual([{ toast: 'Поиск уже идёт' }]);
  });
  it('место из Google: название подгружается живым запросом и не сохраняется', async () => {
    const t = await paired(setupBot((url) => (url.includes('places.googleapis.com/v1/places/') ? jsonResponse({ displayName: { text: 'Live Name' }, nationalPhoneNumber: '+371 2', formattedAddress: 'Adr 1' }) : jsonResponse({ elements: [] }))));
    t.secrets.set('google_places_key', GEM);
    t.db.prepare(`INSERT INTO leads (google_place_id, city, category, web_state, wa_basis, fp_name, created_at, updated_at) VALUES ('ChIJ1','Rīga','cafe','none','mobile','x','2026-12-13','2026-12-13')`).run();
    const r = screen(await t.cb('l:n'));
    expect(r.text).toContain('Live Name');
    expect(r.text).toContain('Google Maps');
    expect(JSON.stringify(t.db.prepare('SELECT * FROM leads').all())).not.toContain('Live Name');
    expect(t.budget.unitsThisMonth('places_details_enterprise')).toBe(1);
  });
  it('место из Google без ключа не падает', async () => {
    const t = await paired(setupBot());
    t.db.prepare(`INSERT INTO leads (google_place_id, city, category, web_state, wa_basis, fp_name, created_at, updated_at) VALUES ('ChIJ1','Rīga','cafe','none','mobile','x','2026-12-13','2026-12-13')`).run();
    expect(screen(await t.cb('l:n')).text).toMatch(/нужен ключ Google Places/);
  });
  it('удаление лида с подтверждением стирает данные', async () => {
    const t = await paired(setupBot(() => jsonResponse(osm)));
    await t.cb('ca'); await t.say('Rīga');
    await t.cb('s');
    const id = listLeads(t.db)[0]!.id;
    expect(screen(await t.cb(`rm:${id}`)).text).toMatch(/Удалить лид/);
    expect(listLeads(t.db)).toHaveLength(2);
    expect(text(await t.cb(`rmy:${id}`))).toMatch(/удалены/);
    expect(listLeads(t.db)).toHaveLength(1);
    expect(text(await t.cb('rmy:99999'))).toMatch(/нет/);
    expect(browseCount(t.db, 'leads', 70)).toBe(1);
  });
  it('названия из OSM экранируются в HTML', async () => {
    const t = await paired(setupBot(() => jsonResponse({ elements: [{ type: 'node', id: 7, tags: { name: '<b>Evil</b> & Co', phone: '+371 22222222' } }] })));
    await t.cb('ca'); await t.say('Rīga');
    await t.cb('s');
    expect(screen(await t.cb('l:n')).text).toContain('&lt;b&gt;Evil&lt;/b&gt; &amp; Co');
  });
});

describe('очистка чата', () => {
  it('спрашивает подтверждение, потом чистит и возвращает в настройки', async () => {
    const t = await paired(setupBot());
    expect(dataOf(screen(await t.cb('se')))).toContain('cl');
    const ask = screen(await t.cb('cl'));
    expect(ask.text).toMatch(/Очистить чат/);
    expect(dataOf(ask)).toEqual(['cly', 'se']);
    let called = 0;
    t.ctx.cleanChat = async () => { called++; return 42; };
    const r = await t.cb('cly');
    expect(called).toBe(1);
    expect(t.progress[0]!.text).toMatch(/Чищу/);
    expect(screen(r).text).toMatch(/Чат очищен \(просмотрено сообщений: 42\)/);
  });
  it('сбой очистки показывается в меню, а не роняет бота', async () => {
    const t = await paired(setupBot());
    t.ctx.cleanChat = async () => { throw new Error('нет прав'); };
    expect(screen(await t.cb('cly')).text).toMatch(/Не получилось очистить чат: нет прав/);
  });
  it('чужой чат очистить не может', async () => {
    const t = await paired(setupBot());
    t.ctx.cleanChat = async () => { throw new Error('не должно вызываться'); };
    expect(await t.cb('cly', STRANGER)).toEqual([]);
  });
});

describe('тихие часы', () => {
  it('переход через полночь и часовой пояс Риги (UTC+2 зимой)', () => {
    expect(isQuietHours(new Date('2026-12-13T23:30:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(true);
    expect(isQuietHours(new Date('2026-12-13T08:00:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(false);
    expect(isQuietHours(new Date('2026-12-13T06:00:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(false);
    expect(isQuietHours(new Date('2026-12-13T05:59:00Z'), '22:00', '08:00', 'Europe/Riga')).toBe(true);
    expect(isQuietHours(new Date('2026-12-13T12:00:00Z'), '13:00', '15:00', 'UTC')).toBe(false);
    expect(isQuietHours(new Date('2026-12-13T12:00:00Z'), '10:00', '10:00', 'UTC')).toBe(false);
  });
});
