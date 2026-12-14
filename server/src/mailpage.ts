import type { Db } from './db.js';
import type { SecretStore } from './secrets.js';
import { mayEmail } from './legal.js';
import type { LegalState } from './leads.js';

/** Страница «Открыть письмо в почте»: Telegram не принимает ссылки mailto: в кнопках, поэтому кнопка ведёт сюда, а здесь уже ссылки на почту. */

const enc = encodeURIComponent;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface MailDraft { to: string; subject: string; body: string }

export function mailLinks(m: MailDraft) {
  const body = m.body.replace(/\r?\n/g, '\r\n');
  const q = `to=${enc(m.to)}&subject=${enc(m.subject)}&body=${enc(body)}`;
  return {
    gmailApp: `googlegmail:///co?${q}`,
    mailto: `mailto:${m.to}?subject=${enc(m.subject)}&body=${enc(body)}`,
    gmailWeb: `https://mail.google.com/mail/?view=cm&fs=1&to=${enc(m.to)}&su=${enc(m.subject)}&body=${enc(body)}`,
  };
}

export function renderMailPage(m: MailDraft): string {
  const l = mailLinks(m);
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Письмо</title>
<style>body{font:16px/1.45 -apple-system,Helvetica,Arial,sans-serif;margin:0;padding:20px;background:#0b0b0b;color:#fff}
a.b,button{display:block;width:100%;box-sizing:border-box;margin:10px 0;padding:16px;border:2px solid #fff;border-radius:10px;background:#fff;color:#000;font:700 17px -apple-system,Helvetica,sans-serif;text-align:center;text-decoration:none}
a.b.s,button{background:#0b0b0b;color:#fff}pre{white-space:pre-wrap;word-wrap:break-word;background:#161616;border:1px solid #333;border-radius:10px;padding:14px;font:15px/1.45 -apple-system,Helvetica,sans-serif}
.m{color:#a8a8a8;font-size:14px}</style></head><body>
<p class="m">Кому: ${esc(m.to)}<br>Тема: ${esc(m.subject)}</p>
<a class="b" href="${esc(l.gmailApp)}">Открыть в приложении Gmail</a>
<a class="b s" href="${esc(l.mailto)}">Открыть в приложении «Почта»</a>
<a class="b s" href="${esc(l.gmailWeb)}">Gmail в браузере</a>
<button id="c" type="button">Скопировать текст</button>
<pre id="t">${esc(m.body)}</pre>
<p class="m">Письмо откроется готовым, останется нажать «Отправить». Бот ничего не отправляет сам.</p>
<script>document.getElementById('c').onclick=function(){var t=document.getElementById('t').innerText;var b=this;(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){b.textContent='Скопировано'},function(){var r=document.createRange();r.selectNode(document.getElementById('t'));getSelection().removeAllRanges();getSelection().addRange(r);b.textContent='Выделено, нажмите «Копировать»'})}</script>
</body></html>`;
}

export const signLetter = (secrets: SecretStore, id: number) => secrets.sign(`mail:${id}`);

/** Адрес страницы письма с подписью: без неё чужие номера писем открыть нельзя. */
export const mailUrl = (base: string, secrets: SecretStore, id: number) => `${base.replace(/\/+$/, '')}/m/${id}?t=${signLetter(secrets, id)}`;

/** Разбор запроса /m/<id>?t=<подпись>. Возвращает готовый ответ или null, если путь не наш. */
export function handleMailRequest(db: Db, secrets: SecretStore, rawUrl: string): { status: number; html: string } | null {
  const m = /^\/m\/(\d{1,9})\?(?:.*&)?t=([0-9a-f]{24})(?:&.*)?$/.exec(rawUrl);
  if (!/^\/m\//.test(rawUrl)) return null;
  const deny = { status: 404, html: '<!doctype html><meta charset="utf-8"><p>Ссылка недействительна. Откройте письмо в боте заново.</p>' };
  if (!m) return deny;
  const id = Number(m[1]);
  const sig = signLetter(secrets, id);
  if (sig.length !== m[2]!.length || sig !== m[2]) return deny;
  const r = db.prepare(
    `SELECT l.subject, l.body, l.channel, d.email, d.legal_state, d.status FROM letters l JOIN leads d ON d.id = l.lead_id WHERE l.id = ?`,
  ).get(id) as { subject: string; body: string; channel: string; email: string | null; legal_state: LegalState; status: string } | undefined;
  if (!r || (r.channel !== 'email' && r.channel !== 'email_re') || !r.email || !mayEmail(r.legal_state) || r.status === 'declined' || r.status === 'noreply') return deny;
  return { status: 200, html: renderMailPage({ to: r.email, subject: r.subject, body: r.body }) };
}
