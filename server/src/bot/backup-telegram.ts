import { InputFile, type Api } from 'grammy';

export const BACKUP_FILENAME = 'leadhunter-backup.db';
const MAX_BYTES = 19 * 1024 * 1024; // Bot API: файл для скачивания не больше 20 МБ

/** Отправляет копию в чат владельца, закрепляет её и удаляет предыдущую. Возвращает id нового сообщения. */
export async function uploadBackup(api: Api, chatId: number, buf: Buffer, prevMessageId?: number): Promise<{ messageId: number; pinned: boolean }> {
  if (buf.length > MAX_BYTES) throw new Error('База слишком большая для резервной копии в Telegram (больше 19 МБ)');
  const m = await api.sendDocument(chatId, new InputFile(buf, BACKUP_FILENAME), {
    caption: 'Резервная копия LeadHunter. Не удаляйте: из неё бот восстанавливается после перезапуска.',
    disable_notification: true,
  });
  let pinned = true;
  await api.pinChatMessage(chatId, m.message_id, { disable_notification: true }).catch(() => { pinned = false; });
  if (prevMessageId && prevMessageId !== m.message_id) await api.deleteMessage(chatId, prevMessageId).catch(() => {});
  return { messageId: m.message_id, pinned };
}

/** Находит закреплённую копию в чате и скачивает её. */
export async function downloadBackup(api: Api, token: string, chatId: number, apiRoot = 'https://api.telegram.org'): Promise<{ buf: Buffer; messageId: number } | null> {
  const chat = (await api.getChat(chatId)) as { pinned_message?: { message_id: number; document?: { file_id: string; file_name?: string; file_size?: number } } };
  const doc = chat.pinned_message?.document;
  if (!doc || doc.file_name !== BACKUP_FILENAME) return null;
  if ((doc.file_size ?? 0) > MAX_BYTES) throw new Error('Резервная копия слишком большая');
  const file = await api.getFile(doc.file_id);
  if (!file.file_path) return null;
  const res = await fetch(`${apiRoot}/file/bot${token}/${file.file_path}`);
  if (!res.ok) throw new Error(`Не удалось скачать копию: ${res.status}`);
  return { buf: Buffer.from(await res.arrayBuffer()), messageId: chat.pinned_message!.message_id };
}
