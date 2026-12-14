// Рисует картинки разделов меню бота (чёрно-белый стиль). Запуск описан в tools/README.md.
// Нужны: playwright (браузер Chromium) и шрифт Inter: npm i @fontsource/inter, путь к files в FONT_DIR.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const FONT_DIR = process.env.FONT_DIR;
const OUT = process.env.OUT_DIR ?? path.resolve('server/assets/menu');
if (!FONT_DIR) throw new Error('Задайте FONT_DIR: папка node_modules/@fontsource/inter/files');
const font = (w, subset) => `data:font/woff2;base64,${fs.readFileSync(path.join(FONT_DIR, `inter-${subset}-${w}-normal.woff2`)).toString('base64')}`;
const faces = ['latin', 'cyrillic'].flatMap((s) => [400, 800, 900].map((w) => {
  const range = s === 'latin' ? 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+2074,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD' : 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116';
  return `@font-face{font-family:Inter;font-weight:${w};src:url(${font(w, s)}) format('woff2');unicode-range:${range}}`;
})).join('\n');

const W = 'stroke="#fff" stroke-width="3" fill="none" stroke-linecap="square"';
const motifs = {
  home: `<g ${W}><rect x="110" y="110" width="280" height="280" transform="rotate(45 250 250)"/><rect x="160" y="160" width="180" height="180" transform="rotate(45 250 250)"/><rect x="205" y="205" width="90" height="90" transform="rotate(45 250 250)"/></g><rect x="232" y="232" width="36" height="36" fill="#fff" transform="rotate(45 250 250)"/>`,
  leads: `<g ${W}><rect x="90" y="70" width="330" height="240"/><rect x="60" y="130" width="330" height="240"/></g><rect x="30" y="190" width="330" height="240" fill="#0b0b0b" stroke="#fff" stroke-width="3"/><g stroke="#fff" stroke-width="3"><line x1="70" y1="250" x2="260" y2="250"/><line x1="70" y1="290" x2="320" y2="290"/><line x1="70" y1="330" x2="200" y2="330"/></g><rect x="70" y="372" width="90" height="26" fill="#fff"/>`,
  all: `<g ${W} transform="scale(.86) translate(20 10)">${Array.from({ length: 16 }, (_, i) => { const x = 40 + (i % 4) * 120, y = 40 + Math.floor(i / 4) * 120; return `<rect x="${x}" y="${y}" width="90" height="90" ${[0, 3, 5, 6, 9, 12, 15].includes(i) ? 'fill="#fff"' : ''}/>`; }).join('')}</g>`,
  search: `<g ${W}><circle cx="240" cy="240" r="200"/><circle cx="240" cy="240" r="130"/><circle cx="240" cy="240" r="60"/><line x1="240" y1="20" x2="240" y2="460"/><line x1="20" y1="240" x2="460" y2="240"/></g><circle cx="240" cy="240" r="16" fill="#fff"/>`,
  cities: `<g stroke="#fff" stroke-width="3"><line x1="90" y1="110" x2="260" y2="200"/><line x1="260" y1="200" x2="420" y2="90"/><line x1="260" y1="200" x2="200" y2="380"/><line x1="200" y1="380" x2="400" y2="400"/><line x1="90" y1="110" x2="70" y2="320"/><line x1="70" y1="320" x2="200" y2="380"/></g><g fill="#0b0b0b" stroke="#fff" stroke-width="3"><circle cx="90" cy="110" r="22"/><circle cx="420" cy="90" r="22"/><circle cx="70" cy="320" r="22"/><circle cx="400" cy="400" r="22"/></g><circle cx="260" cy="200" r="46" fill="#fff"/><circle cx="200" cy="380" r="28" fill="#fff"/>`,
  settings: `<g stroke="#fff" stroke-width="3"><line x1="40" y1="120" x2="460" y2="120"/><line x1="40" y1="240" x2="460" y2="240"/><line x1="40" y1="360" x2="460" y2="360"/></g><g stroke="#0b0b0b" stroke-width="6" fill="#fff"><circle cx="150" cy="120" r="30"/><circle cx="330" cy="240" r="30"/><circle cx="240" cy="360" r="30"/></g>`,
  ads: `<g ${W}><rect x="40" y="60" width="200" height="250"/><rect x="270" y="60" width="190" height="160" fill="#fff"/><rect x="270" y="250" width="190" height="160"/><rect x="40" y="340" width="200" height="70"/></g><g stroke="#fff" stroke-width="3"><line x1="70" y1="120" x2="210" y2="120"/><line x1="70" y1="165" x2="190" y2="165"/><line x1="70" y1="210" x2="210" y2="210"/></g><circle cx="140" cy="60" r="12" fill="#fff"/><circle cx="365" cy="60" r="12" fill="#0b0b0b" stroke="#fff" stroke-width="3"/><circle cx="365" cy="250" r="12" fill="#fff"/>`,
  keys: `<g ${W}><circle cx="150" cy="240" r="95"/><circle cx="150" cy="240" r="38"/><line x1="245" y1="240" x2="450" y2="240"/><line x1="380" y1="240" x2="380" y2="320"/><line x1="440" y1="240" x2="440" y2="300"/></g><circle cx="150" cy="240" r="14" fill="#fff"/>`,
  status: `<g stroke="#fff" stroke-width="3"><line x1="30" y1="420" x2="470" y2="420"/></g><rect x="60" y="330" width="60" height="90" fill="#fff"/><rect x="150" y="270" width="60" height="150" fill="none" stroke="#fff" stroke-width="3"/><rect x="240" y="200" width="60" height="220" fill="#fff"/><rect x="330" y="130" width="60" height="290" fill="none" stroke="#fff" stroke-width="3"/><rect x="420" y="60" width="50" height="360" fill="#fff"/>`,
  letter: `<g ${W}><rect x="40" y="110" width="420" height="290"/><polyline points="40,110 250,285 460,110"/><line x1="40" y1="400" x2="200" y2="250"/><line x1="460" y1="400" x2="300" y2="250"/></g><rect x="205" y="90" width="90" height="14" fill="#fff"/>`,
  help: `<g ${W}><circle cx="250" cy="250" r="200"/></g><text x="250" y="365" font-family="Inter" font-weight="900" font-size="300" fill="#fff" text-anchor="middle">?</text>`,
  done: `<g ${W}><circle cx="250" cy="250" r="200"/></g><polyline points="150,260 225,335 355,175" stroke="#fff" stroke-width="14" fill="none" stroke-linecap="square"/>`,
  sent: `<g ${W}><rect x="40" y="140" width="270" height="200"/><polyline points="40,140 175,260 310,140"/></g><g stroke="#fff" stroke-width="3"><line x1="330" y1="240" x2="470" y2="240"/><line x1="350" y1="290" x2="440" y2="290"/><line x1="370" y1="190" x2="430" y2="190"/></g><polyline points="420,200 470,240 420,280" stroke="#fff" stroke-width="14" fill="none" stroke-linecap="square"/>`,
  reminders: `<g ${W}><circle cx="250" cy="250" r="190"/><circle cx="250" cy="250" r="140"/></g><g stroke="#fff" stroke-width="14" stroke-linecap="square"><line x1="250" y1="250" x2="250" y2="130"/><line x1="250" y1="250" x2="335" y2="300"/></g><g fill="#fff"><rect x="242" y="76" width="16" height="30"/><rect x="242" y="394" width="16" height="30"/><rect x="76" y="242" width="30" height="16"/><rect x="394" y="242" width="30" height="16"/></g><circle cx="250" cy="250" r="16" fill="#fff"/>`,
  finished: `<g ${W}><rect x="50" y="70" width="90" height="90" fill="#fff"/><rect x="50" y="205" width="90" height="90" fill="#fff"/><rect x="50" y="340" width="90" height="90"/></g><g stroke="#fff" stroke-width="3"><line x1="180" y1="115" x2="450" y2="115"/><line x1="180" y1="250" x2="400" y2="250"/><line x1="180" y1="385" x2="450" y2="385"/></g><g stroke="#0b0b0b" stroke-width="10" fill="none" stroke-linecap="square"><polyline points="68,115 90,138 124,92"/><polyline points="68,250 90,273 124,227"/></g>`,
  input: `<g ${W}><rect x="30" y="170" width="440" height="140"/></g><line x1="70" y1="240" x2="250" y2="240" stroke="#fff" stroke-width="3"/><rect x="262" y="205" width="12" height="70" fill="#fff"/><g stroke="#fff" stroke-width="3"><line x1="30" y1="380" x2="300" y2="380"/><line x1="30" y1="420" x2="200" y2="420"/></g>`,
};

const screens = [
  ['home', 'Меню', 'Всё управление здесь'],
  ['leads', 'Новые лиды', 'Листайте кнопками'],
  ['all', 'Все лиды', 'Весь найденный список'],
  ['ads', 'Объявления', 'Закупки и вакансии'],
  ['search', 'Поиск', 'Карты и открытые данные'],
  ['cities', 'Города', 'Где искать клиентов'],
  ['settings', 'Настройки', 'Лимиты, язык, тихие часы'],
  ['keys', 'Ключи', 'Подключения и доступы'],
  ['status', 'Статус', 'Лимиты и расходы'],
  ['sent', 'Отправленные', 'Ждём ответа, пора напомнить'],
  ['reminders', 'Напоминания', 'Ответили или нет'],
  ['finished', 'Выполнено', 'Лиды, которые ответили'],
  ['letter', 'Письмо', 'Текст и черновик в Gmail'],
  ['help', 'Помощь', 'Как это работает'],
  ['done', 'Готово', 'Действие выполнено'],
  ['input', 'Ввод', 'Отправьте ответ сообщением'],
];

const html = (key, title, sub, i) => `<!doctype html><meta charset="utf-8"><style>${faces}
*{margin:0;box-sizing:border-box}body{width:1280px;height:640px;background:#0b0b0b;color:#fff;font-family:Inter,sans-serif;position:relative;overflow:hidden}
.grid{position:absolute;inset:0;background-image:linear-gradient(#171717 1px,transparent 1px),linear-gradient(90deg,#171717 1px,transparent 1px);background-size:80px 80px}
.top{position:absolute;left:64px;right:64px;top:48px;display:flex;justify-content:space-between;font-size:15px;font-weight:800;letter-spacing:.42em;color:#8c8c8c}
.rule{position:absolute;left:64px;right:64px;top:88px;height:2px;background:#fff}
.title{position:absolute;left:64px;bottom:128px;font-weight:900;font-size:${title.length > 11 ? 84 : title.length > 8 ? 104 : 124}px;letter-spacing:-.045em;line-height:1}
.sub{position:absolute;left:68px;bottom:70px;font-size:28px;font-weight:400;color:#a8a8a8;letter-spacing:.01em}
.motif{position:absolute;right:64px;top:112px;width:500px;height:500px}
.num{position:absolute;right:64px;bottom:44px;font-size:15px;font-weight:800;letter-spacing:.3em;color:#6e6e6e}
</style><div class="grid"></div><div class="top"><span>LEADHUNTER</span><span>${String(i + 1).padStart(2, '0')} / ${String(screens.length).padStart(2, '0')}</span></div><div class="rule"></div>
<svg class="motif" viewBox="0 0 500 500">${motifs[key]}</svg><div class="title">${title}</div><div class="sub">${sub}</div><div class="num">B / W</div>`;

fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
for (const [i, [key, title, sub]] of screens.entries()) {
  await page.setContent(html(key, title, sub, i));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(OUT, `${key}.png`) });
  console.log('готово', key);
}
await browser.close();
