import { describe, expect, it } from 'vitest';
import { jsonResponse } from './helpers.js';
import { setupBot, paired, screen, GEM } from './botharness.js';
import { ingest } from '../src/leads.js';
import { analyzeHtml } from '../src/analyze.js';
import { detectLang, htmlLangOf, pickLang } from '../src/lang.js';
import { latestLetter } from '../src/letters.js';
import type { Candidate } from '../src/sources/types.js';

const LV = 'Laipni lūdzam mūsu kafejnīcā! Mēs piedāvājam svaigu kafiju un mājas kūkas. Darba laiks no 8:00 līdz 20:00. Kontakti: Rīgas iela 5. Pasūtīt galdiņu var telefoniski, un mēs jūs gaidīsim. Lasīt vairāk par mūsu piedāvājumu un cenām. Sākums, par mums, pakalpojumi, kontakti. Visi ir laipni gaidīti.';
const RU = 'Добро пожаловать в наше кафе! Мы предлагаем свежий кофе и домашние пирожные для вас. Время работы с 8:00 до 20:00. Контакты: улица Рижская 5. Заказать столик можно по телефону, и мы вас ждём. Подробнее о наших услугах и ценах. Главная, о нас, услуги, контакты. Все гости у нас желанные, приходите в любое время.';
const EN = 'Welcome to our cafe! We are open for you every day and our menu is made from the best local products. Opening hours are from 8 to 20. Contact us to book a table and read more about our services. About us, home, services, contact. We are happy to see you and your friends, and everything is made with love for you.';

describe('язык компании', () => {
  it('определяет язык текста сайта', () => {
    expect(detectLang(LV)).toBe('lv');
    expect(detectLang(RU)).toBe('ru');
    expect(detectLang(EN)).toBe('en');
  });
  it('мало текста: берём lang из html или ничего', () => {
    expect(detectLang('Sveiki', 'lv-LV')).toBe('lv');
    expect(detectLang('Hi', 'en-US')).toBeNull();
    expect(detectLang('Hi', 'de')).toBeNull();
    expect(detectLang('Hi')).toBeNull();
    expect(htmlLangOf('<!doctype html><html lang="ru-RU"><head>')).toBe('ru-RU');
  });
  it('анализ сайта запоминает язык', () => {
    const a = analyzeHtml(`<html lang="lv"><body><p>${LV}</p></body></html>`, 'https://kafe.lv/', 300, 200, new Date('2026-12-13'));
    expect(a.facts.lang).toBe('lv');
    const b = analyzeHtml(`<html><body><p>${RU}</p></body></html>`, 'https://kafe.lv/', 300, 200, new Date('2026-12-13'));
    expect(b.facts.lang).toBe('ru');
  });
  it('сайт важнее названия, потом название, потом язык по умолчанию', () => {
    expect(pickLang({ name: 'Kafejnīca' }, 'ru').lang).toBe('ru');
    expect(pickLang({ name: 'Кафе Рига' }, null).lang).toBe('ru');
    expect(pickLang({ name: 'Mājas ēdnīca' }, null).lang).toBe('lv');
    expect(pickLang({ name: 'Coffee Point' }, null, 'lv').lang).toBe('lv');
    expect(pickLang({ name: null }, null, 'en').lang).toBe('en');
    // повторные вызовы не ломаются из-за состояния регулярного выражения
    expect(pickLang({ name: 'Mājas ēdnīca' }, null).lang).toBe('lv');
    expect(pickLang({ name: 'Coffee Point' }, null).lang).toBe('lv');
  });
});

describe('авто-язык в боте', () => {
  const gemini = { candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Тема', body: 'Здравствуйте! Заметил, что у вас нет сайта. Могу сделать простой современный сайт. Показать примеры работ?' }) }] } }] };
  function setup(name: string) {
    const t = setupBot((url) => {
      if (url.includes('datastore_search')) return jsonResponse({ success: true, result: { records: [] } });
      if (url.includes('generativelanguage')) return jsonResponse(gemini);
      return jsonResponse({}, 404);
    });
    const cand: Candidate = { source: 'osm', ref: 'node/1', name, city: 'Rīga', category: 'cafe', phone: '+371 26123456' };
    const r = ingest(t.db, cand, new Date('2026-12-13T10:00:00Z'));
    return { ...t, id: (r as { id: number }).id };
  }
  const prep = async (t: ReturnType<typeof setup>) => { await paired(t); t.update({ portfolioUrl: 'https://example.com/work' }); t.secrets.set('gemini_api_key', GEM); t.db.prepare("UPDATE leads SET legal_state = 'confirmed'").run(); };

  it('кириллическое название: сообщение на русском, причина показана', async () => {
    const t = setup('Кафе Берёзка'); await prep(t);
    const r = screen(await t.cb(`wa:${t.id}`));
    expect(latestLetter(t.db, t.id, 'wa')!.lang).toBe('ru');
    expect(r.text).toMatch(/Язык выбран автоматически: название компании написано кириллицей/);
  });
  it('латышское название: письмо на латышском; кнопка языка перебивает авто', async () => {
    const t = setup('Mājas ēdnīca'); await prep(t);
    const r = screen(await t.cb(`lt:${t.id}`));
    expect(latestLetter(t.db, t.id)!.lang).toBe('lv');
    expect(r.text).toMatch(/латышские буквы/);
    await t.cb(`lt:${t.id}:en`);
    expect(latestLetter(t.db, t.id)!.lang).toBe('en');
  });
  it('фиксированный язык в настройках отключает авто', async () => {
    const t = setup('Кафе Берёзка'); await prep(t);
    t.update({ messageLanguage: 'en' });
    const r = screen(await t.cb(`wa:${t.id}`));
    expect(latestLetter(t.db, t.id, 'wa')!.lang).toBe('en');
    expect(r.text).not.toMatch(/выбран автоматически/);
  });
});
