// Приём: один проход long polling'а — от getUpdates до записанных файлов
// задач. Состояние на диске (Task 1), классификация (Task 3), очередь
// исходящих (Task 5) — отсюда только их склейка.
import { existsSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { INBOX_DIR } from './paths.mjs';
import { readOffset, readTask, updateTask, writeOffset, writeTask, listTasks } from './store.mjs';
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
 * @param {import('./store.mjs').Task} task
 * @param {import('./store.mjs').Attachment|null} attachment
 * @returns {import('./store.mjs').Attachment[]}
 */
function appendAttachment(task, attachment) {
  const current = task.attachments ?? [];
  return attachment ? [...current, attachment] : current;
}

/**
 * Дата голосового для поиска расшифровки. Голосовым бывает и ответ на вопрос, и
 * часть альбома — а voiceDate до этого выставлялся только при создании задачи,
 * и промпт в таких случаях отправлял сессию искать расшифровку около
 * 1970-01-01.
 *
 * @param {import('./store.mjs').Task} task
 * @param {import('./store.mjs').NormalizedMessage} msg
 * @param {import('./store.mjs').Attachment|null} attachment
 * @returns {number|null}
 */
function voiceDateAfter(task, msg, attachment) {
  return attachment?.kind === 'voice' ? msg.date : (task.voiceDate ?? null);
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
      // Чужой отправитель/чат: не качаем его файлы и не создаём задачу. В лог
      // пишем причину — иначе непонятно, кого и почему демон не слушает.
      console.log(`intake: игнорирую сообщение ${msg.messageId} от ${msg.fromId} в ${msg.chatId} — ${decision.reason}`);
      await writeOffset(raw.update_id + 1);
      continue;
    }

    const { attachment, rejected } = await downloadAttachment(botApi, msg, cfg);
    if (rejected) {
      // '❌' не входит в фиксированный список эмодзи, которые Telegram разрешает
      // боту ставить реакцией (REACTION_INVALID на всём остальном) — отсюда 👎.
      console.log(`intake: вложение сообщения ${msg.messageId} больше ${cfg.maxFileMb} МБ — не беру`);
      await botApi.setMessageReaction(msg.chatId, msg.messageId, '👎');
      await enqueue({
        chatId: cfg.chatId,
        text: `Файл в сообщении ${msg.messageId} больше ${cfg.maxFileMb} МБ — пришли его иначе.`,
        replyToMessageId: msg.messageId,
      });
      await writeOffset(raw.update_id + 1);
      continue;
    }

    // Задача, к которой classify отнёс сообщение, могла исчезнуть между
    // listTasks и этим местом (руками поправили, диск подвёл). Без проверки
    // дальше был бы TypeError, а offset бы не сдвинулся — и приём вставал бы
    // на этом сообщении навсегда.
    const target = decision.taskId ? await readTask(decision.taskId) : null;
    if (decision.taskId && target === null) {
      console.error(`intake: задача ${decision.taskId} исчезла, сообщение ${msg.messageId} пропускаю`);
      await writeOffset(raw.update_id + 1);
      continue;
    }

    if (decision.action === 'reply') {
      const task = target;
      // task.text не трогаем: это постановка задачи, а не последнее сказанное
      // слово. Ответ уезжает в replies, иначе «почини кнопку» превратилось бы
      // в «да» и сессия получила бы задачу «да».
      await updateTask(task, {
        replies: [...(task.replies ?? []), msg.text],
        attachments: appendAttachment(task, attachment),
        messageIds: [...task.messageIds, msg.messageId],
        voiceDate: voiceDateAfter(task, msg, attachment),
        state: 'running',
      });
      console.log(`intake: сообщение ${msg.messageId} — ответ на вопрос по задаче ${task.id}`);
    } else if (decision.action === 'album') {
      const task = target;
      await updateTask(task, {
        text: msg.text && !task.text ? msg.text : task.text,
        attachments: appendAttachment(task, attachment),
        messageIds: [...task.messageIds, msg.messageId],
        voiceDate: voiceDateAfter(task, msg, attachment),
      });
      console.log(`intake: сообщение ${msg.messageId} — часть альбома задачи ${task.id}`);
    } else if (decision.action === 'ambiguous') {
      const task = target;
      await updateTask(task, { pendingAmbiguous: { message: msg, attachment } });
      console.log(`intake: сообщение ${msg.messageId} — непонятно, ответ или новая задача; решит сессия задачи ${task.id}`);
    } else {
      // 'new'
      const task = createTaskFromMessage(msg, attachment);
      await writeTask(task);
      console.log(`task ${task.id}: создана (claimed)`);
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
