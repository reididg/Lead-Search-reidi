import { randomUUID } from 'node:crypto';
import { ImapFlow } from 'imapflow';

export interface MailMessage { from: string; to: string; subject: string; body: string; date?: Date; attachment?: { filename: string; contentType: string; data: Buffer } }

const b64Lines = (b: Buffer) => (b.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
const encodeWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const noCrlf = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** Собирает письмо в формате RFC 5322. Заголовки очищены от переводов строк (защита от подмены заголовков). */
export function buildMime(m: MailMessage): Buffer {
  const date = (m.date ?? new Date()).toUTCString().replace('GMT', '+0000');
  const domain = m.from.split('@')[1] ?? 'localhost';
  const head = [
    `From: ${noCrlf(m.from)}`,
    `To: ${noCrlf(m.to)}`,
    `Subject: ${encodeWord(noCrlf(m.subject))}`,
    `Date: ${date}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  const body = m.body.replace(/\r?\n/g, '\r\n');
  if (!m.attachment) {
    return Buffer.from([...head, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Lines(Buffer.from(body, 'utf8')), ''].join('\r\n'));
  }
  const boundary = `lh-${randomUUID()}`;
  const a = m.attachment;
  const name = noCrlf(a.filename).replace(/"/g, '');
  return Buffer.from([
    ...head, `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Lines(Buffer.from(body, 'utf8')), '',
    `--${boundary}`, `Content-Type: ${a.contentType}; name="${name}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${name}"`, '', b64Lines(a.data), '',
    `--${boundary}--`, '',
  ].join('\r\n'));
}

/** Минимальный интерфейс клиента IMAP: так проще подменять в тестах. */
export interface ImapLike {
  connect(): Promise<void>;
  list(): Promise<{ path: string; specialUse?: string }[]>;
  append(path: string, content: Buffer, flags?: string[]): Promise<unknown>;
  logout(): Promise<void>;
}
export type ImapFactory = (user: string, pass: string) => ImapLike;

export const realImap: ImapFactory = (user, pass) =>
  new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user, pass }, logger: false }) as unknown as ImapLike;

const explain = (e: unknown): string => {
  const x = e as { authenticationFailed?: boolean; responseText?: string; code?: string; message?: string };
  if (x?.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|Application-specific password/i.test(`${x?.responseText} ${x?.message}`)) {
    return 'Gmail не принял вход. Проверьте адрес и пароль приложения (/key gmail, /key gmailpass); в аккаунте должна быть включена двухэтапная защита.';
  }
  if (x?.code === 'ETIMEDOUT' || x?.code === 'ENOTFOUND' || x?.code === 'ECONNREFUSED') return `Не удалось связаться с imap.gmail.com (${x.code}).`;
  return `Gmail вернул ошибку: ${String(x?.responseText ?? x?.message ?? 'неизвестная').slice(0, 120)}`;
};

/** Кладёт письмо в «Черновики» Gmail. Отправка никогда не выполняется автоматически. */
export async function saveDraft(user: string, pass: string, msg: MailMessage, factory: ImapFactory = realImap, timeoutMs = 25_000): Promise<void> {
  const client = factory(user, pass);
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('Gmail не ответил за 25 секунд. Возможно, хостинг блокирует доступ к почте: откройте письмо кнопкой «Открыть письмо в почте».')), timeoutMs); });
  try {
    await Promise.race([(async () => {
      await client.connect();
      const boxes = await client.list();
      const drafts = boxes.find((b) => b.specialUse === '\\Drafts')?.path ?? '[Gmail]/Drafts';
      await client.append(drafts, buildMime(msg), ['\\Draft', '\\Seen']);
    })(), limit]);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('Gmail не ответил')) throw e;
    throw new Error(explain(e));
  } finally {
    clearTimeout(timer);
    // Если соединение зависло, выход тоже может зависнуть: ждём его недолго.
    await Promise.race([client.logout().catch(() => {}), new Promise<void>((r) => setTimeout(r, 3000).unref())]);
  }
}
