import type { Db } from './db.js';
import { EMAIL_RE, type Lead } from './leads.js';
import { normalizeUrl } from './classify.js';
import { waFromPage, type WaContact } from './contact.js';
import { detectLang, htmlLangOf } from './lang.js';

/** Минимальный интерфейс загрузки страницы. В проде это обёртка над fetch с ограничением размера. */
export type PageFetchFn = (url: string, opts: { timeoutMs: number }) => Promise<{ status: number; finalUrl: string; html: string; ms: number }>;

export interface Issue { code: string; ru: string; weight: number }

export interface Analysis {
  fetchStatus: 'ok' | 'unreachable';
  score: number;
  issues: Issue[];
  facts: {
    finalUrl?: string; httpStatus?: number; https?: boolean; responseMs?: number; htmlBytes?: number;
    title?: boolean; description?: boolean; viewport?: boolean; copyrightYear?: number | null;
    oldTech?: string[]; lang?: 'lv' | 'ru' | 'en' | null; tables?: number; textLength?: number; generator?: string | null; error?: string;
  };
  emails: string[];
  wa: WaContact | null;
  regcodes: string[];
  legalForm: string | null;
}

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i;

/** Защита от обращения к внутренним адресам: ссылку на сайт нам дают сторонние данные. */
export function isPublicUrl(raw: string): boolean {
  const u = normalizeUrl(raw);
  if (!u) return false;
  const h = u.hostname.toLowerCase();
  if (PRIVATE_HOST.test(h)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false; // только имена, не IP
  return true;
}

const stripTags = (html: string) =>
  html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const decodeEmail = (s: string) => s.replace(/&#64;|&commat;|\[at\]|\(at\)/gi, '@').replace(/&#46;/g, '.');

/** Адреса из текста и mailto. Картинки и служебные адреса отбрасываем. */
export function extractEmails(html: string): string[] {
  const text = decodeEmail(html);
  const found = new Set<string>();
  for (const m of text.matchAll(/[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi)) {
    const e = m[0].toLowerCase().replace(/\.+$/, '');
    if (!EMAIL_RE.test(e)) continue;
    if (/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(e)) continue;
    if (/^(example|test|your|name|email|user|noreply|no-reply|sentry|wixpress)/.test(e) || /@(example|domain|sentry|wixpress)\./.test(e)) continue;
    found.add(e);
    if (found.size >= 5) break;
  }
  return [...found];
}

/** Регистрационные номера юрлиц Латвии (11 цифр). */
export function extractRegcodes(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![\d])((?:40|41|44|50|51|52)\d{9})(?![\d])/g)) out.add(m[1]!);
  return [...out].slice(0, 3);
}

export function detectLegalForm(text: string): string | null {
  const m = /(?:^|[\s"“«(,;])(SIA|AS|A\/S|IK|ZS|KS)\s*[«"“„]?[\p{L}\d]/u.exec(text);
  return m?.[1] ?? null;
}

export function analyzeHtml(html: string, finalUrl: string, ms: number, status: number, now = new Date()): Analysis {
  const head = html.slice(0, 200_000);
  const text = stripTags(html);
  const has = (re: RegExp) => re.test(head);
  const facts: Analysis['facts'] = {
    finalUrl, httpStatus: status, https: finalUrl.startsWith('https://'), responseMs: ms, htmlBytes: html.length,
    title: has(/<title[^>]*>\s*[^<\s][^<]*<\/title>/i),
    description: has(/<meta[^>]+name=["']description["'][^>]*content=["'][^"']{10,}/i) || has(/<meta[^>]+content=["'][^"']{10,}["'][^>]*name=["']description["']/i),
    viewport: has(/<meta[^>]+name=["']viewport["']/i),
    textLength: text.length,
    tables: (html.match(/<table[\s>]/gi) ?? []).length,
    generator: /<meta[^>]+name=["']generator["'][^>]*content=["']([^"']{1,60})/i.exec(head)?.[1] ?? null,
  };
  const years = [...text.matchAll(/(?:©|&copy;|copyright)\s*(?:\(c\)\s*)?(?:[\d]{4}\s*[-–]\s*)?((?:19|20)\d{2})/gi)].map((m) => Number(m[1]));
  facts.lang = detectLang(text, htmlLangOf(head));
  facts.copyrightYear = years.length ? Math.max(...years) : null;
  const old: string[] = [];
  if (has(/<frameset|<frame\s/i)) old.push('frameset');
  if (has(/<marquee|<blink/i)) old.push('marquee/blink');
  if (has(/<font[\s>]/i)) old.push('font-tag');
  if (has(/\.swf|<embed[^>]+flash|shockwave-flash/i)) old.push('flash');
  facts.oldTech = old;

  const issues: Issue[] = [];
  const add = (code: string, ru: string, weight: number) => issues.push({ code, ru, weight });
  if (!facts.viewport) add('no_viewport', 'Нет настройки для телефонов (нет meta viewport): сайт, скорее всего, неудобен на смартфоне', 30);
  if (!facts.https) add('no_https', 'Сайт открывается без защищённого соединения HTTPS', 20);
  const year = now.getFullYear();
  if (facts.copyrightYear && facts.copyrightYear <= year - 4) add('old_copyright', `В подвале указан © ${facts.copyrightYear}: сайт давно не обновлялся`, 20);
  else if (facts.copyrightYear && facts.copyrightYear <= year - 2) add('old_copyright', `В подвале указан © ${facts.copyrightYear}`, 10);
  if (old.length) add('old_tech', `Устаревшие приёмы вёрстки: ${old.join(', ')}`, 25);
  if ((facts.tables ?? 0) >= 6 && !facts.viewport) add('table_layout', 'Похоже на табличную вёрстку', 10);
  if (!facts.title) add('no_title', 'Нет заголовка страницы (title)', 5);
  if (!facts.description) add('no_description', 'Нет описания для поисковиков (meta description)', 5);
  if (ms > 3000) add('slow', `Главная страница отвечает медленно (${(ms / 1000).toFixed(1)} с)`, 10);
  if (text.length < 300) add('thin_content', 'На главной почти нет текста', 10);
  if (status >= 400) add('http_error', `Главная страница отвечает ошибкой ${status}`, 60);

  const score = Math.min(100, issues.reduce((s, i) => s + i.weight, 0));
  const emails = extractEmails(html);
  const regcodes = extractRegcodes(text);
  return { fetchStatus: 'ok', score, issues, facts, emails, wa: waFromPage(html), regcodes, legalForm: detectLegalForm(text) };
}

export function unreachable(error: string): Analysis {
  return {
    fetchStatus: 'unreachable', score: 80,
    issues: [{ code: 'unreachable', ru: `Сайт не открылся при проверке (${error})`, weight: 80 }],
    facts: { error }, emails: [], wa: null, regcodes: [], legalForm: null,
  };
}

const friendly = (e: unknown): string => {
  if (!(e instanceof Error)) return 'ошибка';
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'нет ответа за 15 с';
  const c = (e as { cause?: { code?: string } }).cause?.code;
  if (c === 'ENOTFOUND') return 'домен не найден';
  if (c && /CERT|SSL|TLS/.test(c)) return 'проблема с сертификатом HTTPS';
  return c ?? e.message.slice(0, 60);
};

const CONTACT_LINK = /href=["']([^"'#]*(?:kontakt|contact|par-mums|about|sazinies|rekviz)[^"']*)["']/gi;

/** Главная + одна страница контактов (для адреса почты). Только публичные адреса, один запрос в несколько секунд. */
export async function analyzeSite(url: string, pageFetch: PageFetchFn, now = new Date()): Promise<Analysis> {
  if (!isPublicUrl(url)) return unreachable('недопустимый адрес');
  let first;
  try {
    first = await pageFetch(url, { timeoutMs: 15_000 });
  } catch (e) {
    // Одна повторная попытка: единичный сбой сети не должен делать сайт «мёртвым».
    try { first = await pageFetch(url, { timeoutMs: 20_000 }); } catch (e2) { return unreachable(friendly(e2 ?? e)); }
  }
  const a = analyzeHtml(first.html, first.finalUrl, first.ms, first.status, now);
  if (a.emails.length === 0 || a.regcodes.length === 0 || !a.wa) {
    const base = normalizeUrl(first.finalUrl);
    const link = base && [...first.html.matchAll(CONTACT_LINK)].map((m) => m[1]!).find((h) => { try { return new URL(h, base).host === base.host; } catch { return false; } });
    if (link && base) {
      try {
        const second = await pageFetch(new URL(link, base).toString(), { timeoutMs: 15_000 });
        const extra = analyzeHtml(second.html, second.finalUrl, second.ms, second.status, now);
        a.emails = [...new Set([...a.emails, ...extra.emails])].slice(0, 5);
        a.regcodes = [...new Set([...a.regcodes, ...extra.regcodes])].slice(0, 3);
        if (!a.wa || (a.wa.basis === 'mobile' && extra.wa?.basis === 'link')) a.wa = extra.wa ?? a.wa;
        a.legalForm ??= extra.legalForm;
      } catch { /* контактная страница не обязательна */ }
    }
  }
  return a;
}

/** Адрес на домене компании предпочтительнее почтовых сервисов: письмо уходит организации, а не частному лицу. */
export function pickEmail(emails: string[], siteHost: string | null): string | null {
  const dom = siteHost?.replace(/^www\./, '').toLowerCase();
  const own = emails.filter((e) => dom && e.endsWith(`@${dom}`));
  const role = (e: string) => /^(info|hello|hi|kontakti|contact|sazinies|pasts|office|birojs|sales|pardosana|reception|admin|mail)@/.test(e) ? 0 : 1;
  return [...own].sort((a, b) => role(a) - role(b))[0] ?? null;
}

export function saveAnalysis(db: Db, leadId: number, a: Analysis, now = new Date()): void {
  db.prepare(
    `INSERT INTO lead_analysis (lead_id, analyzed_at, fetch_status, score, facts, issues) VALUES (?,?,?,?,?,?)
     ON CONFLICT(lead_id) DO UPDATE SET analyzed_at=excluded.analyzed_at, fetch_status=excluded.fetch_status, score=excluded.score, facts=excluded.facts, issues=excluded.issues`,
  ).run(leadId, now.toISOString(), a.fetchStatus, a.score, JSON.stringify(a.facts), JSON.stringify(a.issues));
}

export interface StoredAnalysis { lead_id: number; analyzed_at: string; fetch_status: 'ok' | 'unreachable'; score: number; facts: Analysis['facts']; issues: Issue[] }

export function getAnalysis(db: Db, leadId: number): StoredAnalysis | undefined {
  const r = db.prepare('SELECT * FROM lead_analysis WHERE lead_id = ?').get(leadId) as (Omit<StoredAnalysis, 'facts' | 'issues'> & { facts: string; issues: string }) | undefined;
  return r ? { ...r, facts: JSON.parse(r.facts), issues: JSON.parse(r.issues) } : undefined;
}

/** Лиды с настоящим сайтом, ещё не проанализированные. Google-строки без сохранённого сайта пропускаются (так требует политика данных). */
export function pendingAnalysis(db: Db, limit: number): Lead[] {
  return db.prepare(
    `SELECT l.* FROM leads l LEFT JOIN lead_analysis a ON a.lead_id = l.id
     WHERE l.web_state = 'site' AND l.website IS NOT NULL AND a.lead_id IS NULL AND l.status = 'new'
     ORDER BY l.id LIMIT ?`,
  ).all(limit) as Lead[];
}
