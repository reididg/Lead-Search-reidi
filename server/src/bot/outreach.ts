import type { BotCtx, Reply } from './core.js';
import { esc } from './format.js';
import { BudgetExceeded } from '../budget.js';
import { fetchGoogleDetails } from '../sources/google.js';
import { EMAIL_RE, getLead, setEmail, setLegal, setStatus, type Lead } from '../leads.js';
import { getAnalysis } from '../analyze.js';
import { analyzeLead, ensureLegal, type PipelineDeps } from '../pipeline.js';
import { editLetter, generateLetter, hasBadDash, latestLetter, markDraft, type Lang, type Letter } from '../letters.js';
import { LlmError } from '../llm.js';
import { LEGAL_LABEL, mayEmail } from '../legal.js';
import { saveDraft } from '../mail.js';
import { leadText, viewFromLead } from './format.js';

const LANGS: Lang[] = ['lv', 'ru', 'en'];
const pipe = (c: BotCtx): PipelineDeps => ({ db: c.db, pageFetch: c.pageFetch, fetch: c.fetch, settings: c.settings });
const idOf = (s?: string) => (s && /^\d+$/.test(s) ? Number(s) : null);

export const noLead: Reply[] = [{ text: 'Такого лида нет.' }];

/** Название лида из Google в базе не хранится: для письма берём его живым запросом и в базу не пишем. */
async function withName(c: BotCtx, l: Lead): Promise<Lead | string> {
  if (l.name || !l.google_place_id) return l;
  const key = c.secrets.get('google_places_key');
  if (!key) return 'Название этого бизнеса хранится только в Google. Добавьте ключ Google Places (/key places), чтобы подгрузить его для письма.';
  try {
    c.budget.reserve('places_details_enterprise');
    const d = await fetchGoogleDetails(l.google_place_id, { fetch: c.fetch, apiKey: key });
    return { ...l, name: d.name };
  } catch (e) {
    return `Не удалось подгрузить данные Google (${e instanceof BudgetExceeded ? e.reason : e instanceof Error ? e.message : 'ошибка'}).`;
  }
}

export function letterButtons(id: number, drafted: boolean) {
  const rows = [
    [{ text: drafted ? 'Черновик создан' : 'Создать черновик в Gmail', data: `lead:draft:${id}` }],
    [{ text: 'LV', data: `lead:letter:${id}:lv` }, { text: 'RU', data: `lead:letter:${id}:ru` }, { text: 'EN', data: `lead:letter:${id}:en` }],
  ];
  if (drafted) rows.push([{ text: 'Отправлено', data: `lead:st:${id}:sent` }, { text: 'Ответили', data: `lead:st:${id}:replied` }, { text: 'Отказ', data: `lead:st:${id}:declined` }]);
  return rows;
}

function notes(c: BotCtx, l: Lead): string[] {
  const out: string[] = [];
  if (!l.email) out.push('Почту не нашёл. Укажите её: /email ' + l.id + ' адрес@компания.lv, или отправьте письмо другим способом (форма, соцсеть).');
  if (!mayEmail(l.legal_state)) {
    out.push(l.legal_state === 'not_entity'
      ? 'Это не юрлицо: по закону писать без согласия нельзя, черновик не создам.'
      : `Юрлицо не подтверждено. Если это SIA или AS, подтвердите: /legal ${l.id} yes`);
  }
  if (!c.settings().portfolioUrl) out.push('Ссылка на портфолио не задана: /set portfolio https://...');
  return out;
}

export function letterPreview(c: BotCtx, l: Lead, letter: Letter): Reply {
  const lines = [
    `<b>Письмо для №${l.id}${l.name ? `, ${esc(l.name)}` : ''}</b> (${letter.lang.toUpperCase()})`,
    `Кому: ${l.email ? esc(l.email) : 'адрес не найден'} · ${esc(LEGAL_LABEL[l.legal_state])}`,
    '',
    `<b>Тема:</b> ${esc(letter.subject)}`,
    '',
    esc(letter.body),
    '',
    `<i>Править: /subject ${l.id} текст, /body ${l.id} текст. Письмо уходит только после того, как вы сами откроете черновик в Gmail и нажмёте «Отправить».</i>`,
    ...notes(c, l).map((n) => `⚠ ${esc(n)}`),
  ];
  return { text: lines.join('\n'), buttons: letterButtons(l.id, !!letter.draft_at) };
}

export async function makeLetter(c: BotCtx, id: number, langArg?: string): Promise<Reply[]> {
  let lead = getLead(c.db, id);
  if (!lead) return noLead;
  if (lead.status === 'declined') return [{ text: `№${id}: компания отказалась, больше ей ничего не предлагаем.` }];
  const apiKey = c.secrets.has('gemini_api_key') ? c.secrets.get('gemini_api_key') : undefined;
  if (!apiKey) return [{ text: 'Для писем нужен ключ Gemini: /key gemini ВАШ_КЛЮЧ' }];
  const lang = (langArg && LANGS.includes(langArg as Lang) ? langArg : c.settings().defaultLanguage) as Lang;

  if (lead.web_state === 'site' && !getAnalysis(c.db, id)) {
    const out = await analyzeLead(pipe(c), lead).catch(() => null);
    if (out) lead = out.lead;
  } else {
    await ensureLegal(pipe(c), lead).catch(() => null);
    lead = getLead(c.db, id)!;
  }
  const named = await withName(c, lead);
  if (typeof named === 'string') return [{ text: named }];
  try {
    const letter = await generateLetter(
      { db: c.db, fetch: c.fetch, apiKey, settings: c.settings, saveModel: (m) => { c.update({ geminiModel: m }); } },
      named, getAnalysis(c.db, id), lang,
    );
    return [letterPreview(c, named, letter)];
  } catch (e) {
    return [{ text: `Не получилось составить письмо: ${esc(e instanceof LlmError || e instanceof Error ? e.message : 'ошибка')}` }];
  }
}

export async function makeDraft(c: BotCtx, id: number): Promise<Reply[]> {
  const lead = getLead(c.db, id);
  if (!lead) return [{ toast: 'Лид не найден' }];
  const letter = latestLetter(c.db, id);
  if (!letter) return [{ toast: 'Сначала составьте письмо' }];
  if (lead.status === 'declined') return [{ toast: 'Компания отказалась' }];
  if (letter.draft_at) return [{ toast: 'Черновик уже создан, проверьте Gmail' }];
  if (!lead.email) return [{ text: `№${id}: нет адреса почты. Укажите: /email ${id} адрес@компания.lv` }];
  if (!mayEmail(lead.legal_state)) {
    return [{ text: lead.legal_state === 'not_entity'
      ? `№${id}: это не юрлицо. Холодные письма физлицам без согласия запрещены, черновик не создан.`
      : `№${id}: юрлицо не подтверждено, черновик не создан. Если уверены, что это SIA или AS: /legal ${id} yes` }];
  }
  if (hasBadDash(letter.subject) || hasBadDash(letter.body.replace(/https?:\/\/\S+/g, ''))) return [{ text: 'В письме есть длинное или среднее тире, уберите его: /body или /subject.' }];
  if (!c.secrets.has('gmail_address') || !c.secrets.has('gmail_app_password')) return [{ text: 'Для черновиков нужен Gmail: /key gmail имя@gmail.com и /key gmailpass ПАРОЛЬ (см. /setup).' }];
  const user = c.secrets.get('gmail_address')!;
  try {
    await saveDraft(user, c.secrets.get('gmail_app_password')!, {
      from: `${c.settings().senderName} <${user}>`, to: lead.email, subject: letter.subject, body: letter.body,
    }, c.imap);
  } catch (e) {
    return [{ text: `Черновик не создан. ${esc(e instanceof Error ? e.message : 'Ошибка')}` }];
  }
  markDraft(c.db, letter.id);
  setStatus(c.db, id, 'draft');
  return [{ toast: 'Черновик создан' }, { text: `Черновик для №${id} лежит в Gmail, раздел «Черновики». Проверьте письмо и отправьте сами. Потом отметьте результат:`, buttons: letterButtons(id, true).slice(2) }];
}

export function statusCb(c: BotCtx, id: number, st?: string): Reply[] {
  if (st !== 'sent' && st !== 'replied' && st !== 'declined') return [{ toast: 'Неизвестный статус' }];
  if (!setStatus(c.db, id, st)) return [{ toast: 'Лид не найден' }];
  return [{ toast: st === 'declined' ? 'Отказ записан, больше не предложу' : st === 'sent' ? 'Отмечено: отправлено' : 'Отмечено: ответили', clearButtons: true }];
}

export async function analyzeCmd(c: BotCtx, arg: string, showLead: (l: Lead) => Promise<Reply>): Promise<Reply[]> {
  const id = idOf(arg);
  if (id === null) return [{ text: 'Формат: /analyze НОМЕР' }];
  const lead = getLead(c.db, id);
  if (!lead) return noLead;
  if (lead.web_state !== 'site' || !lead.website) return [{ text: `№${id}: сайта нет (или он хранится только в Google), анализировать нечего.` }];
  const out = await analyzeLead(pipe(c), lead).catch((e) => e as Error);
  if (out instanceof Error || !out) return [{ text: `Не удалось проверить сайт: ${esc(out instanceof Error ? out.message : 'ошибка')}` }];
  return [await showLead(out.lead)];
}

export function legalCmd(c: BotCtx, arg: string): Reply[] {
  const m = /^(\d+)\s+(yes|no|да|нет)$/i.exec(arg);
  if (!m) return [{ text: 'Формат: /legal НОМЕР yes (это SIA/AS, подтверждаю) или /legal НОМЕР no (физлицо или ИП)' }];
  const id = Number(m[1]);
  const yes = /^(yes|да)$/i.test(m[2]!);
  if (!setLegal(c.db, id, yes ? 'confirmed' : 'not_entity')) return noLead;
  return [{ text: yes ? `№${id}: отмечено как юрлицо (вы подтвердили). Ответственность за проверку на вас.` : `№${id}: отмечено как не юрлицо, письмо не создаётся.` }];
}

export function emailCmd(c: BotCtx, arg: string): Reply[] {
  const m = /^(\d+)\s+(\S+)$/.exec(arg);
  if (!m) return [{ text: 'Формат: /email НОМЕР адрес@компания.lv (или /email НОМЕР clear)' }];
  const id = Number(m[1]);
  if (/^(clear|удалить)$/i.test(m[2]!)) return setEmail(c.db, id, null) ? [{ text: `№${id}: адрес удалён.` }] : noLead;
  if (!EMAIL_RE.test(m[2]!)) return [{ text: 'Адрес выглядит неправильно.' }];
  return setEmail(c.db, id, m[2]!.toLowerCase()) ? [{ text: `№${id}: адрес сохранён.` }] : noLead;
}

export function editCmd(c: BotCtx, kind: 'subject' | 'body', arg: string): Reply[] {
  const m = /^(\d+)\s+([\s\S]+)$/.exec(arg);
  if (!m) return [{ text: `Формат: /${kind} НОМЕР новый текст` }];
  const id = Number(m[1]);
  const lead = getLead(c.db, id), letter = latestLetter(c.db, id);
  if (!lead || !letter) return [{ text: 'Сначала составьте письмо: /letter НОМЕР' }];
  editLetter(c.db, letter.id, { [kind]: m[2]!.trim() });
  return [letterPreview(c, lead, latestLetter(c.db, id)!)];
}

export const cardText = (c: BotCtx, l: Lead) => leadText(l, viewFromLead(l), getAnalysis(c.db, l.id));
