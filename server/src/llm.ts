import type { FetchFn } from './sources/types.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export class LlmError extends Error {
  constructor(message: string, public status?: number) { super(message); this.name = 'LlmError'; }
}

const explain = (status: number): string =>
  status === 400 || status === 403 ? 'ключ Gemini не принят (проверьте /key gemini)' :
  status === 429 ? 'исчерпан бесплатный лимит Gemini, повторите позже' :
  status === 404 ? 'модель не найдена' :
  `Gemini ответил ${status}`;

/** Все доступные flash-модели (обычные и lite), новые раньше старых; обычная раньше lite той же версии. */
export async function listFlashModels(fetchFn: FetchFn, apiKey: string): Promise<string[]> {
  try {
    const res = await fetchFn(`${BASE}/models?pageSize=200`, { method: 'GET', headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return [];
    const j = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
    return (j.models ?? [])
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /^models\/gemini-[\d.]+-flash(-lite)?$/.test(m.name))
      .map((m) => m.name.replace('models/', ''))
      .sort((a, b) => parseFloat(b.split('-')[1]!) - parseFloat(a.split('-')[1]!) || a.length - b.length);
  } catch { return []; }
}

/** Все текстовые модели Gemini, доступные ключу (без embedding, картинок, голоса и т. п.), новые раньше. */
export async function listTextModels(fetchFn: FetchFn, apiKey: string): Promise<string[]> {
  const res = await fetchFn(`${BASE}/models?pageSize=200`, { method: 'GET', headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new LlmError(explain(res.status), res.status);
  const j = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
  const bad = /embed|tts|image|live|audio|native|robotics|computer|aqa|imagen|veo|vision|transcribe|dialog/;
  const names = (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace('models/', ''))
    .filter((n) => /^gemini-[\w.-]{2,40}$/.test(n) && !bad.test(n));
  return [...new Set(names)].sort((a, b) => (parseFloat(b.split('-')[1]!) || 0) - (parseFloat(a.split('-')[1]!) || 0) || a.length - b.length || a.localeCompare(b));
}

/** Подбор актуальной flash-модели, если выбранная недоступна. */
export async function pickFlashModel(fetchFn: FetchFn, apiKey: string): Promise<string | null> {
  const all = await listFlashModels(fetchFn, apiKey);
  return all.find((m) => !m.endsWith('-lite')) ?? null;
}

const SCHEMA = { type: 'OBJECT', properties: { subject: { type: 'STRING' }, body: { type: 'STRING' } }, required: ['subject', 'body'] };

/** Достаёт JSON-объект из ответа, даже если модель обернула его в ```json или добавила слова вокруг. */
export function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* пробуем вырезать */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('no json');
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** Один запрос к Gemini. Ключ идёт в заголовке, не в адресе. Ответ ждём как JSON {subject, body}. */
export async function generateJson(fetchFn: FetchFn, apiKey: string, model: string, prompt: string): Promise<unknown> {
  const call = async (withThinkingOff: boolean) => {
    const generationConfig: Record<string, unknown> = { responseMimeType: 'application/json', responseSchema: SCHEMA, temperature: 0.7, maxOutputTokens: 8192 };
    if (withThinkingOff) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    return fetchFn(`${BASE}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig }),
      signal: AbortSignal.timeout(60_000),
    });
  };
  let res;
  try {
    res = await call(true);
    // Не все модели принимают отключение «размышлений»: пробуем без него.
    if (res.status === 400) res = await call(false);
  } catch (e) {
    throw new LlmError(e instanceof Error && e.name === 'TimeoutError' ? 'Gemini не ответил за 60 с' : 'нет связи с Gemini');
  }
  if (!res.ok) throw new LlmError(explain(res.status), res.status);
  const j = (await res.json()) as GeminiResponse;
  if (j.promptFeedback?.blockReason) throw new LlmError(`Gemini отклонил запрос (${j.promptFeedback.blockReason})`);
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
  try {
    return parseJsonLoose(text);
  } catch {
    const why = cand?.finishReason === 'MAX_TOKENS' ? 'ответ обрезан по длине' : cand?.finishReason && cand.finishReason !== 'STOP' ? `причина: ${cand.finishReason}` : text ? 'не удалось прочитать ответ' : 'пустой ответ';
    throw new LlmError(`Gemini вернул ответ не в том формате (${why}), попробуйте ещё раз`);
  }
}

/** Обычный текстовый ответ (для HTML-концепта). Долгий запрос: большой лимит токенов и 150 секунд на ответ. */
export async function generateText(fetchFn: FetchFn, apiKey: string, model: string, prompt: string, opts: { maxTokens?: number; timeoutMs?: number } = {}): Promise<string> {
  const call = async (withThinkingOff: boolean) => {
    const generationConfig: Record<string, unknown> = { temperature: 0.9, maxOutputTokens: opts.maxTokens ?? 30000 };
    if (withThinkingOff) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    return fetchFn(`${BASE}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 150_000),
    });
  };
  let res;
  try {
    res = await call(true);
    if (res.status === 400) res = await call(false);
  } catch (e) {
    throw new LlmError(e instanceof Error && e.name === 'TimeoutError' ? 'Gemini не ответил за 150 с' : 'нет связи с Gemini');
  }
  if (!res.ok) throw new LlmError(explain(res.status), res.status);
  const j = (await res.json()) as GeminiResponse;
  if (j.promptFeedback?.blockReason) throw new LlmError(`Gemini отклонил запрос (${j.promptFeedback.blockReason})`);
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
  if (!text.trim()) throw new LlmError('Gemini вернул пустой ответ, попробуйте ещё раз');
  if (cand?.finishReason === 'MAX_TOKENS') throw new LlmError('Ответ Gemini обрезан по длине, попробуйте ещё раз');
  return text;
}

// ---------- Картинки ----------

export interface GenImage { mime: string; data: Buffer }
export type ImagePart = { text: string } | { inlineData: { mimeType: string; data: string } };

/** Модели Gemini, которые умеют рисовать картинки (не Imagen: у него другой запрос). Дешёвые flash раньше, новые раньше старых. */
export async function listImageModels(fetchFn: FetchFn, apiKey: string): Promise<string[]> {
  try {
    const res = await fetchFn(`${BASE}/models?pageSize=200`, { method: 'GET', headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return [];
    const j = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
    const names = (j.models ?? [])
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
      .map((m) => m.name.replace('models/', ''))
      .filter((n) => /^gemini-[\w.-]+$/.test(n) && /image/.test(n) && !/imagen|embed|tts|live|audio|robotics/.test(n));
    const ver = (n: string) => parseFloat(n.split('-')[1]!) || 0;
    return [...new Set(names)].sort((a, b) => Number(/flash/.test(b)) - Number(/flash/.test(a)) || ver(b) - ver(a) || a.localeCompare(b));
  } catch { return []; }
}

/** Просит модель нарисовать картинку. aspect: '16:9', '9:16' и т. п. */
export async function generateImage(fetchFn: FetchFn, apiKey: string, model: string, parts: ImagePart[], aspect: string): Promise<GenImage> {
  const call = async (withAspect: boolean) => {
    const generationConfig: Record<string, unknown> = { responseModalities: ['TEXT', 'IMAGE'] };
    if (withAspect) generationConfig.imageConfig = { aspectRatio: aspect };
    return fetchFn(`${BASE}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
      signal: AbortSignal.timeout(150_000),
    });
  };
  let res;
  try {
    res = await call(true);
    if (res.status === 400) res = await call(false);
  } catch (e) {
    throw new LlmError(e instanceof Error && e.name === 'TimeoutError' ? 'Gemini не нарисовал картинку за 150 с' : 'нет связи с Gemini');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { error?: { message?: string } }).error?.message?.replace(/\s+/g, ' ').slice(0, 160) ?? ''; } catch { /* без подробностей */ }
    throw new LlmError(`${explain(res.status)}${detail ? ` (${detail})` : ''}`, res.status);
  }
  const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; inlineData?: { mimeType?: string; data?: string }; inline_data?: { mime_type?: string; data?: string } }[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } };
  if (j.promptFeedback?.blockReason) throw new LlmError(`Gemini отклонил запрос (${j.promptFeedback.blockReason})`);
  const ps = j.candidates?.[0]?.content?.parts ?? [];
  for (const p of ps) {
    const d = p.inlineData ?? (p.inline_data ? { mimeType: p.inline_data.mime_type, data: p.inline_data.data } : undefined);
    if (d?.data && /^image\//.test(d.mimeType ?? '')) return { mime: d.mimeType!, data: Buffer.from(d.data, 'base64') };
  }
  const said = ps.map((p) => p.text ?? '').join(' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  throw new LlmError(`модель не вернула картинку${said ? `: ${said}` : j.candidates?.[0]?.finishReason ? ` (${j.candidates[0].finishReason})` : ''}`);
}
