// Приём: один проход long polling'а — от getUpdates до записанных файлов
// задач. Состояние на диске (Task 1), классификация (Task 3), очередь
// исходящих (Task 5) — отсюда только их склейка.
import { existsSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { INBOX_DIR } from './paths.mjs';
import { readOffset, readTask, writeOffset, writeTask, listTasks } from './store.mjs';
import { normalizeUpdate, classify, createTaskFromMessage } from './taskmachine.mjs';
import { enqueue } from './outbox.mjs';

const BYTES_PER_MB = 1024 * 1024;

/**
 * Скачивает вложение сообщения, если оно укладывается в лимит размера.
 * Дедупликация: файл, уже лежащий на месте, второй раз не качается — важно
 * при перезапуске демона на середине обработки апдейта.
 *
 * @param {import('./botapi.mjs').BotApi} botApi
 * @param {NormalizedMessage} msg
 * @param {import('./config.mjs').Config} cfg
 * @returns {Promise<{ attachment: import('./store.mjs').Attachment|null, rejected: boolean }>}
 */
async function downloadAttachment(botApi, msg, cfg) {
  if (!msg.attachment) return { attachment: null, rejected: false };

  const { fileId, kind, fileSize } = msg.attachment;
  const limitBytes = cfg.maxFileMb * BYTES_PER_MB;
  if (fileSize != null && fileSize > limitBytes) {
    return { attachment: null, rejected: true };
  }

  const { filePath } = await botApi.getFile(fileId);
  const destPath = join(INBOX_DIR, msg.messageId, basename(filePath));

  if (!existsSync(destPath)) {
    await botApi.downloadFile(filePath, destPath);
    if (fileSize == null) {
      // Telegram не прислал размер заранее — проверяем постфактум и чистим
      // за собой, если файл всё же оказался больше лимита.
      const { size } = await stat(destPath);
      if (size > limitBytes) {
        await unlink(destPath);
        return { attachment: null, rejected: true };
      }
    }
  }

  return { attachment: { path: destPath, kind }, rejected: false };
}

/**
 * Один проход: getUpdates + обработка всего, что вернулось. Отдельная от
 * бесконечного цикла функция — чтобы приём проверялся тестами без реального
 * long polling'а.
 *
 * @param {{ botApi: import('./botapi.mjs').BotApi, cfg: import('./config.mjs').Config }} args
 * @returns {Promise<{ processed: number }>}
 */
export async function runIntakeOnce({ botApi, cfg }) {
  const offset = await readOffset();
  const updates = await botApi.getUpdates(offset, cfg.pollingTimeoutSec);

  let processed = 0;
  for (const raw of updates) {
    const msg = normalizeUpdate(raw);
    if (msg === null) {
      await writeOffset(raw.update_id + 1);
      continue;
    }

    const tasks = await listTasks();
    const decision = classify(msg, {
      tasks,
      ownerId: cfg.ownerId,
      chatId: cfg.chatId,
      maxAmbiguousResolutions: 3,
    });

    if (decision.action === 'ignore') {
      // Чужой отправитель/чат: не качаем его файлы и не создаём задачу.
      await writeOffset(raw.update_id + 1);
      continue;
    }

    const { attachment, rejected } = await downloadAttachment(botApi, msg, cfg);
    if (rejected) {
      // '❌' не входит в фиксированный список эмодзи, которые Telegram разрешает
      // боту ставить реакцией (REACTION_INVALID на всём остальном) — отсюда 👎.
      await botApi.setMessageReaction(msg.chatId, msg.messageId, '👎');
      await enqueue({
        chatId: cfg.chatId,
        text: `Файл в сообщении ${msg.messageId} больше ${cfg.maxFileMb} МБ — пришли его иначе.`,
        replyToMessageId: msg.messageId,
      });
      await writeOffset(raw.update_id + 1);
      continue;
    }

    if (decision.action === 'reply') {
      const task = await readTask(decision.taskId);
      task.text = msg.text || task.text;
      if (attachment) task.attachments.push(attachment);
      task.messageIds.push(msg.messageId);
      task.state = 'running';
      await writeTask(task);
    } else if (decision.action === 'album') {
      const task = await readTask(decision.taskId);
      if (msg.text && !task.text) task.text = msg.text;
      if (attachment) task.attachments.push(attachment);
      task.messageIds.push(msg.messageId);
      await writeTask(task);
    } else if (decision.action === 'ambiguous') {
      const task = await readTask(decision.taskId);
      task.pendingAmbiguous = { message: msg, attachment };
      await writeTask(task);
    } else {
      // 'new'
      const task = createTaskFromMessage(msg, attachment);
      await writeTask(task);
      if (decision.remindTaskId) {
        await enqueue({
          chatId: cfg.chatId,
          text: 'Понял как новую задачу, а по прошлому вопросу всё ещё жду ответа.',
        });
      }
    }

    await botApi.setMessageReaction(msg.chatId, msg.messageId, '👀');
    await writeOffset(raw.update_id + 1);
    processed++;
  }

  return { processed };
}
