import { describe, expect, it } from 'vitest';
import { makeDb, fakeFetch, jsonResponse } from './helpers.js';
import { setupBot, paired, dataOf, screen } from './botharness.js';
import { DEFAULT_CHANNELS, CHANNEL_SEED_VERSION, seedChannels, adCount, adFirst, adNeighbor, extractBudget, extractContacts, fetchChannel, fetchIub, insertAd, isSiteRequest, isWebTitle, parseChannelHtml, parseChannelName, parseIubDay, parseManual, postToAd, prune, refreshAds, unnotifiedAds, markAdsNotified, getAd, type AdCandidate } from '../src/ads.js';
import { createBackup, restoreFrom } from '../src/backup.js';
import { openDb } from '../src/db.js';

const NOW = new Date('2026-12-13T10:00:00Z');
const notice = (o: Record<string, unknown>) => ({
  name: 'Mājaslapas izstrāde', cpvType: '72413000-8', additionalCpvType: [], noticeType: 'pil-contract', identifier: 'id-1', procurementProcedureIdentifier: 'PROC-1',
  organizationData: { name: 'Jelgavas novada dome', internetAddress: 'https://jelgava.lv', websiteURIClient: 'https://eis.gov.lv/p/1' },
  contactPoint: { electronicMail: 'iepirkumi@jelgava.lv', telephone: '+371 63000000' },
  tenderingProcess: { documentsURL: 'https://www.eis.gov.lv/EKEIS/Procurement/1', deadlineReceiptTendersEndDate: '2026-12-30T12:00:00+02:00' }, lots: [], ...o,
});
const cand = (o: Partial<AdCandidate> = {}): AdCandidate => ({ source: 'iub', extId: 'A', title: 'Mājaslapa', url: 'https://x.lv/1', publishedAt: '2026-12-12', ...o });

describe('фильтры объявлений', () => {
  it('сайты и веб-услуги проходят, веб-камеры и прочее нет', () => {
    expect(isWebTitle('Tīmekļvietnes izstrāde un uzturēšana')).toBe(true);
    expect(isWebTitle('Iestādes MĀJASLAPAS atjaunošana')).toBe(true);
    expect(isWebTitle('Virtuālās realitātes briļļu un web kameras piegāde')).toBe(false);
    expect(isWebTitle('Ceļu remonts')).toBe(false);
  });
});

describe('закупки IUB', () => {
  it('берёт открытые закупки по CPV и по названию, срок и контакты читаются', () => {
    const r = parseIubDay([notice({}), notice({ procurementProcedureIdentifier: 'P2', name: 'Vietnes izstrāde', cpvType: '79000000-4' })], '2026-12-12');
    expect(r).toHaveLength(2);
    expect(r[0]!.budget).toBeUndefined();
    expect(r[0]).toMatchObject({ source: 'iub', extId: 'PROC-1', title: 'Mājaslapas izstrāde', org: 'Jelgavas novada dome', deadline: '2026-12-30', email: 'iepirkumi@jelgava.lv', phone: '+371 63000000', url: 'https://www.eis.gov.lv/EKEIS/Procurement/1' });
  });
  it('итоги, договоры и изменения, а также чужие темы отбрасываются', () => {
    const r = parseIubDay([notice({ noticeType: 'pil-concluded-contract' }), notice({ noticeType: 'pil-award' }), notice({ name: 'Ceļu remonts', cpvType: '45000000-7' }), notice({ name: 'Web kameras', cpvType: '30200000-1' }), 'мусор', null], '2026-12-12');
    expect(r).toEqual([]);
    expect(parseIubDay({ not: 'array' }, '2026-12-12')).toEqual([]);
  });
  it('срок в формате дд/мм/гггг тоже понимается', () => {
    const r = parseIubDay([notice({ tenderingProcess: { deadlineTimeComment: '18/12/2026' } })], '2026-12-12');
    expect(r[0]!.deadline).toBe('2026-12-18');
  });
  it('скачивает файлы за последние дни; отсутствующий файл не ошибка', async () => {
    const f = fakeFetch((url) => (url.endsWith('/13-12-2026.json') ? jsonResponse([notice({})]) : jsonResponse({}, 404)));
    const r = await fetchIub(f, NOW);
    expect(r).toHaveLength(1);
    expect(f.calls.map((c) => c.url)).toEqual([
      'https://open.iub.gov.lv/data/notice/2026/12/13-12-2026.json', 'https://open.iub.gov.lv/data/notice/2026/12/12-12-2026.json', 'https://open.iub.gov.lv/data/notice/2026/12/11-12-2026.json',
    ]);
  });
});

const post = (id: number, text: string, date = '2026-12-12') => `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="zakazy_lv/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div><div class="tgme_widget_message_footer"><a class="tgme_widget_message_date" href="https://t.me/zakazy_lv/${id}"><time datetime="${date}T09:15:00+00:00" class="time">09:15</time></a></div></div></div>`;
const page = (...posts: string[]) => `<html><body><div class="tgme_widget_message_history">${posts.join('\n')}</div></body></html>`;

const YES = [
 'Нужен сайт для кафе в Риге, бюджет 500 €',
 'Нужна помощь с созданием сайта для моей мастерской',
 'Необходимо сделать интернет-магазин на WooCommerce',
 'Требуется разработать лендинг для стоматологии, оплата 300 евро',
 'Ищу веб-дизайнера для редизайна сайта, фриланс',
 'Ищем разработчика сайта на проект, бюджет обсуждаем',
 'Хочу заказать сайт-визитку для салона красоты',
 'Кто сможет сделать сайт на Тильде? Срочно',
 'Кто делает сайты? Нужен корпоративный сайт для строительной компании',
 'Подскажите, сколько стоит сделать сайт для небольшого бизнеса в Латвии?',
 'Посоветуйте, кто может сделать лендинг недорого',
 'Задача: перенести сайт с WordPress на Shopify. Оплата 400 €',
 'Нужен верстальщик на разовый проект, макет в Figma, 200 евро',
 'Нужно доработать сайт на Битрикс, добавить форму заказа',
 'Надо обновить сайт компании, старый не открывается на телефоне',
 'Ищу программиста для создания интернет-магазина, бюджет до 1500 €',
 'Требуется специалист по Wordpress, нужно починить сайт',
 'Срочно нужен человек, чтобы собрать лендинг на Tilda. 5к руб',
 'Нужна страница в интернете для моего бизнеса. Кто возьмется?',
 'Vajag mājaslapu frizētavai, budžets 300 EUR. Zvanīt +37126123456',
 'Meklēju cilvēku, kas uztaisīs mājas lapu manam uzņēmumam',
 'Nepieciešams interneta veikals ar Woocommerce, cena līdz 1000 eur',
 'Vajadzīga mājaslapa kafejnīcai. Kas var izveidot?',
 'Cik maksā uztaisīt mājaslapu nelielam uzņēmumam?',
 'Meklējam izstrādātāju mūsu tīmekļvietnes atjaunošanai, līgums uz projektu',
 'Lūdzu ieteikt kādu, kas taisa mājaslapas, vajag landing lapu',
 'Vēlos pasūtīt vizītkartes lapu savam bizness',
 'Jāizveido interneta veikals, kas var palīdzēt?',
 'Need a website for my restaurant, budget $800. DM me',
 'Looking for a web developer to redesign our company site, freelance',
 'Looking for someone to build a Shopify store, budget 1000 EUR',
 'Hiring a freelancer to create a landing page, one-time project',
 'Anyone who can build a WordPress site? Need quote',
 'How much for a simple website for a small business in Riga?',
 'We need a new website for our clinic. Budget 2000 €, contact info@clinic.lv',
 'Разработка лендинга на Tilda для компании\nНужно создать лендинг с формой\n\nОплата: 10-15 000 ₽\nПишите @gotoisland',
 'Заказ: интернет-магазин одежды. Бюджет 2к евро',
 'Помогите с сайтом: не работает форма обратной связи на WordPress',
 'Хочу сделать сайт для своей фирмы, не знаю с чего начать, подскажите',
 'нужен веб-разработчик для создания веб-приложения, проект на 2 месяца',
'сайт нужен срочно','Нужен сайт для кафе','Кто-нибудь делал сайты на Webflow? Нужна помощь','ищу того, кто сделает сайт для магазина','Vajag web lapu uzņēmumam','Mājaslapas izveide uzņēmumam. Budžets 500 eur','Нужен дизайн сайта (Figma), 300 евро','Looking for a Wix expert to fix my website',"Hi! I need help with my WordPress website, it's down",'Заказчик ищет исполнителя на создание сайта','Создание сайта для автосервиса. Бюджет 800. Контакты @x_user','Нужен сайт на WordPress. Кто готов?','Ищу студию для разработки сайта, бюджет 3000 евро','Требуется переделать сайт, он старый и медленный','Vajadzīgs interneta veikals ar maksājumu integrāciju','Нужен интернет магазин на Шопифай, срочно','Мне нужен сайт-портфолио для фотографа','Need an e-commerce store built on Shopify. Budget 1500 EUR','Нужна доработка сайта — добавить корзину и оплату','Пожалуйста, посоветуйте веб-студию в Риге для создания сайта'
];
const NO = [
 'Делаю сайты под ключ от 90 €. Портфолио в профиле. Пишите в лс',
 'Предлагаю создать лендинг за 150 €, скидка 10% до конца месяца',
 'Ищу заказы на разработку сайтов, опыт 5 лет',
 'Вам нужен сайт? Закажите у нас, разработка от 99 €',
 'Нужен сайт? Мы создаём сайты и интернет-магазины под ключ',
 'Вакансия: нужен веб-разработчик в штат, зарплата 2000 €, офис в Риге',
 'Ищем front-end разработчика full-time, зарплата от 3000 €',
 'Es veidoju mājaslapas, piedāvāju pakalpojumus un atlaides',
 'Vai jums vajag mājaslapu? Mūsu komanda izstrādā lapas no 99 EUR',
 'We offer website design and development. Need a website? Contact us',
 'I will build your website, portfolio available. Hire me',
 'Looking for clients: web design freelancer available for projects',
 'Нужна машина на выходные, пишите',
 'Продам ноутбук, недорого, 300 евро',
 'Вакансия: ищем администратора в салон, полная занятость',
 'Курс по созданию сайтов на Tilda, запишитесь со скидкой',
 'Погода сегодня хорошая, сайт Погоды недоступен',
 'Резюме: веб-дизайнер, ищу работу, опыт 3 года',
 'Ищу работу веб-разработчиком, готов на удалёнку',
 'Hello everyone',
];

describe('заказчики: распознавание объявлений', () => {
  it('просьба сделать сайт проходит на русском, латышском и английском', () => {
    expect(isSiteRequest('Нужен сайт для кафе в Риге, бюджет 500 €. Писать @ivan_riga')).toBe(true);
    expect(isSiteRequest('Требуется разработать интернет-магазин на WooCommerce, до 1200 евро')).toBe(true);
    expect(isSiteRequest('Vajag mājaslapu frizētavai, budžets 300 EUR. Zvanīt +37126123456')).toBe(true);
    expect(isSiteRequest('Кто работает с Тильдой?\n\nЗадача: перенести сайт с Битрикса на Тильду, оплата 15 000 ₽. Пишите @designer_riga')).toBe(true);
    expect(extractBudget('Оплата: 10-15 000 ₽')).toBe('10-15000 ₽');
    expect(isSiteRequest('Looking for a developer to build a website for my restaurant, budget $800')).toBe(true);
  });
  it('полнота: ни одна из ' + YES.length + ' реальных формулировок заказа не пропускается', () => {
    const missed = YES.filter((t) => !isSiteRequest(t));
    expect(missed).toEqual([]);
  });
  it('точность: реклама исполнителей, поиск работы, вакансии и посторонние темы отбрасываются', () => {
    const wrong = NO.filter((t) => isSiteRequest(t));
    expect(wrong).toEqual([]);
  });
  it('реклама исполнителей и вакансии отбрасываются', () => {
    expect(isSiteRequest('Делаю сайты под ключ, портфолио в профиле. Нужен сайт? Пишите')).toBe(false);
    expect(isSiteRequest('Предлагаю создать лендинг за 90 €, скидка 10%')).toBe(false);
    expect(isSiteRequest('Ищу заказы на разработку сайтов, опыт 5 лет')).toBe(false);
    expect(isSiteRequest('Вакансия: нужен веб-разработчик в штат, зарплата 2000 €')).toBe(false);
    expect(isSiteRequest('Es veidoju mājaslapas, piedāvāju pakalpojumus')).toBe(false);
    expect(isSiteRequest('We offer website design. Need a website? Contact us')).toBe(false);
    expect(isSiteRequest('Нужна машина на выходные')).toBe(false);
    expect(isSiteRequest('сайт')).toBe(false);
  });
});

describe('заказчики: бюджет и контакты', () => {
  it('бюджет в разных записях', () => {
    expect(extractBudget('Нужен сайт, бюджет 500 €')).toBe('500 €');
    expect(extractBudget('Сайт за 300-500 евро')).toBe('300-500 €');
    expect(extractBudget('Сайт, до 1 200 EUR')).toBe('до 1200 €');
    expect(extractBudget('Budget: $800 for a landing')).toBe('800 $');
    expect(extractBudget('Vajag lapu, 250 eur')).toBe('250 €');
    expect(extractBudget('бюджет 700, сроки горят')).toBe('700 (валюта не указана)');
    expect(extractBudget('Нужен сайт, цену обсудим')).toBeUndefined();
    expect(extractBudget('Звоните 26123456, нужен сайт')).toBeUndefined();
    expect(extractBudget('Лендинг за 5к руб')).toBe('5000 ₽');
    expect(extractBudget('Магазин, бюджет 2к евро')).toBe('2000 €');
    expect(extractBudget('Сайт от 300 до 500 €')).toBe('от 300-500 €');
    expect(extractBudget('Нужен сайт, 800 грн')).toBe('800 ₴');
    expect(extractBudget('два сайта: лендинг, бюджет 20–30 тыс.')).toBe('20000-30000 (валюта не указана)');
    expect(extractBudget('бюджет 2 сайта')).toBeUndefined();
  });
  it('контакты: почта, телефон, Telegram; собственный канал и боты не считаются', () => {
    const c = extractContacts('Пишите @zakazy_lv или @Ivan_Riga, почта Ivan@Firma.lv, тел +371 26 123 456', 'zakazy_lv');
    expect(c).toEqual({ email: 'ivan@firma.lv', tg: '@Ivan_Riga', phone: '+371 26 123 456' });
    expect(extractContacts('Звоните 26123456', 'x').phone).toBe('26123456');
    expect(extractContacts('Цена 25000000 евро, @helper_bot', 'x')).toEqual({});
    expect(extractContacts('Контакт: https://t.me/anna_design', 'zakazy_lv').tg).toBe('@anna_design');
    expect(extractContacts('Телеграм: maria_riga, нужен сайт', 'x').tg).toBe('@maria_riga');
    expect(extractContacts('Пишите в WhatsApp https://wa.me/37129000000', 'x').phone).toBe('+37129000000');
    expect(extractContacts('Звоните 371 26123456', 'x').phone).toBe('371 26123456');
    expect(extractContacts('Контакт: https://t.me/s/zakazy_lv', 'zakazy_lv').tg).toBeUndefined();
  });
});

describe('Telegram-каналы', () => {
  it('имя канала из ссылки, @имени и просто имени', () => {
    expect(parseChannelName('https://t.me/zakazy_lv')).toBe('zakazy_lv');
    expect(parseChannelName('t.me/s/zakazy_lv/123')).toBe('zakazy_lv');
    expect(parseChannelName('@Zakazy_LV')).toBe('Zakazy_LV');
    expect(parseChannelName('zakazy_lv')).toBe('zakazy_lv');
    expect(parseChannelName('не канал')).toBeNull();
    expect(parseChannelName('https://t.me/+AbCdEfGh1234')).toBeNull();
  });
  it('разбор страницы: id, текст с переносами и сущностями, дата', () => {
    const html = page(post(10, 'Нужен сайт<br/>для &quot;Кафе&quot; &amp; бара, <a href="https://t.me/ivan_riga">@ivan_riga</a>', '2026-12-11'), '<div class="tgme_widget_message_wrap"><div data-post="zakazy_lv/11"></div></div>');
    expect(parseChannelHtml(html)).toEqual([{ id: 10, text: 'Нужен сайт\nдля "Кафе" & бара, @ivan_riga', date: '2026-12-11' }]);
  });
  it('пост превращается в объявление с бюджетом и контактами; без контакта тоже сохраняется', () => {
    const ok = postToAd('zakazy_lv', { id: 5, date: '2026-12-12', text: 'Нужен сайт для салона красоты\nБюджет 400 €\nПисать @anna_beauty' });
    expect(ok).toMatchObject({ source: 'telegram', extId: 'zakazy_lv/5', title: 'Нужен сайт для салона красоты', org: '@zakazy_lv', url: 'https://t.me/zakazy_lv/5', budget: '400 €', tg: '@anna_beauty' });
    expect(postToAd('zakazy_lv', { id: 6, date: '2026-12-12', text: 'Нужен сайт для салона красоты, бюджет 400 €' })).toMatchObject({ budget: '400 €' });
    expect(postToAd('zakazy_lv', { id: 6, date: '2026-12-12', text: 'Нужен сайт для салона красоты, бюджет 400 €' })!.tg).toBeUndefined();
    expect(postToAd('zakazy_lv', { id: 7, date: '2026-12-12', text: 'Погода хорошая' })).toBeNull();
  });
  it('канал читается постранично, пока посты не станут старыми', async () => {
    const f = fakeFetch((url) => ({
      ok: true, status: 200, json: async () => ({}),
      text: async () => (url.includes('before=20')
        ? page(post(19, 'Нужен сайт, звоните +37126123456', '2026-12-09'), post(18, 'Нужен сайт старый, @old_one', '2026-10-01'))
        : page(post(20, 'Нужен сайт для кафе, бюджет 500 €, @ivan_riga', '2026-12-12'), post(21, 'Погода хорошая'))),
    }) as never);
    const r = await fetchChannel(f, 'zakazy_lv', NOW, 14);
    expect(r.map((a) => a.extId)).toEqual(['zakazy_lv/20', 'zakazy_lv/19']);
    expect(f.calls[1]!.url).toBe('https://t.me/s/zakazy_lv?before=20');
    expect(f.calls).toHaveLength(2);
  });
  it('закрытый или неверный канал даёт понятную ошибку', async () => {
    const empty = fakeFetch(() => ({ ok: true, status: 200, json: async () => ({}), text: async () => '<html>Preview unavailable</html>' }) as never);
    await expect(fetchChannel(empty, 'closed_one', NOW, 14)).rejects.toThrow(/нет публичных постов/);
    await expect(fetchChannel(fakeFetch(() => jsonResponse({}, 404)), 'nope_nope', NOW, 14)).rejects.toThrow(/404/);
  });
});

describe('база объявлений', () => {
  it('дубликаты не создаются, старые и просроченные отбрасываются', () => {
    const h = makeDb();
    expect(insertAd(h.db, cand(), NOW, 14)).toBe('created');
    expect(insertAd(h.db, cand(), NOW, 14)).toBe('duplicate');
    expect(insertAd(h.db, cand({ extId: 'B', publishedAt: '2026-11-01' }), NOW, 14)).toBe('old');
    expect(insertAd(h.db, cand({ extId: 'C', deadline: '2026-12-01' }), NOW, 14)).toBe('old');
    expect(adCount(h.db, 'n', NOW)).toBe(1);
  });
  it('просроченные по сроку подачи не показываются; листание и порядок', () => {
    const h = makeDb();
    for (const [i, d] of [[1, '2026-12-20'], [2, '2026-12-12'], [3, undefined]] as const) insertAd(h.db, cand({ extId: String(i), title: `T${i}`, deadline: d }), new Date('2026-12-10T00:00:00Z'), 14);
    expect(adCount(h.db, 'n', NOW)).toBe(2);
    const first = adFirst(h.db, 'n', NOW)!;
    expect(first.title).toBe('T3');
    expect(adNeighbor(h.db, 'n', NOW, first.id, 'older')!.title).toBe('T1');
    expect(adNeighbor(h.db, 'n', NOW, first.id, 'newer')).toBeUndefined();
  });
  it('уведомления: не отправленные ранее, ручные не считаются', () => {
    const h = makeDb();
    insertAd(h.db, cand(), NOW, 14);
    insertAd(h.db, cand({ source: 'manual', extId: 'm' }), NOW, 14);
    const list = unnotifiedAds(h.db, NOW);
    expect(list).toHaveLength(1);
    markAdsNotified(h.db, list.map((a) => a.id), NOW);
    expect(unnotifiedAds(h.db, NOW)).toHaveLength(0);
  });
  it('очистка стирает старые обычные объявления, сохранённые и ручные остаются', () => {
    const h = makeDb();
    insertAd(h.db, cand({ extId: '1' }), new Date('2026-10-01T00:00:00Z'), 400);
    insertAd(h.db, cand({ extId: '2' }), new Date('2026-10-01T00:00:00Z'), 400);
    insertAd(h.db, cand({ source: 'manual', extId: 'm' }), new Date('2026-10-01T00:00:00Z'), 14);
    h.db.prepare("UPDATE ads SET status = 'saved' WHERE ext_id = '2'").run();
    expect(prune(h.db, NOW, 14)).toBe(1);
    expect((h.db.prepare('SELECT COUNT(*) n FROM ads').get() as { n: number }).n).toBe(2);
  });
  it('обновление: сбой одного источника не мешает другому', async () => {
    const h = makeDb();
    const chan = (url: string) => (url.includes('t.me/s/') ? { ok: true, status: 200, json: async () => ({}), text: async () => page(post(7, 'Нужен сайт для кафе, бюджет 500 €, @ivan_riga')) } as never : undefined);
    const f = fakeFetch((url) => chan(url) ?? jsonResponse({}, 500));
    const rep = await refreshAds(h.db, f, NOW, 14, ['zakazy_lv']);
    expect(rep.created).toBe(1);
    expect(rep.errors).toEqual([]);
    const f2 = fakeFetch((url) => (url.includes('t.me/s/') ? jsonResponse({}, 503) : jsonResponse([notice({})])));
    const rep2 = await refreshAds(h.db, f2, NOW, 14, ['zakazy_lv']);
    expect(rep2.created).toBe(1);
    expect(rep2.errors[0]).toMatch(/@zakazy_lv.*503/);
    expect(getAd(h.db, 1)).toMatchObject({ budget: '500 €', tg: '@ivan_riga', org: '@zakazy_lv' });
  });
  it('ссылка вручную: только http(s), пометка становится названием', () => {
    expect(parseManual('https://www.ss.lv/msg/1.html нужен сайт для кафе')).toEqual({ url: 'https://www.ss.lv/msg/1.html', title: 'нужен сайт для кафе' });
    expect(parseManual('javascript:alert(1)')).toBeNull();
    expect(parseManual('просто текст')).toBeNull();
    expect(parseManual('https://ss.lv/a')!.title).toBe('ss.lv/a');
  });
  it('резервная копия переносит объявления', async () => {
    const h = makeDb();
    insertAd(h.db, cand(), NOW, 14);
    const fresh = openDb(':memory:');
    restoreFrom(fresh, await createBackup(h.db));
    expect(adCount(fresh, 'n', NOW)).toBe(1);
  });
});

describe('объявления в меню', () => {
  const seed = (t: ReturnType<typeof setupBot>) => {
    const d = new Date().toISOString().slice(0, 10);
    insertAd(t.db, cand({ extId: '1', title: 'Первое', publishedAt: d }), new Date(), 14);
    insertAd(t.db, cand({ extId: '2', title: 'Второе <b>', org: 'Dome', deadline: '2099-01-01', email: 'a@b.lv', publishedAt: d }), new Date(), 14);
  };
  it('кнопка на главной показывает счётчик, раздел листается одной карточкой', async () => {
    const t = await paired(setupBot());
    seed(t);
    const home = screen(await t.say('x'));
    expect(dataOf(home)).toContain('d:n');
    expect(JSON.stringify(home.buttons)).toContain('Объявления (2)');
    const c1 = screen(await t.cb('d:n'));
    expect(c1.image).toBe('ads');
    expect(c1.text).toContain('Второе &lt;b&gt;');
    expect(c1.text).toContain('Срок подачи: <b>01.01.2099</b>');
    expect(c1.text).toContain('Объявление 1 из 2');
    expect((c1.buttons ?? []).flat().some((b) => b.url === 'https://x.lv/1')).toBe(true);
    const older = dataOf(c1).find((d) => d.startsWith('dn:n:older'))!;
    expect(screen(await t.cb(older)).text).toContain('Первое');
    expect((await t.cb(`dn:n:newer:${getAd(t.db, 2)!.id}`))[0]).toEqual({ toast: 'Это самое новое объявление' });
  });
  it('скрыть показывает следующее; сохранить переключается; пустой список', async () => {
    const t = await paired(setupBot());
    seed(t);
    const r = await t.cb('dh:2:n');
    expect(r[0]).toEqual({ toast: 'Скрыто' });
    expect(screen(r).text).toContain('Первое');
    const s = screen(await t.cb('ds:1:n'));
    expect(s.text).toContain('Сохранено');
    expect(getAd(t.db, 1)!.status).toBe('saved');
    expect(screen(await t.cb('d:n')).text).toMatch(/Новых объявлений нет/);
    expect(screen(await t.cb('d:a')).text).toContain('Первое');
    await t.cb('ds:1:a');
    expect(getAd(t.db, 1)!.status).toBe('new');
  });
  it('добавление ссылки: проверяется и сохраняется', async () => {
    const t = await paired(setupBot());
    await t.cb('da');
    expect(screen(await t.say('нет ссылки')).text).toMatch(/Не вижу ссылки/);
    expect(t.ctx.pending.has(111)).toBe(true);
    const r = screen(await t.say('https://www.ss.lv/msg/x.html нужен сайт кафе'));
    expect(r.text).toContain('нужен сайт кафе');
    expect(r.text).toContain('Ссылка добавлена');
    const ad = getAd(t.db, 1)!;
    expect(ad).toMatchObject({ source: 'manual', status: 'saved' });
    await t.cb('da'); await t.say('https://www.ss.lv/msg/x.html');
    expect((t.db.prepare('SELECT COUNT(*) n FROM ads').get() as { n: number }).n).toBe(1);
  });
  it('чужой чат объявления не открывает; настройка включает и выключает', async () => {
    const t = await paired(setupBot());
    expect(await t.cb('d:n', 222)).toEqual([]);
    await t.cb('se:ads');
    expect(t.settings().notify.adsEnabled).toBe(false);
  });
  it('карточка показывает бюджет и контакты, есть кнопка «Написать»', async () => {
    const t = await paired(setupBot());
    insertAd(t.db, { ...cand({ source: 'telegram', extId: 'c/1', title: 'Нужен сайт для кафе', org: '@c', tg: '@ivan_riga', phone: '+371 26 123 456', email: 'a@b.lv', budget: '500 €', details: 'Нужен сайт для кафе <b>', publishedAt: new Date().toISOString().slice(0, 10) }) }, new Date(), 14);
    const r = screen(await t.cb('d:n'));
    expect(r.text).toContain('Бюджет: <b>500 €</b>');
    expect(r.text).toContain('Telegram: @ivan_riga');
    expect(r.text).toContain('Телефон: +371 26 123 456');
    expect(r.text).toContain('Нужен сайт для кафе &lt;b&gt;');
    expect((r.buttons ?? []).flat().find((b) => b.text === 'Написать @ivan_riga')?.url).toBe('https://t.me/ivan_riga');
  });
  it('каналы: добавление проверяет канал и сразу показывает найденное; удаление', async () => {
    const html = page(post(3, 'Нужен сайт для кафе, бюджет 500 €, @ivan_riga', new Date().toISOString().slice(0, 10)));
    const t = await paired(setupBot((url) => (url.includes('t.me/s/') ? ({ ok: true, status: 200, json: async () => ({}), text: async () => html } as never) : jsonResponse({}))));
    expect(screen(await t.cb('dc')).text).toMatch(/Каналов пока нет/);
    await t.cb('dca');
    expect(screen(await t.say('не канал')).text).toMatch(/Не похоже на имя канала/);
    const r = screen(await t.say('https://t.me/zakazy_lv'));
    expect(r.text).toContain('Добавил @zakazy_lv');
    expect(r.text).toContain('новых: 1');
    expect(t.settings().ads.channels).toEqual(['zakazy_lv']);
    expect(adCount(t.db, 'n', new Date())).toBe(1);
    await t.cb('dca');
    expect(screen(await t.say('@ZAKAZY_LV')).text).toMatch(/уже в списке/);
    expect(screen(await t.cb('dcd:0')).text).toContain('Убрал @zakazy_lv');
    expect(t.settings().ads.channels).toEqual([]);
  });
  it('закрытый канал не добавляется', async () => {
    const t = await paired(setupBot(() => ({ ok: true, status: 200, json: async () => ({}), text: async () => '<html></html>' }) as never));
    await t.cb('dca');
    expect(screen(await t.say('closed_one')).text).toMatch(/Не получилось прочитать @closed_one/);
    expect(t.settings().ads.channels).toEqual([]);
    expect(t.ctx.pending.has(111)).toBe(true);
  });
});

describe('стартовые каналы объявлений', () => {
  it('добавляет найденные каналы один раз и не возвращает удалённые', () => {
    const first = seedChannels([], 0);
    expect(first).not.toBeNull();
    expect(first!.channels).toEqual(DEFAULT_CHANNELS.map((c) => c.name));
    expect(first!.version).toBe(CHANNEL_SEED_VERSION);
    // повторно ничего не меняется
    expect(seedChannels(first!.channels, first!.version)).toBeNull();
    // пользователь удалил один канал: он не возвращается
    expect(seedChannels(['zakaz_design'], first!.version)).toBeNull();
  });
  it('не дублирует уже добавленный вручную канал и не трогает чужие', () => {
    const r = seedChannels(['Zakaz_Design', 'mychan_1'], 0)!;
    expect(r.channels).toContain('mychan_1');
    expect(r.channels.filter((c) => c.toLowerCase() === 'zakaz_design')).toHaveLength(1);
  });
});
