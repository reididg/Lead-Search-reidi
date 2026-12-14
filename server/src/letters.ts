import type { Db } from './db.js';
import type { AppSettings } from './settings.js';
import type { Lead } from './leads.js';
import type { StoredAnalysis } from './analyze.js';
import { categoryByKey } from './categories.js';
import { generateJson, LlmError, listFlashModels, pickFlashModel } from './llm.js';
import type { FetchFn } from './sources/types.js';

export type Lang = 'lv' | 'ru' | 'en';
export type Channel = 'email' | 'wa' | 'email_re' | 'wa_re';
export interface Letter { id: number; lead_id: number; lang: Lang; subject: string; body: string; created_at: string; draft_at: string | null; channel: Channel }

const LANG_NAME: Record<Lang, string> = { lv: 'Latvian', ru: 'Russian', en: 'English' };
const SIGNOFF: Record<Lang, string> = { lv: 'Ar cieņu,', ru: 'С уважением,', en: 'Best regards,' };
const PORTFOLIO: Record<Lang, string> = { lv: 'Darbu piemēri', ru: 'Примеры работ', en: 'Portfolio' };
const OPT_OUT: Record<Lang, string> = {
  lv: 'Ja šādi piedāvājumi jūs neinteresē, atbildiet uz šo e-pastu ar vārdu «Atteikties», un es jūs vairs netraucēšu.',
  ru: 'Если такие предложения вам неинтересны, ответьте на это письмо словом «Отказаться», и я больше не побеспокою вас.',
  en: 'If you prefer not to receive such offers, just reply with “Unsubscribe” and I will not contact you again.',
};

/** Длинные и средние тире в письмах запрещены. Заменяем на запятую, а дефис внутри слов не трогаем. */
export function stripDashes(s: string): string {
  return s
    .replace(/[ \t]*[—–―‒−][ \t]*/g, ', ')
    .replace(/(?<=\S)[ \t]+-[ \t]+(?=\S)/g, ', ')
    .replace(/^[ \t]*[-•*][ \t]+/gm, '')
    .replace(/,\s*,/g, ',')
    .replace(/[ \t]+,/g, ',')
    .replace(/,\s*([.!?])/g, '$1');
}

export const hasBadDash = (s: string) => /[—–―‒−]/.test(s) || /\s-\s/.test(s);

const FACT_EN: Record<string, string> = {
  no_viewport: 'The website does not seem to be adapted for mobile phones (no viewport setting).',
  no_https: 'The website opens without a secure HTTPS connection.',
  old_tech: 'The page uses outdated markup techniques.',
  table_layout: 'The page layout looks table-based and dated.',
  slow: 'The home page loads slowly.',
  thin_content: 'The home page has very little text.',
  http_error: 'The home page returned an error when checked.',
  unreachable: 'The website did not open when I checked it.',
  no_description: 'The page has no description for search engines.',
};

/** Только проверенные факты. Всё, чего здесь нет, в письмо попасть не должно. */
export function factsForPrompt(lead: Lead, analysis?: StoredAnalysis): string[] {
  const out: string[] = [];
  if (lead.web_state === 'none') out.push('I could not find a website for this business in public sources.');
  else if (lead.web_state === 'social') {
    let host = 'a social network page';
    try { host = new URL(lead.website ?? '').hostname.replace(/^www\./, ''); } catch { /* оставляем общий текст */ }
    out.push(`The business seems to present itself through ${host} instead of its own website.`);
  } else if (analysis) {
    for (const i of analysis.issues) {
      if (i.code === 'old_copyright') out.push(`The footer says © ${analysis.facts.copyrightYear}, so the site looks not updated for a long time.`);
      else if (FACT_EN[i.code]) out.push(FACT_EN[i.code]!);
    }
  }
  return out.slice(0, 4);
}


/** Общие правила «живого» продающего тона для всех первых сообщений. */
const HUMAN_STYLE = [
  'Voice: a real person writing to a neighbour business, not a company sending a template. Warm, confident, a little informal, but polite. Confident, not pushy.',
  'Write the way a native speaker texts: natural everyday phrasing, short sentences, nothing translated word for word from English. If a phrase sounds stiff or bureaucratic, say it simpler.',
  'Forbidden cold phrases: "I would like to offer you my services", "I noticed that you do not have", "publicly you have no website", "at your convenience", "best offer", "cooperation", "services".',
  'Never start with the business name as a greeting (wrong: "Hello, Brokastnica!"). Greet simply ("Labdien!", "Здравствуйте!", "Hi!") and mention the business name inside a sentence, only if it sounds natural.',
  'The message must SELL the idea of a website and make them want a reply. Do not only describe what you saw. Structure: (1) one short hook from the verified facts, (2) what a professional website would give THEM, (3) one concrete thing you would build for this exact kind of business, (4) an easy next step.',
  'Benefits to use (pick two, phrase them naturally, they are general truths, not claims about this business): new customers who search on Google find them, a first impression of a professional business people trust, standing out from competitors, their own place that they control instead of depending on social networks, easy contact or booking in one tap, the menu, prices or portfolio shown beautifully.',
  'Concrete thing for this kind of business: for example for a cafe a stylish menu with photos and a reservation button, for a salon services, prices and online booking, for a shop the products and a clear route to buy. Choose by the Business line.',
  'Never invent numbers, statistics, percentages, guarantees, prices, deadlines, discounts or facts about the business. The ONE offer you make, and it is real, is exactly this: you will make a concept (a design mockup of their website) for free, and only if they like it you will discuss the details and the price. Never promise anything else for free, never name a price. Never say they are losing money or customers. Do not judge the business.',
  'Next step: the free concept is the hook and MUST be in the message, in your own natural words: you will make a concept for them for free, and if they like it, you will discuss the details and the price together. Make clear there is no obligation. Then one short question, easy to answer yes or no, for example whether they would like to see such a concept.',
  'Do not introduce yourself by name (the name is added automatically), but say in half a sentence what you do: you build professional websites with a modern, carefully crafted design (never "small", "simple", "cheap" or "basic" websites). Refer to the real kind of business from the Business line, never to the business in the example.',
].map((l) => '- ' + l).join('\n');

const WA_EXAMPLE: Record<Lang, string> = {
  lv: 'Labdien! Esmu tīmekļa dizainers, veidoju profesionālas mājaslapas ar mūsdienīgu dizainu. Redzu, ka jūsu salons internetā ir tikai sociālajos tīklos. Laba mājaslapa ļauj, lai jūs atrod arī tie, kas meklē Google, un uzreiz atstāj profesionāļu iespaidu, kam var uzticēties. Varu uztaisīt lapu ar pakalpojumiem, cenām un pierakstu vienā pieskārienā. Jums šādu koncepciju uztaisīšu bez maksas, un, ja patiks, tad pārrunāsim detaļas un cenu. Vai vēlaties redzēt?',
  ru: 'Здравствуйте! Я веб-дизайнер, делаю профессиональные сайты с современным дизайном. Вижу, что ваш салон в интернете есть только в соцсетях. Хороший сайт делает так, что вас находят и те, кто ищет в Google, и сразу создаёт впечатление профессионалов, которым можно доверять. Могу сделать страницу с услугами, ценами и записью в одно касание. Концепт для вас сделаю бесплатно, а если понравится, обсудим детали и цену. Хотите посмотреть?',
  en: 'Hi! I am a web designer and I build professional websites with a modern design. I see your salon is only on social media. A good website lets people who search on Google find you and instantly looks like a professional business they can trust. I can build a page with your services, prices and booking in one tap. I will make a concept for you for free, and if you like it we can talk about the details and the price. Would you like to see it?',
};
const EMAIL_EXAMPLE: Record<Lang, string> = {
  lv: 'Labdien!\n\nEsmu tīmekļa dizainers un veidoju profesionālas mājaslapas ar mūsdienīgu, rūpīgi izstrādātu dizainu. Redzu, ka jūsu salons internetā ir tikai sociālajos tīklos. Tur ir grūti izcelties, un cilvēki, kas meklē salonu Google, jūs var nepamanīt.\n\nLaba mājaslapa dod jums savu vietu, kuru kontrolējat paši: stilīgi parādīti pakalpojumi un cenas, pieraksts vienā pieskārienā un profesionāla pirmā iespaida sajūta jaunajiem klientiem. Koncepciju tieši jums uztaisīšu bez maksas, un, ja tā patiks, tad pārrunāsim detaļas un cenu. Vai vēlaties to redzēt?',
  ru: 'Здравствуйте!\n\nЯ веб-дизайнер, делаю профессиональные сайты с современным, продуманным дизайном. Вижу, что ваш салон в интернете есть только в соцсетях. Там сложно выделиться, а те, кто ищет салон через Google, могут вас не заметить.\n\nХороший сайт даёт вам собственное место, которое вы контролируете: красиво поданные услуги и цены, запись в одно касание и сильное первое впечатление у новых клиентов. Концепт именно для вас сделаю бесплатно, а если понравится, обсудим детали и цену. Хотите посмотреть?',
  en: 'Hello!\n\nI am a web designer and I build professional websites with a modern, carefully crafted design. I see your salon is only on social media. It is hard to stand out there, and people who search for a salon on Google may not find you.\n\nA good website gives you a place of your own that you control: services and prices presented beautifully, booking in one tap, and a strong first impression for new clients. I will make a concept for you for free, and if you like it, we can talk about the details and the price. Would you like to see it?',
};

export function buildPrompt(lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  const facts = factsForPrompt(lead, analysis);
  return [
    `You write a first email from a freelance web designer to a local business in Latvia. It must read like a real person wrote it by hand, not like a mass mailing.`,
    `Write in ${LANG_NAME[lang]}. Use the polite "you" form (Latvian "jūs", Russian "вы"), but keep the tone friendly.`,
    `Business: ${lead.name ?? 'the business'}, city: ${lead.city}, kind of business: ${cat}.`,
    `Verified facts. Use ONLY these, never invent anything else, no numbers, no claims about the business beyond them:`,
    ...facts.map((f) => `- ${f}`),
    ``,
    `Style:`,
    HUMAN_STYLE,
    ``,
    `Rules:`,
    `- 100 to 140 words, 2 short paragraphs after a short greeting. Address the company in general, not a named person.`,
    `- Hook from one or two facts as your own observation, then the benefits and the concrete thing you would build, then the free concept offer. Offer a professional website with a modern design, or a redesign of the current one.`,
    `- Persuasive and warm, no pressure, no flattery, no empty buzzwords.`,
    `- Never use any dash characters: no em dash, no en dash, no hyphen used as a dash. Use commas or full stops instead.`,
    `- No emojis. Do not write a signature, links, the sender name, or any unsubscribe text, they are added automatically.`,
    `Example of the right tone (different business, do not copy the facts or the wording, only the feel):`,
    EMAIL_EXAMPLE[lang],
    `Return JSON only: {"subject": "max 50 characters, short and human, like a note from a person, not an advert", "body": "the email text"}.`,
  ].join('\n');
}

export function composeFinal(body: string, lang: Lang, s: Pick<AppSettings, 'senderName' | 'portfolioUrl'>): string {
  const lines = [stripDashes(body).trim(), '', SIGNOFF[lang], s.senderName];
  if (s.portfolioUrl) lines.push(`${PORTFOLIO[lang]}: ${s.portfolioUrl}`);
  lines.push('', OPT_OUT[lang]);
  return lines.join('\n');
}

export interface LetterDeps { db: Db; fetch: FetchFn; apiKey: string; settings: () => AppSettings; saveModel?: (m: string) => void; now?: () => Date; sleep?: (ms: number) => Promise<void> }

/** Запасные модели на случай перегрузки или лимита выбранной (у каждой свои лимиты). */
const FALLBACK_MODELS = ['gemini-2.5-flash-lite', 'gemini-flash-latest'];
const TRANSIENT = new Set([500, 502, 503, 504]);
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Запрос к Gemini. 503/5xx (сервер перегружен): повторяет ту же модель с паузой, потом пробует запасные.
 * 429 (лимит): сразу пробует запасную модель. 404 (модели больше нет): берёт актуальную flash-модель и запоминает её.
 */
export async function withModels<T>(d: LetterDeps, call: (model: string) => Promise<T>): Promise<T> {
  const sleep = d.sleep ?? realSleep;
  const main = d.settings().geminiModel;
  const queue = [main];
  let extended = false; // список моделей аккаунта подгружаем один раз, когда основная не справилась
  const MAX_MODELS = 6;
  let lastErr: unknown;
  let replaced = false;
  const tried: string[] = [];
  for (let i = 0; i < queue.length && i < MAX_MODELS; i++) {
    const model = queue[i]!;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await call(model);
      } catch (e) {
        lastErr = e;
        if (!(e instanceof LlmError)) throw e;
        tried.push(`${model} ${e.status ?? 'ошибка'}`);
        if (e.status === 404 && i === 0 && !replaced) {
          replaced = true;
          const alt = await pickFlashModel(d.fetch, d.apiKey);
          if (alt && alt !== model) {
            d.saveModel?.(alt);
            queue[0] = alt;
            i = -1; // начать заново с новой основной моделью
          }
          break;
        }
        if (e.status !== undefined && TRANSIENT.has(e.status) && attempt === 0) { await sleep(1500); continue; }
        break; // 429, 404 запасной, повторная перегрузка: следующая модель
      }
    }
    if (i === -1) continue;
    if (!extended && i === 0) {
      extended = true;
      const listed = await listFlashModels(d.fetch, d.apiKey);
      const rest = [...listed, ...FALLBACK_MODELS].filter((m, k, arr) => m !== queue[0] && arr.indexOf(m) === k);
      queue.push(...rest);
    }
    if (lastErr instanceof LlmError && (lastErr.status === 400 || lastErr.status === 403)) throw lastErr; // ключ не принят, другие модели не помогут
  }
  if (lastErr instanceof LlmError && lastErr.status !== undefined && TRANSIENT.has(lastErr.status)) {
    throw new LlmError(`Gemini сейчас перегружен (503), я пробовал: ${[...new Set(tried)].join(', ')}. Нажмите ещё раз через минуту`, lastErr.status);
  }
  throw lastErr;
}

async function askModel(d: LetterDeps, prompt: string): Promise<unknown> {
  return withModels(d, (model) => generateJson(d.fetch, d.apiKey, model, prompt));
}

export async function generateLetter(d: LetterDeps, lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): Promise<Letter> {
  const raw = await askModel(d, buildPrompt(lead, analysis, lang));
  const o = raw as { subject?: unknown; body?: unknown };
  if (typeof o?.subject !== 'string' || typeof o?.body !== 'string' || o.body.trim().length < 40) throw new LlmError('Gemini вернул пустое письмо, попробуйте ещё раз');
  const subject = stripDashes(o.subject).replace(/\s+/g, ' ').trim().slice(0, 80);
  const body = composeFinal(o.body, lang, d.settings());
  if (hasBadDash(subject) || hasBadDash(body.replace(/https?:\/\/\S+/g, ''))) throw new LlmError('В тексте остались тире, попробуйте ещё раз');
  const now = (d.now?.() ?? new Date()).toISOString();
  const r = d.db.prepare('INSERT INTO letters (lead_id, lang, subject, body, created_at) VALUES (?,?,?,?,?)').run(lead.id, lang, subject, body, now);
  return { id: Number(r.lastInsertRowid), lead_id: lead.id, lang, subject, body, created_at: now, draft_at: null, channel: 'email' };
}

const OPT_OUT_WA: Record<Lang, string> = {
  lv: 'Ja nav aktuāli, vienkārši atbildiet «Nē», un vairs netraucēšu.',
  ru: 'Если неактуально, просто ответьте «Нет», и я больше не напишу.',
  en: 'If it is not relevant, just reply “No” and I will not write again.',
};

export function buildWaPrompt(lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  const facts = factsForPrompt(lead, analysis);
  return [
    `You write a first WhatsApp message from a freelance web designer to a local business in Latvia. It must read like a real person typed it on their phone, not like a template.`,
    `Write in ${LANG_NAME[lang]}. Use the polite "you" form (Latvian "jūs", Russian "вы"), but keep the tone friendly.`,
    `Business: ${lead.name ?? 'the business'}, city: ${lead.city}, kind of business: ${cat}.`,
    `Verified facts. Use ONLY these, never invent anything else, no numbers, no claims about the business beyond them:`,
    ...facts.map((f) => `- ${f}`),
    ``,
    `Style:`,
    HUMAN_STYLE,
    ``,
    `Rules:`,
    `- 5 to 6 short sentences, 420 to 560 characters in total, one paragraph.`,
    `- Hook from one fact as your own observation, then two benefits for them, then the concrete thing you would build, then the free concept offer as a question. Offer a professional website with a modern design or a redesign.`,
    `- Never use any dash characters: no em dash, no en dash, no hyphen used as a dash. Use commas or full stops instead.`,
    `- No emojis, no links, no signature, no sender name, no unsubscribe text, they are added automatically.`,
    `Example of the right tone (different business, do not copy the facts or the wording, only the feel):`,
    WA_EXAMPLE[lang],
    `Return JSON only: {"body": "the message text"}.`,
  ].join('\n');
}

export function composeWa(body: string, lang: Lang, s: Pick<AppSettings, 'senderName' | 'portfolioUrl'>): string {
  const lines = [stripDashes(body).trim(), '', s.senderName];
  if (s.portfolioUrl) lines.push(s.portfolioUrl);
  lines.push('', OPT_OUT_WA[lang]);
  return lines.join('\n');
}

export async function generateWaMessage(d: LetterDeps, lead: Lead, analysis: StoredAnalysis | undefined, lang: Lang): Promise<Letter> {
  const raw = await askModel(d, buildWaPrompt(lead, analysis, lang));
  const o = raw as { body?: unknown };
  if (typeof o?.body !== 'string' || o.body.trim().length < 30) throw new LlmError('Gemini вернул пустое сообщение, попробуйте ещё раз');
  if (o.body.length > 760) throw new LlmError('Сообщение получилось слишком длинным, попробуйте ещё раз');
  const body = composeWa(o.body, lang, d.settings());
  if (hasBadDash(body.replace(/https?:\/\/\S+/g, ''))) throw new LlmError('В тексте остались тире, попробуйте ещё раз');
  const now = (d.now?.() ?? new Date()).toISOString();
  const r = d.db.prepare("INSERT INTO letters (lead_id, lang, subject, body, created_at, channel) VALUES (?,?,?,?,?,'wa')").run(lead.id, lang, '', body, now);
  return { id: Number(r.lastInsertRowid), lead_id: lead.id, lang, subject: '', body, created_at: now, draft_at: null, channel: 'wa' };
}

export function buildReminderPrompt(lead: Lead, lang: Lang, kind: 'wa' | 'email', days: number, firstSubject?: string): string {
  const cat = categoryByKey(lead.category)?.label ?? lead.category;
  return [
    `You write a short, polite follow-up ${kind === 'wa' ? 'WhatsApp message' : 'email'} from a freelance web designer to a local business in Latvia.`,
    `About ${days} day${days === 1 ? '' : 's'} ago the designer sent a first ${kind === 'wa' ? 'message' : 'email'} offering to build a professional website with a modern design or to redesign the current one${firstSubject ? ` (subject: "${firstSubject}")` : ''}. There was no reply yet.`,
    `Write in ${LANG_NAME[lang]}. Use the formal "you" form.`,
    `Business: ${lead.name ?? 'the business'}, city: ${lead.city}, kind of business: ${cat}.`,
    ``,
    `Rules:`,
    kind === 'wa' ? `- 2 short sentences, at most 200 characters in total.` : `- 40 to 80 words. Short greeting, address the company in general, not a named person.`,
    `- Sound like a real person nudging a busy acquaintance: light, friendly, a bit informal, natural everyday phrasing, nothing translated word for word. Never use stiff phrases like "I am reminding you" or "following up on my offer".`,
    `- Mention that you wrote a few days ago, say it is fine if they have been busy, and ask one tiny question, whether they would like to see the concept. Remind in one short phrase that the concept is free and without obligation. Do not repeat the whole offer.`,
    `- No pressure, no urgency, no discounts, no invented facts, no numbers.`,
    `- Never use any dash characters: no em dash, no en dash, no hyphen used as a dash. Use commas or full stops instead.`,
    `- No emojis. Do not write a signature, links, the sender name, or any unsubscribe text, they are added automatically.`,
    kind === 'wa' ? `Return JSON only: {"body": "the message text"}.` : `Return JSON only: {"subject": "max 60 characters", "body": "the email text"}.`,
  ].join('\n');
}

/** Напоминание после первого сообщения. Тема письма продолжает первую («Re: …»), если она есть. */
export async function generateReminder(d: LetterDeps, lead: Lead, lang: Lang, kind: 'wa' | 'email', days: number, firstSubject?: string): Promise<Letter> {
  const raw = await askModel(d, buildReminderPrompt(lead, lang, kind, days, firstSubject));
  const o = raw as { subject?: unknown; body?: unknown };
  if (typeof o?.body !== 'string' || o.body.trim().length < 20) throw new LlmError('Gemini вернул пустой текст, попробуйте ещё раз');
  if (o.body.length > (kind === 'wa' ? 320 : 900)) throw new LlmError('Текст получился слишком длинным, попробуйте ещё раз');
  const s = d.settings();
  const body = kind === 'wa' ? composeWa(o.body, lang, s) : composeFinal(o.body, lang, s);
  const subject = kind === 'wa' ? '' : stripDashes(firstSubject ? `Re: ${firstSubject.replace(/^re:\s*/i, '')}` : typeof o.subject === 'string' ? o.subject : '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (kind === 'email' && !subject) throw new LlmError('Не получилось составить тему, попробуйте ещё раз');
  if (hasBadDash(subject) || hasBadDash(body.replace(/https?:\/\/\S+/g, ''))) throw new LlmError('В тексте остались тире, попробуйте ещё раз');
  const channel: Channel = kind === 'wa' ? 'wa_re' : 'email_re';
  const now = (d.now?.() ?? new Date()).toISOString();
  const r = d.db.prepare('INSERT INTO letters (lead_id, lang, subject, body, created_at, channel) VALUES (?,?,?,?,?,?)').run(lead.id, lang, subject, body, now, channel);
  return { id: Number(r.lastInsertRowid), lead_id: lead.id, lang, subject, body, created_at: now, draft_at: null, channel };
}

export function latestLetter(db: Db, leadId: number, channel: Channel = 'email'): Letter | undefined {
  return db.prepare('SELECT * FROM letters WHERE lead_id = ? AND channel = ? ORDER BY id DESC LIMIT 1').get(leadId, channel) as Letter | undefined;
}

export function editLetter(db: Db, id: number, patch: { subject?: string; body?: string }): void {
  if (patch.subject !== undefined) db.prepare('UPDATE letters SET subject = ?, draft_at = NULL WHERE id = ?').run(stripDashes(patch.subject).slice(0, 120), id);
  if (patch.body !== undefined) db.prepare('UPDATE letters SET body = ?, draft_at = NULL WHERE id = ?').run(stripDashes(patch.body).slice(0, 6000), id);
}

export function markDraft(db: Db, id: number, now = new Date()): void {
  db.prepare('UPDATE letters SET draft_at = ? WHERE id = ?').run(now.toISOString(), id);
}
