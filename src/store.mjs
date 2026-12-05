// Состояние на файлах: одна задача — один JSON, который человек может открыть
// и починить руками. Базы нет и не будет.
//
// Запись всегда идёт через atomicWriteJson: сначала <путь>.<уникальный>.tmp,
// потом rename.
// rename на одной файловой системе атомарен, поэтому демон, убитый на полуслове,
// не оставляет после себя полузаписанную задачу.
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { OFFSET_PATH, TASKS_DIR } from './paths.mjs';

/**
 * Вложение, уже скачанное на диск.
 *
 * @typedef {object} Attachment
 * @property {string} path Абсолютный путь к файлу под INBOX_DIR.
 * @property {'photo'|'document'|'voice'} kind
 */

/**
 * Сообщение, приведённое к нашему виду (форма из Task 3, src/taskmachine.mjs).
 *
 * @typedef {object} NormalizedMessage
 * @property {string} messageId
 * @property {number} chatId
 * @property {number|undefined} fromId
 * @property {number} date Unix-секунды.
 * @property {string} text text || caption || ''
 * @property {string|null} mediaGroupId
 * @property {string|null} replyToMessageId
 * @property {{ kind: 'photo'|'document'|'voice', fileId: string, fileSize: number|null }|null} attachment
 */

/**
 * Задача. Ровно это лежит в TASKS_DIR/<id>.json.
 *
 * @typedef {object} Task
 * @property {string} id Message_id сообщения-триггера, строкой.
 * @property {'claimed'|'running'|'asking'|'done'|'failed'} state
 * @property {number} chatId
 * @property {string[]} messageIds Все message_id, слитые в эту задачу (части альбома).
 * @property {string|null} mediaGroupId
 * @property {string} text Текст сообщения-триггера. Ответы владельца сюда не
 *   дописываются и его не затирают: иначе «почини кнопку» превращалось бы в
 *   «да», и возобновлённая сессия получала бы постановку задачи вокруг слова
 *   «да». Ответы лежат отдельно, в replies.
 * @property {string[]} replies Ответы владельца на вопросы по этой задаче, по
 *   порядку. Последний — тот, с которым сессия поднимается через --resume.
 * @property {Attachment[]} attachments
 * @property {number|null} voiceDate Unix-секунды последнего голосового в этой
 *   задаче — для поиска расшифровки через MTProto. Голосовым может быть и
 *   ответ на вопрос, поэтому дата переставляется на него.
 * @property {string|null} sessionId
 * @property {string|null} askMessageId Message_id вопроса бота, который ждёт ответа.
 * @property {number} ambiguousResolutions
 * @property {number} attempts
 * @property {string} createdAt ISO.
 * @property {string} updatedAt ISO, переставляется на каждой записи.
 * @property {{ message: NormalizedMessage, attachment: Attachment|null }|null} pendingAmbiguous
 *   Заполнено только пока state === 'asking' и пришло похожее на постороннее
 *   сообщение без реплая; иначе null. Хранит ровно то, что нужно
 *   createTaskFromMessage() из Task 3, поэтому превращение его в настоящую новую
 *   задачу (Task 8/9) ничего не выводит заново из сырого апдейта Telegram.
 */

/**
 * Пишет JSON атомарно: во временный файл рядом, потом rename на место.
 * Каталог создаётся, если его ещё нет.
 *
 * @param {string} path
 * @param {object} data
 * @returns {Promise<void>}
 */
export async function atomicWriteJson(path, data) {
  // Суффикс уникален на вызов: два параллельных writeTask для одной задачи
  // (в демоне приём и раннер крутятся одновременно) иначе писали бы в один и
  // тот же .tmp и успели бы перемешать содержимое до rename — на диск легла бы
  // мешанина из двух задач.
  const tmpPath = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  // Перевод строки в конце — чтобы файл нормально читался в терминале и diff'ах.
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmpPath, path);
}

/**
 * Читает JSON. Если файла нет — отдаёт fallback.
 *
 * Битый JSON намеренно бросает: лучше заметить сломанный файл, чем молча
 * подставить пустое значение и потерять задачу.
 *
 * @template T
 * @param {string} path
 * @param {T} fallback
 * @returns {Promise<object|T>}
 */
export async function readJson(path, fallback) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  return JSON.parse(raw);
}

/**
 * Последний обработанный update_id. 0, если бот ещё ни разу не опрашивался.
 *
 * @returns {Promise<number>}
 */
export async function readOffset() {
  // Запасное значение readJson подставляется только на отсутствующем файле,
  // а файл с литералом null разбирается успешно — поэтому ?. : иначе чтение
  // .offset у null бросало бы TypeError и демон не поднимался бы вовсе.
  const data = await readJson(OFFSET_PATH, { offset: 0 });
  return Number.isFinite(data?.offset) ? data.offset : 0;
}

/**
 * @param {number} updateId
 * @returns {Promise<void>}
 */
export async function writeOffset(updateId) {
  await atomicWriteJson(OFFSET_PATH, { offset: updateId });
}

/**
 * @param {string} id
 * @returns {string}
 */
function taskPath(id) {
  return join(TASKS_DIR, `${id}.json`);
}

/**
 * @param {string} id
 * @returns {Promise<Task|null>} null, если такой задачи нет.
 */
export async function readTask(id) {
  return readJson(taskPath(id), null);
}

/**
 * Записывает задачу и переставляет updatedAt — и в файле, и в переданном
 * объекте, чтобы вызывающий код не остался с устаревшим штампом на руках.
 *
 * @param {Task} task
 * @returns {Promise<void>}
 */
export async function writeTask(task) {
  task.updatedAt = new Date().toISOString();
  await atomicWriteJson(taskPath(task.id), task);
}

/**
 * Записывает задачу, перечитав её с диска прямо перед записью и наложив сверху
 * только переданные поля.
 *
 * Зачем так: приём и раннер работают одновременно, и объект задачи, который
 * раннер держит в руках всё время сессии claude -p (а это до получаса), к
 * моменту записи уже устарел — приём мог успеть дописать в неё часть альбома
 * или вложение. Полная запись такого объекта затёрла бы чужие правки; запись
 * «только своих полей» поверх свежей копии — нет.
 *
 * Заодно единственное место, где видно смену состояния, — поэтому здесь же её
 * и логируем.
 *
 * @param {Task} task Задача как её видит вызывающий (запасная база, если файла нет).
 * @param {Partial<Task>} fields Поля, за которые отвечает вызывающий.
 * @returns {Promise<Task>} Слитая задача — ровно то, что легло на диск.
 */
export async function updateTask(task, fields) {
  let fresh = null;
  try {
    fresh = await readTask(task.id);
  } catch (err) {
    // Битый файл задачи: пишем поверх из того, что есть в памяти, — это
    // лучше, чем уронить раннер на полпути и потерять итог сессии.
    console.error(`updateTask ${task.id}: не смог перечитать файл (${err.message}), пишу поверх`);
  }
  const base = fresh ?? task;
  const merged = { ...base, ...fields };
  if (fields.state !== undefined && fields.state !== base.state) {
    console.log(`task ${task.id}: ${base.state} → ${fields.state}`);
  }
  merged.updatedAt = new Date().toISOString();
  await atomicWriteJson(taskPath(merged.id), merged);
  return merged;
}

/**
 * Все задачи, по порядку создания (readdir порядок не гарантирует, а поведение
 * демона не должно от него зависеть).
 *
 * @returns {Promise<Task[]>} Пустой массив, если каталога задач ещё нет.
 */
export async function listTasks() {
  let entries;
  try {
    entries = await readdir(TASKS_DIR);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  // .json.tmp и прочее мимо фильтра не проходят.
  const names = entries.filter((name) => name.endsWith('.json'));
  const tasks = await Promise.all(
    names.map(async (name) => {
      const path = join(TASKS_DIR, name);
      try {
        return await readJson(path, null);
      } catch (err) {
        // Один битый файл не должен отнимать у демона все остальные задачи:
        // жалуемся в stderr и идём дальше. Файл остаётся на диске — его видно
        // в логе и можно починить руками. readTask(id) при этом по-прежнему
        // бросает: там спросили конкретную задачу, и ошибку надо показать.
        console.error(`listTasks: пропускаю битый файл ${path}: ${err.message}`);
        return null;
      }
    }),
  );

  return tasks
    .filter((task) => task !== null)
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || (a.id ?? '').localeCompare(b.id ?? ''));
}
