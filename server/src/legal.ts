import { normalizeName } from './classify.js';
import type { FetchFn } from './sources/types.js';
import type { Lead, LegalState } from './leads.js';

/** Открытые данные Регистра предприятий Латвии (data.gov.lv, набор «Uzņēmumu reģistra atvērtie dati»). */
const RESOURCE = '25e80bf3-f107-4ab4-89ef-251b5b9374e9';
const API = 'https://data.gov.lv/dati/lv/api/3/action/datastore_search';

/** Формы, которым можно писать как юрлицам. IK (индивидуальный коммерсант) — это физлицо, ему нельзя. */
const LEGAL_ENTITY_TYPES = new Set(['SIA', 'AS', 'KS', 'PS']);

interface RegRecord { name: string; name_in_quotes: string | null; without_quotes: string | null; type: string; regcode: number; terminated: string | null; city?: string | null }

export interface LegalResult { state: LegalState; legalName?: string; regcode?: string; reason: string }

async function query(fetchFn: FetchFn, params: Record<string, string>): Promise<RegRecord[]> {
  const url = `${API}?${new URLSearchParams({ resource_id: RESOURCE, limit: '20', ...params })}`;
  const res = await fetchFn(url, { method: 'GET', headers: { 'user-agent': 'LeadHunter/0.1 (personal lead research tool)' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Реестр предприятий ответил ${res.status}`);
  const j = (await res.json()) as { success?: boolean; result?: { records?: RegRecord[] } };
  if (!j.success) throw new Error('Реестр предприятий вернул ошибку');
  return j.result?.records ?? [];
}

function judge(r: RegRecord, via: string): LegalResult {
  const code = String(r.regcode);
  if (r.terminated) return { state: 'not_entity', legalName: r.name, regcode: code, reason: `${r.name}: в реестре отмечена как прекратившая деятельность` };
  if (LEGAL_ENTITY_TYPES.has(r.type)) return { state: 'entity', legalName: r.name, regcode: code, reason: `${r.name} (${r.type}), найдено ${via}` };
  return { state: 'not_entity', legalName: r.name, regcode: code, reason: `${r.name}: форма ${r.type}, это не юрлицо для рассылки` };
}

/**
 * Проверка по открытому реестру: сначала по регистрационному номеру, указанному на сайте (надёжно),
 * затем по точному совпадению названия. Неоднозначный результат — «не подтверждено».
 */
export async function checkLegal(fetchFn: FetchFn, lead: Pick<Lead, 'name' | 'city'>, regcodes: string[]): Promise<LegalResult> {
  try {
    for (const code of regcodes) {
      const recs = await query(fetchFn, { filters: JSON.stringify({ regcode: Number(code) }) });
      if (recs[0]) return judge(recs[0], 'по регистрационному номеру с сайта');
    }
    if (lead.name) {
      const want = normalizeName(lead.name);
      if (want.length >= 3) {
        const recs = await query(fetchFn, { q: lead.name.replace(/["“”«»]/g, ' ').trim() });
        const same = recs.filter((r) => [r.name_in_quotes, r.without_quotes, r.name].some((n) => n && normalizeName(n) === want) && !r.terminated);
        const entities = same.filter((r) => LEGAL_ENTITY_TYPES.has(r.type));
        if (entities.length === 1) return judge(entities[0]!, 'по точному названию');
        if (entities.length > 1) return { state: 'unknown', reason: `Нашлось несколько компаний с названием «${lead.name}», не могу выбрать` };
        if (same.length) return judge(same[0]!, 'по точному названию');
      }
    }
    return { state: 'unknown', reason: 'В реестре не нашёл. Если уверены, что это SIA или AS, подтвердите: /legal НОМЕР yes' };
  } catch (e) {
    return { state: 'unknown', reason: `Реестр недоступен (${e instanceof Error ? e.message : 'ошибка'})` };
  }
}

export const LEGAL_LABEL: Record<LegalState, string> = {
  unknown: 'юрлицо не подтверждено',
  entity: 'юрлицо (по реестру)',
  not_entity: 'не юрлицо, письмо нельзя',
  confirmed: 'юрлицо (подтверждено вами)',
};

/** Письмо можно создавать только юрлицу: по реестру или по вашему подтверждению. */
export const mayEmail = (s: LegalState) => s === 'entity' || s === 'confirmed';
