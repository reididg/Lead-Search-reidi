import { describe, expect, it } from 'vitest';
import { jsonResponse } from './helpers.js';
import { setupBot, paired, text, screen, GEM } from './botharness.js';
import { ingest, getLead } from '../src/leads.js';
import { composeWa, latestLetter, stripDashes } from '../src/letters.js';
import { waLink } from '../src/contact.js';
import type { Candidate } from '../src/sources/types.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const REG = { success: true, result: { records: [{ name: 'SIA "KAFE"', name_in_quotes: 'KAFE', type: 'SIA', regcode: 40003123456, terminated: null }] } };
const gemini = (body: string) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ body }) }] } }] });
const BODY = 'Labdien! Pamanīju, ka jums nav mājaslapas. Varu izveidot vienkāršu un modernu lapu. Vai vēlaties redzēt piemērus?';
const cand = (o: Partial<Candidate> & { ref: string; name: string }): Candidate => ({ source: 'osm', city: 'Rīga', category: 'cafe', ...o });

function setup(registry: unknown = REG, body = BODY, phone = '+371 26123456') {
  const t = setupBot((url) => {
    if (url.includes('datastore_search')) return jsonResponse(registry);
    if (url.includes('generativelanguage')) return jsonResponse(gemini(body));
    return jsonResponse({}, 404);
  });
  const r = ingest(t.db, cand({ ref: 'node/1', name: 'Kafe', phone }), NOW);
  return { ...t, id: (r as { id: number }).id };
}
const pair = async (t: ReturnType<typeof setup>) => { await paired(t); t.update({ portfolioUrl: 'https://example.com/work' }); t.secrets.set('gemini_api_key', GEM); };
const urls = (r: { buttons?: { url?: string }[][] }) => (r.buttons ?? []).flat().map((b) => b.url).filter(Boolean) as string[];

describe('сообщение в WhatsApp', () => {
  it('waLink кодирует текст и отказывается от слишком длинных ссылок', () => {
    expect(waLink('37126123456', 'Привет, мир')).toBe('https://wa.me/37126123456?text=%D0%9F%D1%80%D0%B8%D0%B2%D0%B5%D1%82%2C%20%D0%BC%D0%B8%D1%80');
    expect(waLink('37126123456', 'я'.repeat(400))).toBeNull();
  });
  it('composeWa добавляет подпись, ссылку и отказ, тире убирает', () => {
    const s = composeWa('Labdien — vai vēlaties piemērus?', 'lv', { senderName: 'Aleksejs Berkmans', portfolioUrl: 'https://example.com/work' });
    expect(s).toContain('Aleksejs Berkmans');
    expect(s).toContain('https://example.com/work');
    expect(s).toContain('Nē');
    expect(/[—–]/.test(s)).toBe(false);
    expect(stripDashes(s)).toBe(s);
  });
  it('лид с номером: кнопка «Сообщение в WhatsApp» есть, потом открывается чат с готовым текстом', async () => {
    const t = setup(); await pair(t);
    expect(getLead(t.db, t.id)!.whatsapp).toBeTruthy();
    const card = screen(await t.cb(`ld:${t.id}:n`));
    expect((card.buttons ?? []).flat().some((b) => b.data === `wa:${t.id}`)).toBe(true);
    const r = screen(await t.cb(`wa:${t.id}`));
    expect(r.text).toContain('Labdien!');
    expect(r.text).toContain('Aleksejs Berkmans');
    const link = urls(r).find((u) => u.includes('?text='))!;
    expect(link).toMatch(/^https:\/\/wa\.me\/371\d+\?text=/);
    expect(decodeURIComponent(link.split('?text=')[1]!)).toBe(latestLetter(t.db, t.id, 'wa')!.body);
    // письмо и сообщение не смешиваются
    expect(latestLetter(t.db, t.id)).toBeUndefined();
  });
  it('повторное открытие не генерирует заново, язык меняет текст', async () => {
    const t = setup(); await pair(t);
    await t.cb(`wa:${t.id}`);
    const n = () => t.fetch.calls.filter((c) => c.url.includes('generativelanguage')).length;
    const first = n();
    await t.cb(`wa:${t.id}`);
    expect(n()).toBe(first);
    await t.cb(`wa:${t.id}:ru`);
    expect(n()).toBe(first + 1);
    expect(latestLetter(t.db, t.id, 'wa')!.lang).toBe('ru');
  });
  it('юрлицо не подтверждено: предупреждение и подтверждение кнопкой создаёт сообщение', async () => {
    const t = setup({ success: true, result: { records: [] } }); await pair(t);
    const r = screen(await t.cb(`wa:${t.id}`));
    expect(r.text).toMatch(/не подтверждено/);
    expect((r.buttons ?? []).flat().some((b) => b.data === `lg:${t.id}:yw`)).toBe(true);
    const ok = text(await t.cb(`lg:${t.id}:yw`));
    expect(ok).toContain('Labdien!');
    expect(getLead(t.db, t.id)!.legal_state).toBe('confirmed');
  });
  it('не юрлицо: сообщение не создаётся', async () => {
    const t = setup({ success: true, result: { records: [{ name: 'Kafe', name_in_quotes: null, without_quotes: 'Kafe', type: 'IK', regcode: 1, terminated: null }] } }); await pair(t);
    expect(text(await t.cb(`wa:${t.id}`))).toMatch(/не юрлицо/);
    expect(latestLetter(t.db, t.id, 'wa')).toBeUndefined();
  });
  it('без ключа Gemini и для отказавшихся: понятный ответ', async () => {
    const t = setup(); await paired(t);
    expect(text(await t.cb(`wa:${t.id}`))).toMatch(/ключ Gemini/);
    t.secrets.set('gemini_api_key', GEM);
    await t.cb(`st:${t.id}:declined`);
    expect(text(await t.cb(`wa:${t.id}`))).toMatch(/отказалась/);
  });
  it('слишком длинный ответ модели и тире в нём отбрасываются', async () => {
    const t = setup(REG, 'Labdien! ' + 'tests '.repeat(130)); await pair(t);
    expect(text(await t.cb(`wa:${t.id}`))).toMatch(/слишком длинным/);
    expect(latestLetter(t.db, t.id, 'wa')).toBeUndefined();
  });
  it('правка текста сохраняется без тире', async () => {
    const t = setup(); await pair(t);
    await t.cb(`wa:${t.id}`);
    await t.cb(`ed:${t.id}:w`);
    const r = screen(await t.say('Labdien — mans teksts'));
    expect(r.text).toContain('Сохранено');
    expect(latestLetter(t.db, t.id, 'wa')!.body).toBe('Labdien, mans teksts');
  });
});
