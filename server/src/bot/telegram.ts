import { Bot, GrammyError, InlineKeyboard, InputFile } from 'grammy';
import type { BotCtx, Reply } from './core.js';
import { handleCallback, handleText, home } from './menu.js';

export interface TelegramOpts {
  /** Адрес папки с картинками меню (https://.../assets/menu). Без него меню работает без картинок. */
  assetBase?: string;
  /** Меняется при обновлении картинок, чтобы Telegram не показывал старые из кэша. */
  assetVersion?: string;
  /** Сообщения, которые нельзя удалять при очистке (например, резервная копия). */
  keepIds?: () => number[];
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * Тонкий адаптер Telegram. Чат устроен так: одно сообщение-меню (панель), которое бот редактирует,
 * и отдельные уведомления о новых лидах. Всё остальное (ответы, ввод, ключи) бот удаляет из чата.
 */
export function createTelegram(token: string, buildCtx: (send: BotCtx['send']) => BotCtx, log: (m: string) => void = console.log, apiRoot?: string, opts: TelegramOpts = {}) {
  const bot = new Bot(token, apiRoot ? { client: { apiRoot } } : undefined);

  const toKeyboard = (r: Reply) => {
    if (!r.buttons) return undefined;
    const kb = new InlineKeyboard();
    r.buttons.forEach((row, i) => { row.forEach((b) => (b.url ? kb.url(b.text, b.url) : kb.text(b.text, b.data ?? 'noop'))); if (i < r.buttons!.length - 1) kb.row(); });
    return kb;
  };

  const imageUrl = (name?: string) => (name && opts.assetBase ? `${opts.assetBase}/${name}.png?v=${opts.assetVersion ?? '1'}` : undefined);
  const preview = (r: Reply) => {
    const url = imageUrl(r.image);
    return url ? { url, prefer_large_media: true, show_above_text: true } : { is_disabled: true };
  };
  const clip = (t: string) => (t.length > 4000 ? `${t.slice(0, 3990)}…` : t);

  /** Если Telegram не принял разметку, повторяем простым текстом, чтобы меню не пропало из-за одного символа. */
  async function withPlainFallback<T>(fn: (plain: boolean) => Promise<T>): Promise<T> {
    try {
      return await fn(false);
    } catch (e) {
      if (e instanceof GrammyError && /can't parse entities/i.test(e.description)) return fn(true);
      throw e;
    }
  }

  // Уведомления о лидах: отдельные сообщения без картинки.
  const send: BotCtx['send'] = async (chatId, r) => {
    for (const [i, p] of (r.photos ?? []).entries()) {
      const m = await bot.api.sendPhoto(chatId, new InputFile(p.data, `concept-${i + 1}.jpg`), { caption: p.caption, disable_notification: true });
      ctx.update({ telegram: { keepIds: [...ctx.settings().telegram.keepIds, m.message_id].slice(-1000) } });
    }
    if (!r.text) return;
    const m = await withPlainFallback((plain) => bot.api.sendMessage(chatId, plain ? stripTags(clip(r.text!)) : clip(r.text!), {
      ...(plain ? {} : { parse_mode: 'HTML' as const }), link_preview_options: { is_disabled: true }, reply_markup: toKeyboard(r), disable_notification: r.silent,
    }));
    // Запоминаем уведомление, чтобы очистка чата его не удалила.
    ctx.update({ telegram: { keepIds: [...ctx.settings().telegram.keepIds, m.message_id].slice(-1000) } });
  };

  const ctx = buildCtx(send);
  const owner = () => ctx.settings().telegram.ownerId;
  const panelId = () => ctx.settings().telegram.panelId;

  async function sendPanel(chatId: number, r: Reply): Promise<void> {
    const old = panelId();
    const m = await withPlainFallback((plain) => bot.api.sendMessage(chatId, plain ? stripTags(clip(r.text ?? '')) : clip(r.text ?? ''), {
      ...(plain ? {} : { parse_mode: 'HTML' as const }), link_preview_options: preview(r), reply_markup: toKeyboard(r), disable_notification: true,
    }));
    ctx.update({ telegram: { panelId: m.message_id } });
    if (old && old !== m.message_id) await bot.api.deleteMessage(chatId, old).catch(() => {});
  }

  async function editPanel(chatId: number, messageId: number, r: Reply): Promise<void> {
    try {
      await withPlainFallback((plain) => bot.api.editMessageText(chatId, messageId, plain ? stripTags(clip(r.text ?? '')) : clip(r.text ?? ''), {
        ...(plain ? {} : { parse_mode: 'HTML' as const }), link_preview_options: preview(r), reply_markup: toKeyboard(r),
      }));
    } catch (e) {
      if (e instanceof GrammyError && /message is not modified/i.test(e.description)) return;
      // Сообщение удалено или слишком старое: просто создаём меню заново.
      if (e instanceof GrammyError) { await sendPanel(chatId, r); return; }
      throw e;
    }
  }

  /** Показать экран в меню. origin: сообщение, с которого пришло нажатие; если это не само меню (например уведомление), меню переносится вниз. */
  async function showPanel(chatId: number, r: Reply, origin?: number): Promise<void> {
    if (!r.text) return;
    const cur = panelId();
    if (origin !== undefined && origin !== cur) {
      await sendPanel(chatId, r);
      await bot.api.deleteMessage(chatId, origin).catch(() => {});
    } else if (cur) await editPanel(chatId, cur, r);
    else await sendPanel(chatId, r);
  }

  /** Бот не может прочитать историю чата, поэтому удаляет по номерам: сообщения в личном чате нумеруются подряд. */
  async function cleanChat(chatId: number): Promise<number> {
    const probe = await bot.api.sendMessage(chatId, '…', { disable_notification: true });
    const last = probe.message_id;
    await bot.api.deleteMessage(chatId, last).catch(() => {});
    const keep = new Set<number>([...ctx.settings().telegram.keepIds, ...(opts.keepIds?.() ?? [])]);
    const cur = panelId();
    if (cur) keep.add(cur);
    const chat = (await bot.api.getChat(chatId).catch(() => null)) as { pinned_message?: { message_id: number } } | null;
    if (chat?.pinned_message) keep.add(chat.pinned_message.message_id);
    for (let from = 1; from < last; from += 100) {
      const ids: number[] = [];
      for (let id = from; id < Math.min(from + 100, last); id++) if (!keep.has(id)) ids.push(id);
      if (!ids.length) continue;
      await bot.api.deleteMessages(chatId, ids).catch((e) => log(`Очистка: пачка не удалена (${e instanceof Error ? e.message : e})`));
      await new Promise((r) => setTimeout(r, 60));
    }
    return last;
  }
  ctx.cleanChat = cleanChat;

  bot.on('message:text', async (m) => {
    if (m.chat.type !== 'private') return;
    const chatId = m.chat.id;
    const replies = await handleText(ctx, chatId, m.message.text);
    if (chatId === owner()) {
      // Чат остаётся чистым: сообщение владельца (там мог быть ключ) удаляем, ответ показываем в меню.
      await m.api.deleteMessage(chatId, m.message.message_id).catch(() => log('Не удалось удалить сообщение владельца, удалите вручную'));
      for (const r of replies) await showPanel(chatId, r);
    } else {
      for (const r of replies) if (r.text) await bot.api.sendMessage(chatId, stripTags(r.text));
    }
  });

  bot.on('message', async (m) => {
    // Фото, файлы и прочее от владельца в чате не нужны.
    if (m.chat.type === 'private' && m.chat.id === owner()) await m.api.deleteMessage(m.chat.id, m.message.message_id).catch(() => {});
  });

  bot.on('callback_query:data', async (q) => {
    const chatId = q.from.id;
    if (chatId !== owner()) { await q.answerCallbackQuery().catch(() => {}); return; }
    let origin = q.callbackQuery.message?.message_id;
    let answered = false;
    const answer = async (text?: string) => { if (!answered) { answered = true; await q.answerCallbackQuery(text ? { text } : undefined).catch(() => {}); } };
    // Долгие действия (поиск, письмо): снимаем «часики» с кнопки, не дожидаясь конца.
    const timer = setTimeout(() => void answer(), 1500);
    try {
      const show = async (r: Reply) => { await showPanel(chatId, r, origin); origin = panelId() ?? undefined; };
      const replies = await handleCallback(ctx, chatId, q.callbackQuery.data, show);
      clearTimeout(timer);
      await answer(replies.find((r) => r.toast)?.toast);
      for (const r of replies) if (r.text) await show(r);
    } catch (e) {
      clearTimeout(timer);
      // Причину показываем в меню: иначе кнопка молча «ничего не делает», и непонятно почему.
      ctx.notices.push(`Ошибка при нажатии «${q.callbackQuery.data.slice(0, 20)}»: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
      await answer('Ошибка, попробуйте ещё раз');
      throw e;
    }
  });

  bot.catch((e) => log(`Ошибка бота: ${e.error instanceof Error ? e.error.message : String(e.error)}`));

  return {
    bot, send, ctx, showPanel,
    /** Показать главное меню в существующем сообщении (или создать новое). */
    showHome: (chatId: number) => showPanel(chatId, home(ctx)),
  };
}
