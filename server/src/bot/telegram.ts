import { Bot, InlineKeyboard } from 'grammy';
import type { BotCtx, Reply } from './core.js';
import { handleCallback, handleText } from './core.js';

/** Тонкий адаптер: вся логика в core.ts. Здесь только отправка и приём. */
export function createTelegram(token: string, buildCtx: (send: BotCtx['send']) => BotCtx, log: (m: string) => void = console.log, apiRoot?: string) {
  const bot = new Bot(token, apiRoot ? { client: { apiRoot } } : undefined);

  const toKeyboard = (r: Reply) => {
    if (!r.buttons) return undefined;
    const kb = new InlineKeyboard();
    r.buttons.forEach((row, i) => { row.forEach((b) => (b.url ? kb.url(b.text, b.url) : kb.text(b.text, b.data ?? 'noop'))); if (i < r.buttons!.length - 1) kb.row(); });
    return kb;
  };

  const send: BotCtx['send'] = async (chatId, r) => {
    if (!r.text) return;
    await bot.api.sendMessage(chatId, r.text.slice(0, 4000), {
      parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: toKeyboard(r), disable_notification: r.silent,
    });
  };

  const ctx = buildCtx(send);

  bot.on('message:text', async (m) => {
    const chatId = m.chat.id;
    if (m.chat.type !== 'private') return;
    const replies = await handleText(ctx, chatId, m.message.text);
    for (const r of replies) {
      if (r.deleteIncoming) await m.api.deleteMessage(chatId, m.message.message_id).catch(() => log('Не удалось удалить сообщение с ключом, удалите вручную'));
      await send(chatId, r);
    }
  });

  bot.on('callback_query:data', async (q) => {
    const chatId = q.from.id;
    const replies = await handleCallback(ctx, chatId, q.callbackQuery.data);
    const toast = replies.find((r) => r.toast)?.toast;
    await q.answerCallbackQuery(toast ? { text: toast } : undefined).catch(() => {});
    for (const r of replies) {
      if (r.clearButtons) await q.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      if (r.edit && r.text) await q.editMessageText(r.text, { parse_mode: 'HTML', reply_markup: toKeyboard(r) }).catch(() => {});
      else if (r.text) await send(chatId, r);
    }
  });

  bot.catch((e) => log(`Ошибка бота: ${e.error instanceof Error ? e.error.message : String(e.error)}`));
  return { bot, send, ctx };
}
