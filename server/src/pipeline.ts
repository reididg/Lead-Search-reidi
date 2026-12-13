import type { Db } from './db.js';
import type { AppSettings } from './settings.js';
import { analyzeSite, getAnalysis, pendingAnalysis, pickEmail, saveAnalysis, type Analysis, type PageFetchFn } from './analyze.js';
import { checkLegal, type LegalResult } from './legal.js';
import { getLead, setEmail, setLegal, type Lead } from './leads.js';
import { normalizeUrl } from './classify.js';
import type { FetchFn } from './sources/types.js';

export interface PipelineDeps { db: Db; pageFetch: PageFetchFn; fetch: FetchFn; settings: () => AppSettings; now?: () => Date }

/** Проверка юрлица, если ещё не проверяли. Подтверждённые вами и найденные в реестре статусы не перезаписываются. */
export async function ensureLegal(d: PipelineDeps, lead: Lead, regcodes: string[] = []): Promise<LegalResult | null> {
  if (lead.legal_state === 'entity' || lead.legal_state === 'confirmed' || lead.legal_state === 'not_entity') return null;
  if (!lead.name && regcodes.length === 0) return null; // название Google не хранится: без него и без номера сверять нечего
  const r = await checkLegal(d.fetch, lead, regcodes);
  if (r.state !== 'unknown') setLegal(d.db, lead.id, r.state, r.legalName, r.regcode);
  return r;
}

export interface AnalyzeOutcome { lead: Lead; analysis: Analysis }

/** Анализ одного лида: сайт, почта, юрлицо. Результат сохраняется в базе. */
export async function analyzeLead(d: PipelineDeps, lead: Lead): Promise<AnalyzeOutcome | null> {
  if (!lead.website || lead.web_state !== 'site') return null;
  const a = await analyzeSite(lead.website, d.pageFetch, d.now?.());
  saveAnalysis(d.db, lead.id, a, d.now?.());
  if (!lead.email) {
    const host = normalizeUrl(lead.website)?.hostname ?? null;
    const email = pickEmail(a.emails, host);
    if (email) setEmail(d.db, lead.id, email);
  }
  // Контакты со страницы сайта дополняют карточку, но не затирают то, что было в карте.
  if (a.wa && (lead.wa_basis === null || (lead.wa_basis === 'mobile' && a.wa.basis === 'link'))) {
    d.db.prepare('UPDATE leads SET whatsapp = ?, wa_basis = ? WHERE id = ?').run(a.wa.number, a.wa.basis, lead.id);
  }
  await ensureLegal(d, getLead(d.db, lead.id)!, a.regcodes);
  return { lead: getLead(d.db, lead.id)!, analysis: a };
}

/** Порция непроверенных сайтов. Сайты обходим последовательно и не часто, чтобы не нагружать чужие серверы. */
export async function analyzeBatch(d: PipelineDeps, limit: number, onResult: (o: AnalyzeOutcome) => Promise<void>): Promise<number> {
  let n = 0;
  for (const lead of pendingAnalysis(d.db, limit)) {
    try {
      const out = await analyzeLead(d, lead);
      if (out) { n++; await onResult(out); }
    } catch (e) {
      // Сбой одного сайта не должен останавливать остальные: помечаем как «не открылся».
      const msg = e instanceof Error ? e.message.slice(0, 60) : 'ошибка';
      saveAnalysis(d.db, lead.id, { fetchStatus: 'unreachable', score: 0, issues: [], facts: { error: msg }, emails: [], wa: null, regcodes: [], legalForm: null }, d.now?.());
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return n;
}

export { getAnalysis };
