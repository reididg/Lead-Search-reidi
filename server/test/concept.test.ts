import { describe, expect, it } from 'vitest';
import { jsonResponse } from './helpers.js';
import { setupBot, paired, screen, GEM } from './botharness.js';
import { ingest } from '../src/leads.js';
import { buildCopyPrompt, buildImagePrompt, DIRECTIONS, PALETTES, parseCopy, TYPE_MOODS } from '../src/concept.js';
import { generateImage, listImageModels } from '../src/llm.js';
import type { Candidate } from '../src/sources/types.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const cand = (o: Partial<Candidate> & { ref: string; name: string }): Candidate => ({ source: 'osm', city: 'Rīga', category: 'cafe', ...o });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const COPY = { brand: 'Kafe', headline: 'Rīts ar garšu', sub: 'Svaigi un mājīgi.', cta: 'Rezervēt', nav: ['Par mums', 'Ēdienkarte', 'Galerija'] };
const MODELS = { models: ['gemini-2.5-flash', 'gemini-3-pro-image-preview', 'gemini-2.5-flash-image', 'imagen-4.0-generate-001'].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: [n.startsWith('imagen') ? 'predict' : 'generateContent'] })) };
const imageOk = () => jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] });
const textOk = (t: string) => jsonResponse({ candidates: [{ content: { parts: [{ text: t }] }, finishReason: 'STOP' }] });

type H = (url: string, body: string) => ReturnType<typeof jsonResponse> | undefined;
function setup(h?: H) {
  const t = setupBot(((url: string, init?: { body?: string }) => {
    const body = init?.body ?? '';
    const r = h?.(url, body);
    if (r) return r;
    if (url.includes('/models?pageSize')) return jsonResponse(MODELS);
    if (url.includes('generateContent')) return body.includes('responseModalities') ? imageOk() : textOk(JSON.stringify(COPY));
    return jsonResponse({}, 404);
  }) as never);
  const r = ingest(t.db, cand({ ref: 'node/1', name: 'Kafe', phone: '+371 26123456' }), NOW);
  return { ...t, id: (r as { id: number }).id };
}
const imageCalls = (t: ReturnType<typeof setup>) => t.fetch.calls.filter((c) => (c.body ?? '').includes('responseModalities'));

describe('концепт дизайна (две картинки)', () => {
  it('кнопка «Концепт дизайна» есть на карточке лида', async () => {
    const t = setup(); await paired(t);
    const card = screen(await t.cb(`ld:${t.id}:n`));
    expect((card.buttons ?? []).flat().some((b) => b.data === `cc:${t.id}`)).toBe(true);
  });
  it('рисует десктоп и телефон и присылает обе картинки в чат', async () => {
    const t = setup(); await paired(t); t.secrets.set('gemini_api_key', GEM);
    const r = screen(await t.cb(`cc:${t.id}`));
    expect(r.text).toContain('Две картинки');
    const photos = t.sent.flatMap((s) => s.r.photos ?? []);
    expect(photos.map((p) => p.caption)).toEqual(['Десктоп: Kafe', 'Телефон: Kafe']);
    expect(photos.every((p) => p.data.length === PNG.length)).toBe(true);
    const calls = imageCalls(t);
    expect(calls).toHaveLength(2);
    const [d, m] = calls.map((c) => JSON.parse(c.body!) as { contents: { parts: ({ text?: string; inlineData?: unknown })[] }[]; generationConfig: { imageConfig?: { aspectRatio: string } } });
    expect(d!.generationConfig.imageConfig!.aspectRatio).toBe('16:9');
    expect(m!.generationConfig.imageConfig!.aspectRatio).toBe('9:16');
    // телефон рисуется по первой картинке, чтобы дизайн совпадал
    expect(m!.contents[0]!.parts.some((p) => p.inlineData)).toBe(true);
    expect(d!.contents[0]!.parts[0]!.text).toContain('"Rīts ar garšu"');
    expect(d!.contents[0]!.parts[0]!.text).toMatch(/no gradients/);
    // выбрана модель для картинок с этого ключа, Imagen и текстовые не берутся
    expect(calls[0]!.url).toContain('gemini-2.5-flash-image:');
    expect(calls[0]!.url).not.toContain('imagen');
    // в запросах нет ключа в адресе и нет контактов компании
    expect(calls[0]!.url).not.toContain(GEM);
    expect(calls[0]!.body).not.toContain('26123456');
    expect((r.buttons ?? []).flat().some((b) => b.data === `cc:${t.id}`)).toBe(true);
  });
  it('без ключа Gemini понятное сообщение', async () => {
    const t = setup(); await paired(t);
    expect(screen(await t.cb(`cc:${t.id}`)).text).toMatch(/ключ Gemini/);
    expect(imageCalls(t)).toHaveLength(0);
  });
  it('лимит или нет доступа к картинкам: причина от Google показана, картинок нет', async () => {
    const t = setup((url, body) => (body.includes('responseModalities') ? jsonResponse({ error: { message: 'Quota exceeded for metric generate_content_free_tier_requests, limit: 0' } }, 429) : undefined));
    await paired(t); t.secrets.set('gemini_api_key', GEM);
    const r = screen(await t.cb(`cc:${t.id}`));
    expect(r.text).toMatch(/Не получилось нарисовать/);
    expect(r.text).toMatch(/limit: 0/);
    expect(t.sent.flatMap((s) => s.r.photos ?? [])).toHaveLength(0);
    expect((r.buttons ?? []).flat().some((b) => b.data === `cc:${t.id}`)).toBe(true);
  });
  it('первая модель отказала: берётся следующая модель для картинок', async () => {
    const t = setup((url, body) => (body.includes('responseModalities') && url.includes('gemini-2.5-flash-image:') ? jsonResponse({}, 429) : undefined));
    await paired(t); t.secrets.set('gemini_api_key', GEM);
    const r = screen(await t.cb(`cc:${t.id}`));
    expect(r.text).toContain('Две картинки');
    expect(imageCalls(t).some((c) => c.url.includes('gemini-3-pro-image-preview:'))).toBe(true);
  });
  it('модель ответила только текстом: ошибка с её словами', async () => {
    const t = setup((url, body) => (body.includes('responseModalities') ? textOk('I cannot create that image') : undefined));
    await paired(t); t.secrets.set('gemini_api_key', GEM);
    const r = screen(await t.cb(`cc:${t.id}`));
    expect(r.text).toMatch(/не вернула картинку/);
    expect(r.text).toMatch(/cannot create/);
  });
  it('если тексты на экран не получились, берутся запасные на нужном языке', () => {
    const lead = { name: null, city: 'Rīga', category: 'cafe' } as never;
    const c = parseCopy('не json', lead, 'lv');
    expect(c.brand).toBe('Jūsu nosaukums');
    expect(c.nav.length).toBeGreaterThanOrEqual(3);
    expect(parseCopy(JSON.stringify({ headline: 'A — B', sub: 'x', cta: 'Go', nav: ['a', 'b', 'c'], brand: 'Zed' }), lead, 'en')).toMatchObject({ brand: 'Zed', headline: 'A, B' });
  });
  it('промпты: точные надписи, язык, запрет шаблонов, телефон по первой картинке', () => {
    const lead = { name: 'Kafe', city: 'Rīga', category: 'cafe' } as never;
    const plan = { direction: DIRECTIONS[0], palette: PALETTES[0], type: TYPE_MOODS[0], subject: 'coffee' };
    expect(buildCopyPrompt(lead, 'lv')).toContain('Latvian');
    const d = buildImagePrompt(lead, 'lv', COPY, plan, 'desktop');
    const m = buildImagePrompt(lead, 'lv', COPY, plan, 'mobile');
    expect(d).toContain('16:9');
    expect(m).toContain('9:16');
    expect(m).toMatch(/reference image/);
    for (const p of [d, m]) { expect(p).toContain('"Ēdienkarte"'); expect(p).toMatch(/no gradients/); expect(p).toMatch(/Latvian/); }
  });
  it('список моделей для картинок: только Gemini с картинками, flash раньше, Imagen не берётся', async () => {
    const f = (async () => jsonResponse(MODELS)) as never;
    expect(await listImageModels(f, 'K')).toEqual(['gemini-2.5-flash-image', 'gemini-3-pro-image-preview']);
  });
  it('generateImage: запрос без ключа в адресе, повтор без пропорций при 400', async () => {
    const calls: string[] = [];
    const f = (async (_u: string, init?: { body?: string }) => { calls.push(init?.body ?? ''); return calls.length === 1 ? jsonResponse({}, 400) : imageOk(); }) as never;
    const img = await generateImage(f, 'K', 'gemini-2.5-flash-image', [{ text: 'x' }], '16:9');
    expect(img.mime).toBe('image/png');
    expect(calls[0]).toContain('aspectRatio');
    expect(calls[1]).not.toContain('aspectRatio');
  });
});
