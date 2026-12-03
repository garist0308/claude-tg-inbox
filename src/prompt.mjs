// Текст промптов для claude -p. Чистые функции строк — ни сети, ни диска.
//
// Протокол TASK_STATE: последняя строка видимого вывода сессии обязана быть
// одной из:
//   TASK_STATE: done
//   TASK_STATE: asking <messageId>
//   TASK_STATE: failed <причина>
//   TASK_STATE: new_task   (только на разрешении неоднозначности, см. ниже)
// Это единственный канал, которым raннер (Task 8) узнаёт, чем кончился ход —
// --output-format json не даёт ничего другого машиночитаемого про итог.

/**
 * @typedef {import('./store.mjs').Task} Task
 */

const PROTOCOL = `Когда закончишь ход, последней строкой своего ответа напиши ровно одно:
  TASK_STATE: done               — задача выполнена и отчёт уже отправлен в группу через tg-say
  TASK_STATE: asking <messageId> — задал вопрос через tg-say и ждёшь ответа; <messageId> — что вернул tg-say
  TASK_STATE: failed <причина>   — не вышло, кратко почему
Больше ничего после этой строки быть не должно. Вопросы и отчёты — только через bin/tg-say.mjs, не через mcp__telegram__telegram_send_message (он запрещён хуком).`;

/**
 * Промпт для новой (или продолжаемой после ответа) задачи.
 *
 * @param {Task} task
 * @param {import('./config.mjs').Config} cfg
 * @returns {string}
 */
export function buildTaskPrompt(task, cfg) {
  const parts = [];
  parts.push(`Задача из Telegram-группы «${cfg.groupTitle}». Текст сообщения:\n${task.text || '(текста нет)'}`);

  if (task.attachments.length > 0) {
    parts.push('Вложения (абсолютные пути):');
    for (const a of task.attachments) {
      parts.push(`  - [${a.kind}] ${a.path}`);
    }
  }

  const hasVoice = task.attachments.some((a) => a.kind === 'voice');
  if (hasVoice) {
    parts.push(
      `Среди вложений есть голосовое. У бота и у личного аккаунта в этой группе разные message_id ` +
      `для одного и того же сообщения — расшифровку НЕЛЬЗЯ искать по id. Вызови ` +
      `mcp__telegram__telegram_read_messages с peer: "${cfg.chatId}", expect_title: "${cfg.groupTitle}", и найди ` +
      `среди последних сообщений то, где isVoice: true, а date совпадает (±5 секунд) с ` +
      `${new Date(task.voiceDate * 1000).toISOString()}. Текст — в поле transcript.`,
    );
  }

  parts.push(`Работай в репозитории ${cfg.repoPath}.`);
  parts.push(PROTOCOL);

  return parts.join('\n\n');
}

/**
 * Промпт для возобновлённой сессии, когда интейк увидел сообщение без реплая
 * при висящем вопросе и не может сам решить, ответ это или новая задача.
 *
 * @param {string} incomingText Текст (или расшифровка) нового сообщения.
 * @param {import('./config.mjs').Config} cfg
 * @returns {string}
 */
export function buildClassifyPrompt(incomingText, cfg) {
  return [
    `Пока ты ждал ответа на свой вопрос, в группе «${cfg.groupTitle}» появилось новое сообщение без реплая на твой вопрос:`,
    `«${incomingText}»`,
    `Это может быть ответом на твой вопрос, а может быть не связанной с ним новой задачей — реши сам.`,
    `Если это ОТВЕТ — продолжай исходную работу как обычно и закончи ход как всегда (см. протокол ниже).`,
    `Если это НЕ ОТВЕТ, а отдельная новая задача — не делай вообще ничего (ни одного инструмента), ` +
      `выведи ровно одну строку "TASK_STATE: new_task" и больше ничего.`,
    PROTOCOL,
  ].join('\n\n');
}
