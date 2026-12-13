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

/** Подбор актуальной flash-модели, если выбранная недоступна. */
export async function pickFlashModel(fetchFn: FetchFn, apiKey: string): Promise<string | null> {
  const res = await fetchFn(`${BASE}/models?pageSize=200`, { method: 'GET', headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return null;
  const j = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
  const ok = (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /^models\/gemini-[\d.]+-flash$/.test(m.name))
    .map((m) => m.name.replace('models/', ''))
    .sort((a, b) => parseFloat(b.split('-')[1]!) - parseFloat(a.split('-')[1]!));
  return ok[0] ?? null;
}

/** Один запрос к Gemini. Ключ идёт в заголовке, не в адресе. Ответ ждём как JSON. */
export async function generateJson(fetchFn: FetchFn, apiKey: string, model: string, prompt: string): Promise<unknown> {
  let res;
  try {
    res = await fetchFn(`${BASE}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.7, maxOutputTokens: 1500 } }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    throw new LlmError(e instanceof Error && e.name === 'TimeoutError' ? 'Gemini не ответил за 45 с' : 'нет связи с Gemini');
  }
  if (!res.ok) throw new LlmError(explain(res.status), res.status);
  const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new LlmError('Gemini вернул ответ не в том формате, попробуйте ещё раз');
  }
}
