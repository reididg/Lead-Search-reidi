import type { Db } from './db.js';
import type { FetchFn } from './sources/types.js';

export type AdSource = 'iub' | 'telegram' | 'cvmarket' | 'manual';
export interface AdCandidate {
  source: AdSource;
  extId: string;
  title: string;
  org?: string;
  url: string;
  /** Срок подачи, YYYY-MM-DD. */
  deadline?: string;
  /** Дата публикации, YYYY-MM-DD. */
  publishedAt: string;
  email?: string;
  phone?: string;
  /** Контакт в Telegram, например @name. */
  tg?: string;
  /** Бюджет как написал заказчик, например «300-500 €». */
  budget?: string;
  /** Текст объявления (для Telegram). */
  details?: string;
}
export interface Ad {
  id: number; source: AdSource; ext_id: string; title: string; org: string | null; url: string; deadline: string | null;
  published_at: string; email: string | null; phone: string | null; tg: string | null; budget: string | null; details: string | null; status: 'new' | 'saved' | 'dismissed'; notified_at: string | null; created_at: string;
}

export const SOURCE_RU: Record<AdSource, string> = { iub: 'Госзакупки (IUB)', telegram: 'Telegram', cvmarket: 'CVMarket', manual: 'Добавлено вами' };

const day = (d: Date) => d.toISOString().slice(0, 10);
const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

// ---------- Что считаем интересным ----------

/** Веб-сайты, интернет-услуги и разработка сайтов (коды CPV). */
const CPV_WEB = ['72413', '72415', '72420', '72400', '72212224', '72253200'];
const WEB_WORDS = /majaslap|timeklvietn|timekla vietn|timekla vide|interneta vietn|interneta veikal|vietnes (izstrad|dizain|izveid|uzturesan)|\bweb|website|e-komerc|\bseo\b|www\.|lietotn|portal/;
/** «web kamera» и подобное к сайтам отношения не имеет. */
const NOT_WEB = /web ?kamer|webcam|kamer/;

export const isWebTitle = (title: string) => { const t = norm(title); return WEB_WORDS.test(t) && !NOT_WEB.test(t); };

// ---------- Публичные закупки (Iepirkumu uzraudzības birojs, открытые данные CC0) ----------

/** Типы уведомлений, по которым ещё можно подать предложение или которые предупреждают о закупке заранее. */
const OPEN_NOTICES = new Set(['pil-contract', 'pil-contract-social', 'pil-discussion', 'pil-planned-contract', 'pil-prior-information', 'pil-prior-shorten', 'mk-contract', 'sps-contract', 'sps-iv-contract', 'sps-discussion']);

const ddmmyyyy = (s: unknown): string | undefined => {
  const m = /(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(String(s ?? ''));
  return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : undefined;
};
const isoDate = (s: unknown): string | undefined => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s ?? '')); return m?.[1]; };
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Разбор файла за один день. Лишние (давно завершённые) закупки отбрасываются. */
export function parseIubDay(json: unknown, date: string): AdCandidate[] {
  if (!Array.isArray(json)) return [];
  const out: AdCandidate[] = [];
  for (const raw of json) {
    const n = rec(raw);
    if (!OPEN_NOTICES.has(String(n.noticeType))) continue;
    const cpvs = [n.cpvType, ...(Array.isArray(n.additionalCpvType) ? n.additionalCpvType : [])].map(String);
    const lots = Array.isArray(n.lots) ? n.lots.map((l) => str(rec(l).name) ?? '') : [];
    const title = str(n.name) ?? '';
    if (!title) continue;
    const web = cpvs.some((c) => CPV_WEB.some((p) => c.startsWith(p))) || [title, ...lots].some(isWebTitle);
    if (!web || NOT_WEB.test(norm(title))) continue;
    const org = rec(n.organizationData), tp = rec(n.tenderingProcess), cp = rec(n.contactPoint), dcp = rec(org.defaultContactPoint);
    const id = str(n.procurementProcedureIdentifier) ?? str(n.identifier);
    if (!id) continue;
    const sum = (Array.isArray(n.lots) ? n.lots : []).reduce((t: number, l) => t + (Number(rec(rec(l).additionalInformation).estimatedValue) || 0), 0);
    out.push({
      source: 'iub', extId: id, title, org: str(org.name), publishedAt: date,
      budget: sum > 0 ? `около ${Math.round(sum).toLocaleString('ru-RU').replace(/\u00a0/g, ' ')} € (оценка заказчика)` : undefined,
      url: str(tp.documentsURL) ?? str(org.websiteURIClient) ?? str(org.internetAddress) ?? 'https://open.iub.gov.lv/data',
      deadline: isoDate(tp.deadlineReceiptTendersEndDate) ?? ddmmyyyy(tp.deadlineTimeComment),
      email: str(cp.electronicMail) ?? str(dcp.electronicMail) ?? str(org.electronicMail),
      phone: str(cp.telephone) ?? str(dcp.telephone),
    });
  }
  return out;
}

export async function fetchIub(fetchFn: FetchFn, now: Date, days = 3): Promise<AdCandidate[]> {
  const out: AdCandidate[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(now.getTime() - i * 86_400_000), iso = day(d);
    const [y, m, dd] = iso.split('-') as [string, string, string];
    const res = await fetchFn(`https://open.iub.gov.lv/data/notice/${y}/${m}/${dd}-${m}-${y}.json`, { headers: { 'user-agent': 'LeadHunter/0.1 (open data)' }, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!res || !res.ok) continue; // файл за день может ещё не быть опубликован
    out.push(...parseIubDay(await res.json().catch(() => null), iso));
  }
  return out;
}

// ---------- Telegram-каналы (открытая веб-версия t.me/s/<канал>, без входа и без ключей) ----------

export const CHANNEL_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

/** «https://t.me/s/name», «t.me/name», «@name» или «name» в имя канала. */
export function parseChannelName(input: string): string | null {
  const t = input.trim().replace(/^https?:\/\//i, '').replace(/^(?:www\.)?t\.me\/(?:s\/)?/i, '').replace(/^@/, '').split(/[/?#\s]/)[0] ?? '';
  return CHANNEL_RE.test(t) ? t : null;
}

// Слова ищем без \b (он не работает с кириллицей): граница слова задаётся через \p{L}.
const L = '(?<![\\p{L}\\p{N}])';
const rx = (src: string) => new RegExp(src, 'iu');
const fold = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
/** Текст в двух видах: как есть и без диакритики (латышские слова пишут и так, и так). Шаблоны разных языков друг другу не мешают. */
const both = (t: string) => `${t.toLowerCase()}\n${fold(t)}`;

/** Что нужно: сайт во всех его видах, конструкторы и CMS, магазины, лендинги, верстка. */
const SITE = rx(`${L}(?:` + [
  'сайт', 'веб-?сайт', 'web-?сайт', 'лендинг', 'одностраничн', 'визитк', 'интернет-?магазин', 'онлайн-?магазин', 'интернет-?витрин', 'веб-?магазин', 'интернет-?проект', 'интернет-?ресурс', 'веб-?ресурс', 'интернет-?портал', 'веб-?портал', 'портал',
  'веб-?страниц', 'веб-?проект', 'веб-?приложен', 'веб-?разработ', 'веб-?дизайн', 'web-?разработ', 'web-?дизайн', 'web-?приложен', 'страниц\\p{L}* в интернет', 'страниц\\p{L}* для бизнес',
  'wordpress', 'вордпресс', 'ворд-?пресс', 'тильд', 'tilda', 'wix', 'shopify', 'шопифай', 'woocommerce', 'вукоммерс', 'opencart', 'опенкарт', 'prestashop', 'magento', 'bitrix', 'битрикс', 'joomla', 'drupal', 'webflow', 'squarespace', 'elementor', 'зеро-?блок', 'insales', 'инсейлс', 'nethouse', 'ucoz', 'cms',
  'верстк', 'верстат', 'верстальщик', 'html', 'фронтенд', 'front-?end', 'дизайн\\p{L}* (?:сайта|страниц|интерфейс)', 'ui/ux', 'ux/ui', 'ux-?дизайн', 'ui-?дизайн',
  'website', 'web ?site', 'web ?page', 'webpage', 'landing', 'web ?shop', 'webshop', 'online ?shop', 'online ?store', 'e-?shop', 'e-?commerce', 'ecommerce', 'web ?design', 'web ?dev', 'web ?app', 'one-?pager', 'one-?page', 'web ?portal', 'portfolio site', 'homepage', 'home page',
  'majaslap', 'majas lap', 'timeklvietn', 'timekla vietn', 'timekla lap', 'timekla vide', 'interneta vietn', 'interneta lap', 'interneta veikal', 'interneta katalog', 'interneta resurs', 'e-?veikal', 'eveikal', 'e-?komerc', 'vietn(?:e|es|i|u)? (?:izstrad|izveid|dizain|uzlab|atjaun)', 'lapas? (?:izstrad|izveid|dizain|uzlab|atjaun)', 'web ?lap', 'vizitkartes lap', 'sait(?:s|u|a|am|i)(?![\\p{L}])',
].join('|') + `)`);
/** «build a site» по-английски, где «site» стоит отдельно от слов «web»/«online». */
const SITE_EN = rx(`${L}(?:build|create|make|develop|redesign|fix|launch|need|want|update|revamp)\\s+(?:\\p{L}+\\s+){0,2}sites?(?![\\p{L}])`);
const hasSite = (b: string) => SITE.test(b) || SITE_EN.test(b);

/** Исполнитель, которого ищут. */
const PERSON = rx(`${L}(?:разработчик|веб-?мастер|веб-?дизайнер|дизайнер|верстальщик|программист|исполнител|фрилансер|специалист|подрядчик|студи|мастер|агентств|команд|человек|кто-?то|developer|designer|freelancer|expert|specialist|agency|contractor|someone|anyone|programmer|coder|izstrādātāj|izstradatâj|izstradatāj|veidotāj|veidotaj|dizainer|programmētāj|programmetaj|speciālist|specialist|meistar|uzņēmum|uznemum|kāds|kads)`);

/** Глаголы и слова, которыми заказчик выражает потребность. */
const NEED = rx(`${L}(?:` + [
  'нужен', 'нужна', 'нужно', 'нужны', 'необходим', 'требуется', 'требуются', 'потребуется', 'надо', 'надобно', 'хочу', 'хотим', 'хотел(?:а|и)? бы', 'желаю', 'ищу', 'ищем', 'ищет', 'ищут', 'ищется', 'подыскива', 'разыскива', 'в поиске', 'заказать', 'закажу', 'закажем', 'заказыва', 'разработать', 'разработайте', 'сделать', 'сделайте', 'создать', 'создайте', 'построить', 'собрать', 'запустить', 'переделать', 'обновить', 'доработать', 'исправить', 'починить', 'перенести', 'адаптировать', 'оптимизировать', 'нарисовать', 'настроить', 'подключить',
  'кто (?:сделает|может|возьм|умеет|работает|занимается|делает|поможет)', 'помогите', 'подскажите', 'посоветуйте', 'порекомендуйте', 'сколько стоит', 'какова стоимость', 'за сколько', 'оцените', 'просчитайте', 'задача', 'техзадание', 'тз', 'бюджет', 'оплата', 'гонорар', 'заказ', 'срочно',
  'vajag', 'vajadzīg', 'vajadzig', 'vajadzēs', 'vajadzes', 'nepieciešam', 'nepieciesam', 'meklēju', 'meklēj', 'meklej', 'meklē', 'gribu', 'vēlos', 'velos', 'vēlamies', 'velamies', 'jāizveido', 'jaizveido', 'jāizstrādā', 'jaizstrada', 'jāuztaisa', 'juztaisa', 'jātaisa', 'jataisa', 'jāatjauno', 'jaatjauno', 'jāuzlabo', 'uztaisīt', 'uztaisit', 'uztaisiet', 'izveidot', 'izstrādāt', 'izstradat', 'pasūtīt', 'pasutit', 'kas var', 'kas varētu', 'kas uztaisīs', 'kas izveidos', 'kas strādā', 'palīdziet', 'palidziet', 'iesakiet', 'ieteiciet', 'cik maksā', 'cik maksa', 'budžets', 'budzets', 'uzdevums', 'pasūtījums', 'steidzami',
  'need', 'needs', 'needed', 'looking for', 'look for', 'seeking', 'searching for', 'want', 'wanted', 'require', 'required', 'hire', 'hiring', 'build', 'create', 'make me', 'develop', 'redesign', 'quote', 'how much', 'anyone who can', 'who can', 'recommend', 'suggest', 'help with', 'budget', 'urgent', 'asap', 'project',
].join('|') + `)`);

/** Сильный признак заказчика: «нужен/ищу/vajag/need» и в пределах строки сайт или исполнитель. */
const STRONG_VERBS = rx(`${L}(?:нужен|нужна|нужно|нужны|необходим\\p{L}*|требуется|требуются|потребуется|ищу|ищем|ищется|подыскива\\p{L}*|хочу|хотим|надо|закажу|заказать|разработать|создать|сделать|переделать|доработать|vajag|vajadzīg\\p{L}*|vajadzig\\p{L}*|nepieciešam\\p{L}*|nepieciesam\\p{L}*|meklēju|meklēj\\p{L}*|meklej\\p{L}*|gribu|vēlos|velos|need|needs|looking for|seeking|want|wanted|require|hiring|hire)(?![\\p{L}])`);
const QUESTION_PRICE = rx(`(?:сколько стоит|какова стоимость|за сколько|цена вопроса|cik maksā|cik maksa|how much|price for|quote for)`);
const FREELANCE = rx(`(?:фриланс|разов|проектн|подряд|одноразов|на проект|под проект|freelance|one-?time|project[- ]based|b2b|uz līguma|uzņēmuma līgum|uznemuma ligum|контракт)`);

/** Реклама исполнителей, поиск работы, зазывалы «Вам нужен сайт?». */
const PROVIDER = rx(`(?:` + [
  `${L}предлагаю`, `${L}предлагаем`, `${L}делаю(?![\\p{L}])`, `${L}создаю`, `${L}разрабатываю`, `${L}изготавлива`, `${L}оказыва\\p{L}* услуг`, `${L}выполню`, `${L}выполняем`, `${L}возьмусь`, `${L}возьму заказ`, `${L}беру заказы`, `${L}принимаю заказы`,
  'под ключ', 'от \\d[\\d ]* ?(?:€|eur|евро|руб|₽|\\$)', 'портфолио', 'наши работы', 'мои работы', 'закажите', 'закажи у нас', 'скидк', `${L}акци[яи]`, 'пишите в (?:лс|личку|директ)', 'опыт работы \\d', 'опыт \\d+ лет', 'стаж \\d',
  `${L}ищу (?:заказ|клиент|работ|проект|подработ|стажиров)`, `${L}ищем (?:клиент|заказчик)`, 'резюме', 'в поиске (?:заказ|работ|клиент)', 'готов(?:а)? взяться', 'доступен для', 'свободен для',
  '(?:вам|вашему бизнесу|вашего бизнеса|для вашего|вашей компании|для вашей)[^.\\n]{0,20}(?:нужен|нужна|сайт|лендинг|магазин)', '(?:нужен|нужна|хотите|нет) (?:вам )?(?:сайт|лендинг|интернет-?магазин)\\?',
  `${L}i offer`, `${L}i will`, `${L}i can (?:build|create|make|design)`, `${L}we offer`, `${L}we build`, `${L}we create`, `${L}we design`, `${L}we develop`, 'our team', 'our services', 'my services', 'portfolio', 'available for', 'hire me', 'looking for (?:work|clients|projects|customers|freelance)', 'open for projects', 'starting from', 'need a (?:web)?site\\?', 'want a (?:web)?site\\?', 'get your', 'your (?:web)?site\\b',
  'piedāvāju', 'piedāvājam', 'piedavaju', 'piedavajam', 'veicu', 'izstrādāju', 'izstradaju', 'taisu(?![\\p{L}])', 'veidoju', 'mūsu komand', 'musu komand', 'mūsu pakalpojum', 'musu pakalpojum', 'atlaide', 'vai jums vajag', 'vai vēlaties', 'vai velaties', 'vai nepieciešam',
].join('|') + `)`);
/** Исполнитель ищет работу или клиентов: это не заказ, даже если рядом написано «ищу» и «сайт». */
const SEEKER = rx(`(?:${L}ищу (?:заказ|клиент|работ|проект|подработ|стажиров)|${L}ищем (?:клиент|заказчик)|в поиске (?:заказ|работ|клиент)|резюме|${L}resume|готов(?:а)? (?:взяться|к работе|на удал)|${L}hire me|looking for (?:work|clients|projects|customers)|open for (?:work|projects)|available for (?:hire|work|projects)|meklēju darbu|meklēju pasūtījum|meklēju klientus|meklēju klientus)`);
const PROVIDER_G = new RegExp(PROVIDER.source, 'giu');

/** Вакансии со штатом и зарплатой; фриланс и разовые проекты сюда не относятся. */
const VACANCY = rx(`(?:вакансия|vacanc|в штат|штатн|оклад|зарплат|заработная плата|full[- ]?time|part[- ]?time|полная занятость|частичная занятость|трудоустр|на постоянн|релокац|relocation|sociālā|socialais pakets|atalgojums|darba līgums|darba ligums|darba piedāvājums|darba piedavajums|salary|\\bcv\\b|on-?site|офис)`);

/** Текст похож на просьбу заказчика, которому нужен сайт. Приоритет у полноты: лучше лишнее объявление, чем пропущенный заказ. */
export function isSiteRequest(text: string): boolean {
  if (text.length < 12 || text.length > 4000) return false;
  const b = both(text);
  if (!hasSite(b)) return false;
  if (SEEKER.test(b)) return false;
  if (VACANCY.test(b) && !FREELANCE.test(b)) return false;
  const hits = new Set((b.match(PROVIDER_G) ?? []).map((x) => x.toLowerCase())).size;
  let strong = false;
  for (const m of b.matchAll(new RegExp(STRONG_VERBS.source, 'giu'))) {
    const tail = b.slice(m.index!, m.index! + 110);
    if (hasSite(tail) || PERSON.test(tail)) { strong = true; break; }
  }
  if (!strong) for (const m of b.matchAll(new RegExp(QUESTION_PRICE.source, 'giu'))) if (hasSite(b.slice(m.index!, m.index! + 110))) { strong = true; break; }
  if (strong) return hits < 2;
  return hits === 0 && NEED.test(b);
}
const CUR = '(?:€|eur(?:o|os)?(?![\\p{L}])|евро|usd(?![\\p{L}])|\\$|долл\\p{L}*|руб\\p{L}*|₽|rub(?![\\p{L}])|грн|₴|uah(?![\\p{L}])|£|gbp(?![\\p{L}])|zł|pln(?![\\p{L}]))';
const NUM = '\\d{1,3}(?:[ \\u00a0]\\d{3})+|\\d+(?:[.,]\\d+)?';
const K = '(?:\\s?(?:к|k|тыс\\.?|тысяч\\p{L}*)(?![\\p{L}]))?';
const curName = (c: string) => (/€|eur|евро/i.test(c) ? '€' : /\$|usd|долл/i.test(c) ? '$' : /£|gbp/i.test(c) ? '£' : /грн|₴|uah/i.test(c) ? '₴' : /zł|pln/i.test(c) ? 'zł' : '₽');
const amount = (n: string, k: string) => { const v = Number(n.replace(/[  ]/g, '').replace(',', '.')); return String(k ? Math.round(v * 1000) : v).replace(/\.0+$/, ''); };

/** Бюджет как его написал заказчик: «300-500 €», «до 1000 €», «5к ₽». */
export function extractBudget(text: string): string | undefined {
  const range = new RegExp(`(?:(до|от|up to|from|līdz|no)\\s*)?(${NUM})(${K})(?:\\s*(?:-|–|—|до|to|līdz)\\s*(${NUM})(${K}))?\\s*(${CUR})`, 'iu').exec(text);
  if (range) {
    const pre = range[1] ? `${/до|up|līdz/i.test(range[1]) ? 'до' : 'от'} ` : '';
    const k1 = range[3] ? 'k' : '', k2 = range[5] ? 'k' : '';
    const hi = range[4] ? `-${amount(range[4], k2)}` : '';
    // «5-10к»: тысячи относятся к обоим числам
    const lo = amount(range[2]!, k1 || (range[4] && k2 ? 'k' : ''));
    return `${pre}${lo}${hi} ${curName(range[6]!)}`;
  }
  const lead = new RegExp(`(€|\\$|£)\\s*(${NUM})`, 'u').exec(text);
  if (lead) return `${amount(lead[2]!, '')} ${lead[1]}`;
  const word = /(?:бюджет|budget|budžets|budzets|оплата|гонорар|за проект)[^\d\n]{0,12}(\d[\d ]{1,8}\d|\d)/i.exec(text);
  return word ? `${word[1]!.replace(/ /g, '')} (валюта не указана)` : undefined;
}

export interface Contacts { email?: string; phone?: string; tg?: string }
/** Контакты из текста объявления. Собственное имя канала не считается контактом. */
export function extractContacts(text: string, channel: string): Contacts {
  const out: Contacts = {};
  out.email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(text)?.[0].toLowerCase();
  for (const m of text.matchAll(/(?<![\w.])@([A-Za-z][A-Za-z0-9_]{4,31})\b(?!\.\w)/g)) if (m[1]!.toLowerCase() !== channel.toLowerCase() && !/bot$/i.test(m[1]!)) { out.tg = `@${m[1]}`; break; }
  if (!out.tg) for (const m of text.matchAll(/t\.me\/([A-Za-z][A-Za-z0-9_]{4,31})\b/g)) if (!['s', 'joinchat', channel.toLowerCase()].includes(m[1]!.toLowerCase()) && !/bot$/i.test(m[1]!)) { out.tg = `@${m[1]}`; break; }
  if (!out.tg) { const lab = /(?:telegram|телеграм\p{L}*|тг|tg|tlg|телега)\s*[:\-–—]?\s*@?([A-Za-z][A-Za-z0-9_]{4,31})/iu.exec(text); if (lab && lab[1]!.toLowerCase() !== channel.toLowerCase() && !/bot$/i.test(lab[1]!)) out.tg = `@${lab[1]}`; }
  const wa = /wa\.me\/\+?(\d{8,15})/i.exec(text);
  if (wa) out.phone = `+${wa[1]}`;
  if (!out.phone) for (const m of text.matchAll(/(?<![\w@])(\+?\(?\d[\d\s().-]{6,17}\d)(?![\w])/g)) {
    const digits = m[1]!.replace(/\D/g, '');
    const ok = m[1]!.startsWith('+') ? digits.length >= 9 && digits.length <= 15 : (digits.length === 8 && /^[2467]/.test(digits)) || (digits.length === 11 && digits.startsWith('371'));
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 14);
    if (ok && !new RegExp(`^\\s*${CUR}`, 'i').test(after)) { out.phone = m[1]!.replace(/\s+/g, ' ').trim(); break; }
  }
  return out;
}

const entities = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const htmlText = (h: string) => entities(h.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ').trim();

export interface ChannelPost { id: number; text: string; date: string }
/** Посты из HTML страницы t.me/s/<канал>, от старых к новым. */
export function parseChannelHtml(html: string): ChannelPost[] {
  const out: ChannelPost[] = [];
  for (const part of html.split('tgme_widget_message_wrap').slice(1)) {
    const id = /data-post="[^"/]+\/(\d+)"/.exec(part)?.[1];
    const text = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(part)?.[1];
    const date = /<time[^>]*datetime="([^"]+)"/.exec(part)?.[1];
    if (id && text && date && !Number.isNaN(Date.parse(date))) out.push({ id: Number(id), text: htmlText(text), date: new Date(date).toISOString().slice(0, 10) });
  }
  return out;
}

export function postToAd(channel: string, p: ChannelPost): AdCandidate | null {
  if (!isSiteRequest(p.text)) return null;
  const c = extractContacts(p.text, channel);
  const first = p.text.split('\n').map((l) => l.trim()).find((l) => l.length > 3) ?? p.text;
  return { source: 'telegram', extId: `${channel}/${p.id}`, title: first.slice(0, 140), org: `@${channel}`, url: `https://t.me/${channel}/${p.id}`, publishedAt: p.date, budget: extractBudget(p.text), details: p.text, ...c };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Последние посты канала (до 3 страниц, пока посты не станут старше допустимого возраста). */
export async function fetchChannel(fetchFn: FetchFn, channel: string, now: Date, maxAgeDays: number, pages = 8): Promise<AdCandidate[]> {
  const out: AdCandidate[] = [];
  const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString().slice(0, 10);
  let before: number | undefined;
  for (let i = 0; i < pages; i++) {
    const res = await fetchFn(`https://t.me/s/${channel}${before ? `?before=${before}` : ''}`, { headers: { 'user-agent': 'LeadHunter/0.1 (public channel preview)' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`канал недоступен (${res.status})`);
    const html = await res.text();
    const posts = parseChannelHtml(html);
    if (!posts.length) { if (i === 0) throw new Error('нет публичных постов (канал закрыт, это группа или адрес неверный)'); break; }
    for (const p of posts) { const ad = p.date >= cutoff ? postToAd(channel, p) : null; if (ad) out.push(ad); }
    const oldest = posts.reduce((a, b) => (a.id < b.id ? a : b));
    if (oldest.date < cutoff || oldest.id <= 1) break;
    before = oldest.id;
    await sleep(process.env.VITEST ? 0 : 800);
  }
  return out;
}

// ---------- База ----------

export function insertAd(db: Db, c: AdCandidate, now: Date, maxAgeDays: number): 'created' | 'duplicate' | 'old' {
  if (c.source !== 'manual') {
    if (Date.parse(c.publishedAt) < now.getTime() - maxAgeDays * 86_400_000) return 'old';
    if (c.deadline && c.deadline < day(now)) return 'old';
  }
  const r = db.prepare(`INSERT OR IGNORE INTO ads (source, ext_id, title, org, url, deadline, published_at, email, phone, tg, budget, details, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(c.source, c.extId, c.title.slice(0, 300), c.org?.slice(0, 200) ?? null, c.url, c.deadline ?? null, c.publishedAt, c.email ?? null, c.phone ?? null, c.tg ?? null, c.budget ?? null, c.details?.slice(0, 900) ?? null, now.toISOString());
  return r.changes ? 'created' : 'duplicate';
}

export interface RefreshReport { created: number; duplicates: number; old: number; errors: string[] }

export async function refreshAds(db: Db, fetchFn: FetchFn, now: Date, maxAgeDays: number, channels: string[] = []): Promise<RefreshReport> {
  const rep: RefreshReport = { created: 0, duplicates: 0, old: 0, errors: [] };
  const sources: [string, () => Promise<AdCandidate[]>][] = [
    ['IUB', () => fetchIub(fetchFn, now)],
    ...channels.map((ch): [string, () => Promise<AdCandidate[]>] => [`@${ch}`, () => fetchChannel(fetchFn, ch, now, maxAgeDays)]),
  ];
  for (const [name, run] of sources) {
    try {
      for (const c of await run()) {
        const r = insertAd(db, c, now, maxAgeDays);
        if (r === 'created') rep.created++; else if (r === 'old') rep.old++; else rep.duplicates++;
      }
    } catch (e) {
      rep.errors.push(`${name}: ${e instanceof Error ? e.message : 'ошибка'}`);
    }
  }
  prune(db, now, maxAgeDays);
  return rep;
}

/** Старые неинтересные объявления стираются, сохранённые остаются. */
export function prune(db: Db, now: Date, maxAgeDays: number): number {
  const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
  return db.prepare("DELETE FROM ads WHERE status != 'saved' AND source != 'manual' AND created_at < ?").run(cutoff).changes;
}

export const getAd = (db: Db, id: number) => db.prepare('SELECT * FROM ads WHERE id = ?').get(id) as Ad | undefined;
export function setAdStatus(db: Db, id: number, status: Ad['status']): boolean {
  return db.prepare('UPDATE ads SET status = ? WHERE id = ?').run(status, id).changes > 0;
}
export function deleteAd(db: Db, id: number): boolean { return db.prepare('DELETE FROM ads WHERE id = ?').run(id).changes > 0; }

/** Листание: 'n' только новые, 'a' новые и сохранённые. Просроченные по сроку подачи не показываются. */
export type AdScope = 'n' | 'a';
const scopeSql = (sc: AdScope) => (sc === 'n' ? "status = 'new'" : "status != 'dismissed'") + ' AND (deadline IS NULL OR deadline >= ?)';
const today = (now: Date) => day(now);
export const adCount = (db: Db, sc: AdScope, now: Date) => (db.prepare(`SELECT COUNT(*) n FROM ads WHERE ${scopeSql(sc)}`).get(today(now)) as { n: number }).n;
export const adFirst = (db: Db, sc: AdScope, now: Date) => db.prepare(`SELECT * FROM ads WHERE ${scopeSql(sc)} ORDER BY id DESC LIMIT 1`).get(today(now)) as Ad | undefined;
export function adNeighbor(db: Db, sc: AdScope, now: Date, id: number, dir: 'newer' | 'older'): Ad | undefined {
  const op = dir === 'older' ? '<' : '>', ord = dir === 'older' ? 'DESC' : 'ASC';
  return db.prepare(`SELECT * FROM ads WHERE ${scopeSql(sc)} AND id ${op} ? ORDER BY id ${ord} LIMIT 1`).get(today(now), id) as Ad | undefined;
}
export const adPosition = (db: Db, sc: AdScope, now: Date, id: number) =>
  (db.prepare(`SELECT COUNT(*) n FROM ads WHERE ${scopeSql(sc)} AND id >= ?`).get(today(now), id) as { n: number }).n;
export const unnotifiedAds = (db: Db, now: Date) => db.prepare(`SELECT * FROM ads WHERE status = 'new' AND notified_at IS NULL AND source != 'manual' AND (deadline IS NULL OR deadline >= ?) ORDER BY id`).all(today(now)) as Ad[];
export const markAdsNotified = (db: Db, ids: number[], now: Date) => { const st = db.prepare('UPDATE ads SET notified_at = ? WHERE id = ?'); db.transaction(() => ids.forEach((i) => st.run(now.toISOString(), i)))(); };

/** Вручную добавленная ссылка (например, объявление с ss.lv, которое бот сам не читает). */
export function parseManual(text: string): { url: string; title: string } | null {
  const m = /(https?:\/\/[^\s]+)/i.exec(text.trim());
  if (!m) return null;
  let u: URL;
  try { u = new URL(m[1]!); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const note = text.replace(m[1]!, '').trim().replace(/\s+/g, ' ');
  return { url: u.toString(), title: (note || u.hostname + u.pathname).slice(0, 200) };
}
