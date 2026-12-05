// Разбор сырых апдейтов Telegram и решение, что с ними делать — чистые функции,
// без сети и без диска. Store (Task 1) и intake (Task 6) используют их, сами
// они ни о Bot API, ни о файлах ничего не знают.

/**
 * @typedef {import('./store.mjs').NormalizedMessage} NormalizedMessage
 * @typedef {import('./store.mjs').Task} Task
 * @typedef {import('./store.mjs').Attachment} Attachment
 */

/**
 * Сырой апдейт в наш вид. null для всего, что не message (join/leave/правки —
 * вне области этого проекта).
 *
 * @param {object} rawUpdate
 * @returns {NormalizedMessage|null}
 */
export function normalizeUpdate(rawUpdate) {
  const m = rawUpdate?.message;
  if (!m) return null;

  return {
    messageId: String(m.message_id),
    chatId: m.chat.id,
    fromId: m.from?.id,
    date: m.date,
    text: m.text ?? m.caption ?? '',
    mediaGroupId: m.media_group_id != null ? String(m.media_group_id) : null,
    replyToMessageId: m.reply_to_message ? String(m.reply_to_message.message_id) : null,
    attachment: extractAttachment(m),
  };
}

/**
 * Одно вложение сообщения: самое крупное фото, документ или голосовое.
 * Сообщение с несколькими типами разом Telegram не присылает.
 *
 * @param {object} message Сырое сообщение Telegram.
 * @returns {{ kind: 'photo'|'document'|'voice', fileId: string, fileSize: number|null }|null}
 */
function extractAttachment(message) {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    // photo — массив PhotoSize по возрастанию качества, самое крупное последнее.
    const largest = message.photo[message.photo.length - 1];
    return { kind: 'photo', fileId: largest.file_id, fileSize: largest.file_size ?? null };
  }
  if (message.document) {
    return { kind: 'document', fileId: message.document.file_id, fileSize: message.document.file_size ?? null };
  }
  if (message.voice) {
    return { kind: 'voice', fileId: message.voice.file_id, fileSize: message.voice.file_size ?? null };
  }
  return null;
}

/**
 * Строит свежую задачу из сообщения. Единственное место, где Task создаётся
 * из сообщения, — intake (новое сообщение) и daemon (повышение pendingAmbiguous
 * до настоящей задачи) оба зовут эту функцию, а не собирают объект вручную.
 *
 * @param {NormalizedMessage} message
 * @param {Attachment|null} attachment
 * @returns {Task}
 */
export function createTaskFromMessage(message, attachment) {
  return {
    id: message.messageId,
    state: 'claimed',
    chatId: message.chatId,
    messageIds: [message.messageId],
    mediaGroupId: message.mediaGroupId,
    text: message.text,
    replies: [],
    attachments: attachment ? [attachment] : [],
    voiceDate: attachment?.kind === 'voice' ? message.date : null,
    sessionId: null,
    askMessageId: null,
    ambiguousResolutions: 0,
    attempts: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pendingAmbiguous: null,
  };
}

/**
 * @typedef {
 *   { action: 'ignore', reason: string } |
 *   { action: 'reply', taskId: string } |
 *   { action: 'album', taskId: string } |
 *   { action: 'ambiguous', taskId: string } |
 *   { action: 'new', remindTaskId: string|null }
 * } Decision
 */

/**
 * Решает, что делать с новым сообщением, глядя на уже существующие задачи.
 * Ничего не пишет и не читает — только разбирает.
 *
 * @param {NormalizedMessage} msg
 * @param {{ tasks: Task[], ownerId: number, chatId: number, maxAmbiguousResolutions: number }} ctx
 * @returns {Decision}
 */
export function classify(msg, ctx) {
  if (msg.chatId !== ctx.chatId) {
    return { action: 'ignore', reason: `чужой чат ${msg.chatId}` };
  }
  if (msg.fromId !== ctx.ownerId) {
    return { action: 'ignore', reason: `не владелец (from ${msg.fromId})` };
  }

  if (msg.replyToMessageId != null) {
    // state === 'asking' тоже обязателен: askMessageId не стирается после
    // ответа, и реплай на давно решённый вопрос не должен воскрешать задачу.
    const target = ctx.tasks.find((t) => t.state === 'asking' && t.askMessageId === msg.replyToMessageId);
    if (target) return { action: 'reply', taskId: target.id };
    // Реплай на старое/чужое сообщение бота — не на текущий вопрос. Не считаем
    // это ответом вслепую, падаем дальше в обычную логику new/ambiguous.
  }

  if (msg.mediaGroupId != null) {
    const album = ctx.tasks.find((t) => t.state === 'claimed' && t.mediaGroupId === msg.mediaGroupId);
    if (album) return { action: 'album', taskId: album.id };
  }

  const asking = ctx.tasks.filter((t) => t.state === 'asking');
  if (asking.length === 1) {
    const only = asking[0];
    if (only.ambiguousResolutions < ctx.maxAmbiguousResolutions) {
      return { action: 'ambiguous', taskId: only.id };
    }
    return { action: 'new', remindTaskId: only.id };
  }
  // asking.length === 0 или >= 2: в обоих случаях не к кому однозначно отнести
  // сообщение — два и более висящих вопроса намеренно не различаем (см. риски
  // в дизайн-документе), это просто новая задача.

  return { action: 'new', remindTaskId: null };
}
