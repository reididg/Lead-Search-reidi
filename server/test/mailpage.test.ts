import { describe, expect, it } from 'vitest';
import { jsonResponse } from './helpers.js';
import { setupBot, paired, screen, GEM } from './botharness.js';
import { ingest, getLead } from '../src/leads.js';
import { latestLetter } from '../src/letters.js';
import { handleMailRequest, mailLinks, mailUrl, renderMailPage } from '../src/mailpage.js';
import { saveDraft, type ImapLike } from '../src/mail.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const REG = { success: true, result: { records: [{ name: 'SIA "KAFE"', name_in_quotes: 'KAFE', type: 'SIA', regcode: 40003123456, terminated: null }] } };
const GEMINI = { candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: 'Mājaslapa & <cena>', body: 'Labdien! Pamanīju, ka jums nav mājaslapas. Vai vēlaties redzēt piemērus? Varu izveidot vienkāršu un modernu lapu.' }) }] } }] };
const BASE = 'https://lh.example.onrender.com';

function setup() {
  const t = setupBot((url) => url.includes('datastore_search') ? jsonResponse(REG) : url.includes('generativelanguage') ? jsonResponse(GEMINI) : jsonResponse({}, 404));
  t.ctx.mailUrl = (id) => mailUrl(BASE, t.secrets, id);
  const r = ingest(t.db, { source: 'osm', ref: 'node/1', name: 'Kafe', city: 'Rīga', category: 'cafe', email: 'info@kafe.lv' }, NOW);
  return { ...t, id: (r as { id: number }).id };
}
const urlBtn = (r: { buttons?: { url?: string }[][] }) => (r.buttons ?? []).flat().find((b) => b.url?.startsWith(BASE + '/m/'))?.url;

describe('письмо в почте без IMAP', () => {
  it('ссылки: mailto, Gmail-приложение и Gmail в браузере кодируют тему и текст', () => {
    const l = mailLinks({ to: 'info@kafe.lv', subject: 'Tēma & cena', body: 'Rinda 1\nRinda 2' });
    expect(l.mailto).toBe('mailto:info@kafe.lv?subject=T%C4%93ma%20%26%20cena&body=Rinda%201%0D%0ARinda%202');
    expect(l.gmailApp.startsWith('googlegmail:///co?to=info%40kafe.lv&subject=')).toBe(true);
    expect(l.gmailWeb.startsWith('https://mail.google.com/mail/?view=cm&fs=1&to=info%40kafe.lv')).toBe(true);
  });
  it('страница экранирует текст и не пропускает разметку', () => {
    const html = renderMailPage({ to: 'a@b.lv', subject: '<script>x</script>', body: '"><img src=x onerror=alert(1)>' });
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
  });
  it('в письме с готовым текстом есть кнопка-ссылка, страница открывается по подписи и только по ней', async () => {
    const t = setup(); await paired(t); t.update({ portfolioUrl: 'https://example.com/work' }); t.secrets.set('gemini_api_key', GEM);
    const r = screen(await t.cb(`lt:${t.id}`));
    const url = urlBtn(r)!;
    expect(url).toMatch(/^https:\/\/lh\.example\.onrender\.com\/m\/\d+\?t=[0-9a-f]{24}$/);
    expect((r.buttons ?? []).flat().some((b) => b.data === `st:${t.id}:sent`)).toBe(true);
    const path = url.slice(BASE.length);
    const ok = handleMailRequest(t.db, t.secrets, path)!;
    expect(ok.status).toBe(200);
    expect(ok.html).toContain('info@kafe.lv');
    expect(ok.html).toContain('Labdien!');
    expect(ok.html).toContain('Mājaslapa &amp; &lt;cena&gt;');
    // чужая подпись, чужой номер и мусор не открываются
    expect(handleMailRequest(t.db, t.secrets, path.replace(/t=[0-9a-f]/, 't=0'))!.status).toBe(404);
    expect(handleMailRequest(t.db, t.secrets, `/m/9999?t=${'0'.repeat(24)}`)!.status).toBe(404);
    expect(handleMailRequest(t.db, t.secrets, '/m/abc')!.status).toBe(404);
    expect(handleMailRequest(t.db, t.secrets, '/other')).toBeNull();
    // после отказа компании страница закрывается
    t.db.prepare("UPDATE leads SET status = 'declined' WHERE id = ?").run(t.id);
    expect(handleMailRequest(t.db, t.secrets, path)!.status).toBe(404);
    expect(urlBtn(screen(await t.cb(`ld:${t.id}:n`)))).toBeUndefined();
  });
  it('для юрлица без подтверждения и для физлица кнопки нет', async () => {
    const t = setup(); await paired(t); t.secrets.set('gemini_api_key', GEM);
    await t.cb(`lt:${t.id}`);
    t.db.prepare("UPDATE leads SET legal_state = 'not_entity' WHERE id = ?").run(t.id);
    expect(urlBtn(screen(await t.cb(`lt:${t.id}`)))).toBeUndefined();
    expect(handleMailRequest(t.db, t.secrets, `/m/${latestLetter(t.db, t.id)!.id}?t=${t.secrets.sign(`mail:${latestLetter(t.db, t.id)!.id}`)}`)!.status).toBe(404);
    expect(getLead(t.db, t.id)!.email).toBe('info@kafe.lv');
  });
  it('напоминание по почте тоже получает ссылку', async () => {
    const t = setup(); await paired(t); t.secrets.set('gemini_api_key', GEM);
    await t.cb(`lt:${t.id}`);
    await t.cb(`st:${t.id}:sent`);
    expect(urlBtn(screen(await t.cb(`rl:${t.id}`)))).toBeTruthy();
  });
  it('зависший IMAP не вешает кнопку: понятная ошибка за отведённое время', async () => {
    const hung: ImapLike = { connect: () => new Promise(() => {}), list: async () => [], append: async () => {}, logout: () => new Promise(() => {}) };
    const t0 = Date.now();
    await expect(saveDraft('a@gmail.com', 'pw', { from: 'a', to: 'b@c.lv', subject: 's', body: 'b' }, () => hung, 50)).rejects.toThrow(/не ответил/);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
