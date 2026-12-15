import type { Db } from './db.js';
import type { AppSettings } from './settings.js';
import { BudgetExceeded, type BudgetGuard } from './budget.js';
import { ingest, isContactable, markNotified, getLead, type Lead } from './leads.js';
import { searchOsm } from './sources/osm.js';
import { searchGooglePage, checkOpenNow } from './sources/google.js';
import { type Candidate, type FetchFn, SourceError } from './sources/types.js';

export interface SearchDeps {
  db: Db;
  fetch: FetchFn;
  settings: () => AppSettings;
  budget: BudgetGuard;
  googleKey: () => string | undefined;
  /** Показ нового лида пользователю. name и source берутся из текущего ответа источника, а не из БД. */
  notify: (lead: Lead, live: { name: string; source: 'osm' | 'google' }) => Promise<void>;
  /** Сообщение о проблеме, например исчерпанном бюджете. Каждая причина отправляется не чаще раза в сутки. */
  warn: (text: string) => Promise<void>;
  now?: () => Date;
  osmEndpoints?: string[];
}

export interface SearchReport { closed?: number; scans: number; created: number; merged: number; duplicates: number; warnings: string[]; noContact?: number; notified?: number }

/** force: ручной повторный поиск. Игнорирует срок «не чаще раза в N дней», дубли при этом не добавляются, находятся только новые и упущенные лиды. */
export interface SearchOpts { force?: boolean }

const DAY = 86_400_000;

function dueTargets(deps: SearchDeps, source: 'osm' | 'google', limit: number, force = false) {
  const now = (deps.now?.() ?? new Date()).getTime();
  const days = source === 'osm' ? deps.settings().search.rescanDaysOsm : deps.settings().search.rescanDaysGoogle;
  const rows = deps.db
    .prepare(
      `SELECT t.city, t.category, s.last_run_at FROM search_targets t
       LEFT JOIN scans s ON s.city = t.city AND s.category = t.category AND s.source = ?
       WHERE t.enabled = 1 ORDER BY s.last_run_at IS NOT NULL, s.last_run_at`,
    )
    .all(source) as { city: string; category: string; last_run_at: string | null }[];
  return rows.filter((r) => force || !r.last_run_at || now - new Date(r.last_run_at).getTime() >= days * DAY).slice(0, limit);
}

function recordScan(deps: SearchDeps, city: string, category: string, source: string, status: string, count: number) {
  deps.db
    .prepare(
      `INSERT INTO scans (city, category, source, last_run_at, last_status, last_count) VALUES (?,?,?,?,?,?)
       ON CONFLICT(city, category, source) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = excluded.last_status, last_count = excluded.last_count`,
    )
    .run(city, category, source, (deps.now?.() ?? new Date()).toISOString(), status, count);
}

/** true только если Google однозначно сообщил, что место закрыто. Нет ключа, лимит или ошибка: не мешаем, лид показывается. */
async function googleSaysClosed(deps: SearchDeps, c: Candidate): Promise<boolean> {
  const key = deps.googleKey();
  if (!key || !deps.settings().search.googleEnabled) return false;
  try {
    deps.budget.reserve('places_text_pro');
    return (await checkOpenNow({ name: c.name, city: c.city }, { fetch: deps.fetch, apiKey: key })) === 'closed';
  } catch {
    return false;
  }
}

async function handleCandidates(deps: SearchDeps, list: Candidate[], rep: SearchReport) {
  for (const c of list) {
    const r = ingest(deps.db, c, deps.now?.());
    if (r.action === 'merged') rep.merged++;
    else if (r.action === 'duplicate') rep.duplicates++;
    else rep.created++;
    const lead = getLead(deps.db, r.id);
    if (!lead) continue;
    if (!isContactable(lead)) { if (r.action === 'created') rep.noContact = (rep.noContact ?? 0) + 1; continue; }
    // Показываем только настоящие лиды (нет сайта / соцсеть) с контактом. Сайты ждут анализа. Дубль тоже показываем, если контакт появился позже.
    if (lead.web_state !== 'site' && lead.status === 'new' && !lead.notified_at) {
      // Данные OSM бывают старыми: перед показом сверяем со статусом в Google Maps (если есть ключ). Закрытое не показываем.
      if (c.source === 'osm' && (await googleSaysClosed(deps, c))) {
        deps.db.prepare("UPDATE leads SET status = 'dismissed', updated_at = ? WHERE id = ?").run((deps.now?.() ?? new Date()).toISOString(), r.id);
        rep.closed = (rep.closed ?? 0) + 1;
        continue;
      }
      await deps.notify(lead, { name: c.name, source: c.source });
      markNotified(deps.db, r.id, deps.now?.());
      rep.notified = (rep.notified ?? 0) + 1;
    }
  }
}

export async function runSearch(deps: SearchDeps, opts: SearchOpts = {}): Promise<SearchReport> {
  const s = deps.settings();
  const rep: SearchReport = { scans: 0, created: 0, merged: 0, duplicates: 0, warnings: [], notified: 0 };

  if (s.search.osmEnabled) {
    for (const t of dueTargets(deps, 'osm', opts.force ? 50 : s.search.targetsPerRun, opts.force)) {
      try {
        deps.budget.reserve('osm_overpass');
      } catch (e) {
        if (e instanceof BudgetExceeded) { rep.warnings.push(e.reason); break; }
        throw e;
      }
      try {
        const list = await searchOsm({ city: t.city, category: t.category }, { fetch: deps.fetch, endpoints: deps.osmEndpoints });
        await handleCandidates(deps, list, rep);
        recordScan(deps, t.city, t.category, 'osm', 'ok', list.length);
        rep.scans++;
      } catch (e) {
        recordScan(deps, t.city, t.category, 'osm', 'error', 0);
        const w = `OpenStreetMap, ${t.city}: ${e instanceof Error ? e.message : String(e)}`;
        if (!rep.warnings.includes(w)) rep.warnings.push(w);
      }
    }
  }

  const key = deps.googleKey();
  if (s.search.googleEnabled && key) {
    outer: for (const t of dueTargets(deps, 'google', s.search.targetsPerRun, opts.force)) {
      let token: string | undefined;
      let total = 0;
      try {
        for (let page = 0; page < s.search.googleMaxPages; page++) {
          deps.budget.reserve('places_text_enterprise');
          const r = await searchGooglePage({ city: t.city, category: t.category, pageToken: token }, { fetch: deps.fetch, apiKey: key });
          total += r.candidates.length;
          await handleCandidates(deps, r.candidates, rep);
          token = r.nextPageToken;
          if (!token) break;
        }
        recordScan(deps, t.city, t.category, 'google', 'ok', total);
        rep.scans++;
      } catch (e) {
        if (e instanceof BudgetExceeded) { rep.warnings.push(e.reason); break outer; }
        recordScan(deps, t.city, t.category, 'google', 'error', total);
        rep.warnings.push(`Google, ${t.city}: ${e instanceof SourceError || e instanceof Error ? e.message : String(e)}`);
        if (e instanceof SourceError && (e.status === 403 || e.status === 429)) break outer;
      }
    }
  }
  return rep;
}
