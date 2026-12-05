// Текст промптов для claude -p. Чистые функции строк — ни сети, ни диска.
//
// Протокол TASK_STATE: последняя строка видимого вывода сессии обязана быть
// одной из:
//   TASK_STATE: done
//   TASK_STATE: asking <messageId>
//   TASK_STATE: failed <причина>
//   TASK_STATE: new_task   (только на разрешении неоднозначности, см. ниже)
// Это единственный канал, которым раннер (Task 8) узнаёт, чем кончился ход —
// --output-format json не даёт ничего другого машиночитаемого про итог.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {import('./store.mjs').Task} Task
 * @typedef {import('./store.mjs').Attachment} Attachment
 */

/**
 * Абсолютный путь к bin/tg-say.mjs.
 *
 * Это обязано быть абсолютным: cwd сессии — cfg.repoPath, то есть myagent, а
 * tg-say лежит в этом репозитории, про существование которого сессия больше
 * ниоткуда не узнает. Относительный путь «bin/tg-say.mjs» не нашёлся бы, и
 * вся схема «спроси и усни» не работала бы вообще. Путь выводится от места
 * самого файла — тем же приёмом, которым runner находит daemon-settings.json.
 */
export const TG_SAY_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tg-say.mjs');

const PROTOCOL = `Говорить в группу можно ровно одним способом:
  node ${TG_SAY_PATH} "текст"
  node ${TG_SAY_PATH} "текст" --reply-to <messageId>
Путь абсолютный и ведёт в другой репозиторий, не в тот, где ты работаешь: запускай именно так, рядом с собой этот файл не искай. На stdout tg-say печатает {"messageId":"..."} — это id твоего сообщения в группе, и именно он нужен в маркере asking, так что разбери вывод. Одно сообщение — до 4000 символов; длинный отчёт разбей сам.

Когда закончишь ход, последней строкой своего ответа напиши ровно одно:
  TASK_STATE: done               — задача выполнена и отчёт уже отправлен в группу через tg-say
  TASK_STATE: asking <messageId> — задал вопрос через tg-say и ждёшь ответа; <messageId> обязателен, без него задача считается провалившейся
  TASK_STATE: failed <причина>   — не вышло, кратко почему
Больше ничего после этой строки быть не должно. mcp__telegram__telegram_send_message и telegram_send_file запрещены хуком: с личного аккаунта в этой схеме только читают.`;

/**
 * Указание забрать расшифровку голосового через личный аккаунт.
 *
 * @param {import('./config.mjs').Config} cfg
 * @param {number} voiceDate Unix-секунды голосового сообщения.
 * @returns {string}
 */
function voiceLookup(cfg, voiceDate) {
  return (
    `Это голосовое, и расшифровку надо взять самому. У бота и у личного аккаунта в этой группе разные message_id ` +
    `для одного и того же сообщения — искать по id НЕЛЬЗЯ. Вызови ` +
    `mcp__telegram__telegram_read_messages с peer: "${cfg.chatId}", expect_title: "${cfg.groupTitle}", и найди ` +
    `среди последних сообщений то, где isVoice: true, а date совпадает (±5 секунд) с ` +
    `${new Date(voiceDate * 1000).toISOString()}. Текст — в поле transcript.`
  );
}

/**
 * @param {Attachment[]} attachments
 * @returns {string[]}
 */
function attachmentLines(attachments) {
  if (!attachments || attachments.length === 0) return [];
  return ['Вложения (абсолютные пути):', ...attachments.map((a) => `  - [${a.kind}] ${a.path}`)];
}

/**
 * Промпт для задачи. Два разных случая:
 *
 * 1. Новая задача — полная постановка: текст сообщения, вложения, репозиторий.
 * 2. Продолжение после ответа владельца — короткое «вот ответ, продолжай».
 *    Сессия поднимается через --resume, вся её история на месте, и
 *    пересказывать ей задачу заново вокруг слова «да» бессмысленно: ответ
 *    должен читаться как ответ.
 *
 * @param {Task} task
 * @param {import('./config.mjs').Config} cfg
 * @returns {string}
 */
export function buildTaskPrompt(task, cfg) {
  const replies = task.replies ?? [];
  const isContinuation = Boolean(task.sessionId) && replies.length > 0;
  const parts = [];

  if (isContinuation) {
    const answer = replies[replies.length - 1];
    parts.push(`Ты ждал ответа на свой вопрос в группе «${cfg.groupTitle}». Ответ пришёл:\n${answer || '(текста нет)'}`);
    parts.push(`Продолжай ту же работу с того места, где остановился. Напоминание, с чего всё началось: «${String(task.text ?? '').slice(0, 200)}».`);
  } else {
    parts.push(`Задача из Telegram-группы «${cfg.groupTitle}». Текст сообщения:\n${task.text || '(текста нет)'}`);
  }

  parts.push(...attachmentLines(task.attachments));

  // voiceDate — дата последнего голосового, попавшего в задачу (его мог
  // прислать и ответ на вопрос, см. intake). Расшифровку прошлых голосовых
  // сессия уже получила на прошлом ходу, и --resume их помнит.
  if (task.attachments?.some((a) => a.kind === 'voice') && task.voiceDate) {
    parts.push(voiceLookup(cfg, task.voiceDate));
  }

  parts.push(`Работай в репозитории ${cfg.repoPath}.`);
  parts.push(PROTOCOL);

  return parts.join('\n\n');
}

/**
 * Промпт для возобновлённой сессии, когда интейк увидел сообщение без реплая
 * при висящем вопросе и не может сам решить, ответ это или новая задача.
 *
 * Принимает весь pendingAmbiguous, а не только текст: у голосового текста нет
 * вообще, и без указания, где взять расшифровку, сессия решала бы судьбу
 * задачи по пустой строке.
 *
 * @param {{ message: import('./store.mjs').NormalizedMessage, attachment: Attachment|null }} pending
 * @param {import('./config.mjs').Config} cfg
 * @returns {string}
 */
export function buildClassifyPrompt(pending, cfg) {
  const message = pending?.message ?? {};
  const attachment = pending?.attachment ?? null;
  const isVoice = attachment?.kind === 'voice';
  const text = String(message.text ?? '');

  const parts = [
    `Пока ты ждал ответа на свой вопрос, в группе «${cfg.groupTitle}» появилось новое сообщение без реплая на твой вопрос:`,
  ];

  if (text !== '') parts.push(`«${text}»`);
  else if (isVoice) parts.push('(голосовое, без текста — расшифруй его, прежде чем решать)');
  else parts.push('(текста нет)');

  if (attachment) parts.push(...attachmentLines([attachment]));
  if (isVoice && message.date) parts.push(voiceLookup(cfg, message.date));

  parts.push(
    'Это может быть ответом на твой вопрос, а может быть не связанной с ним новой задачей — реши сам.',
    'Если это ОТВЕТ — продолжай исходную работу как обычно и закончи ход как всегда (см. протокол ниже).',
    'Если это НЕ ОТВЕТ, а отдельная новая задача — не делай вообще ничего (ни одного инструмента), ' +
      'выведи ровно одну строку "TASK_STATE: new_task" и больше ничего. При сомнении выбирай именно это: ' +
      'принять новую задачу за ответ — значит накормить работу мусором, а ошибиться в другую сторону стоит одного переспроса.',
    PROTOCOL,
  );

  return parts.join('\n\n');
}
