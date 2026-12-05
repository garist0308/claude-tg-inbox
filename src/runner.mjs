// Раннер: один claude -p на одну задачу, разбор итога по протоколу TASK_STATE
// (Task 4), запись состояния (Task 1). Параллелизма нет — демон вызывает это
// по одной задаче за раз.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LOG_DIR } from './paths.mjs';
import { updateTask } from './store.mjs';
import { buildTaskPrompt, buildClassifyPrompt } from './prompt.mjs';
import { parseFinalMarker, decideState } from './outcome.mjs';
import { enqueue } from './outbox.mjs';

const SENT_LOG_PATH = join(LOG_DIR, 'sent.jsonl');
// daemon-settings.json лежит в корне этого репозитория, рядом с src/ — путь
// от расположения самого файла, а не от cfg.repoPath (миагент может лежать
// где угодно, этот репозиторий — не обязательно его сосед).
const DAEMON_SETTINGS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'daemon-settings.json');

// Текущий запущенный claude -p, если он сейчас есть. Нужен демону: по SIGTERM
// он обязан убить сессию, иначе claude (и caffeinate) переживают демона и
// продолжают править myagent уже без присмотра.
let currentChild = null;

/**
 * Убивает запущенную сессию claude -p, если она есть.
 *
 * @param {NodeJS.Signals} [signal]
 * @returns {boolean} Было ли кого убивать.
 */
export function killCurrentClaude(signal = 'SIGTERM') {
  if (!currentChild) return false;
  try {
    currentChild.kill(signal);
  } catch {
    // Процесс уже умер сам — именно этого мы и хотели.
  }
  currentChild = null;
  return true;
}

/**
 * Запускает claude -p и ждёт единственный JSON-объект на stdout
 * (--output-format json). Инъецируется тестами как spawnImpl.
 *
 * @param {string[]} args
 * @param {{ cwd: string, timeout: number }} opts
 * @returns {Promise<{ result: string, session_id: string, is_error: boolean }>}
 */
async function defaultSpawn(args, opts) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('claude', args, { cwd: opts.cwd, timeout: opts.timeout });
    currentChild = child;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      currentChild = null;
      reject(err);
    });
    child.on('close', (code, signal) => {
      currentChild = null;
      // stderr попадает в текст ошибки на всех путях провала: на успехе он не
      // нужен, а при провале это единственное, что объясняет, что случилось.
      const tail = stderr.trim() === '' ? '' : `: ${stderr.trim().slice(-500)}`;
      if (signal) {
        reject(new Error(`claude: убит сигналом ${signal}${tail}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`claude: код выхода ${code}${tail}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout));
      } catch {
        reject(new Error(`claude: stdout не JSON: ${stdout.slice(0, 500)}${tail}`));
      }
    });
  });
}

/**
 * Были ли за время сессии реальные отправки в рабочий чат — страховка на
 * случай, если сессия забыла позвать tg-say перед завершением хода.
 *
 * @param {number} chatId
 * @param {string} sinceIso
 * @returns {Promise<boolean>}
 */
async function hasSentSince(chatId, sinceIso) {
  let raw;
  try {
    raw = await readFile(SENT_LOG_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const since = new Date(sinceIso).getTime();
  return raw
    .split('\n')
    .filter(Boolean)
    .some((line) => {
      try {
        const entry = JSON.parse(line);
        return entry.chatId === chatId && new Date(entry.at).getTime() >= since;
      } catch {
        return false;
      }
    });
}

/**
 * Реагирует на все сообщения задачи сразу одной эмодзи.
 *
 * @param {import('./botapi.mjs').BotApi} botApi
 * @param {import('./store.mjs').Task} task
 * @param {string} emoji
 */
async function reactAll(botApi, task, emoji) {
  for (const id of task.messageIds) {
    await botApi.setMessageReaction(task.chatId, id, emoji);
  }
}

/**
 * Полный цикл жизни одной задачи: от запуска claude -p до записанного
 * состояния. Для задачи с pendingAmbiguous — путь разрешения неоднозначности
 * вместо обычного продолжения.
 *
 * @param {{ task: import('./store.mjs').Task, cfg: import('./config.mjs').Config, botApi: import('./botapi.mjs').BotApi, spawnImpl?: typeof defaultSpawn }} args
 * @returns {Promise<{ task: import('./store.mjs').Task, promoted: { message: object, attachment: object|null }|null }>}
 */
export async function runOneTask({ task, cfg, botApi, spawnImpl = defaultSpawn }) {
  // Шаг 0: claimed → running в момент старта работы, не в конце — иначе
  // альбом мог бы доклеиваться к задаче все taskTimeoutSec её выполнения
  // (правило альбома в Task 3 трогает только state === 'claimed').
  //
  // Попытка считается здесь же, до запуска: демон, убитый на середине сессии,
  // иначе не оставлял бы следа, и задача поднималась бы заново бесконечно.
  task = await updateTask(task, {
    state: task.state === 'claimed' ? 'running' : task.state,
    attempts: (task.attempts ?? 0) + 1,
  });

  const isClassifying = task.pendingAmbiguous != null;
  const prompt = isClassifying
    ? buildClassifyPrompt(task.pendingAmbiguous.message.text, cfg)
    : buildTaskPrompt(task, cfg);

  const args = ['-p', prompt, '--output-format', 'json', '--model', cfg.model,
    '--permission-mode', 'bypassPermissions', '--settings', DAEMON_SETTINGS_PATH,
    '--max-turns', String(cfg.maxTurns), '--add-dir', cfg.repoPath];
  if (task.sessionId) args.push('--resume', task.sessionId);

  const sessionStart = new Date().toISOString();
  let parsed;
  try {
    parsed = await spawnImpl(args, { cwd: cfg.repoPath, timeout: cfg.taskTimeoutSec * 1000 });
  } catch (err) {
    console.error(`task ${task.id}: сессия не удалась — ${err.message}`);
    task = await updateTask(task, { state: 'failed' });
    await reactAll(botApi, task, '👎');
    await enqueue({ chatId: cfg.chatId, text: `Задача ${task.id} упала: ${err.message}` });
    return { task, promoted: null };
  }

  const marker = parseFinalMarker(parsed.result);

  if (isClassifying && marker.state === 'new_task') {
    const promoted = task.pendingAmbiguous;
    task = await updateTask(task, {
      state: 'asking',
      ambiguousResolutions: (task.ambiguousResolutions ?? 0) + 1,
      pendingAmbiguous: null,
      // session_id пишем и здесь: разрешающий ход — такая же сессия, и дальше
      // возобновлять надо именно её.
      sessionId: parsed.session_id ?? task.sessionId,
    });
    await enqueue({ chatId: cfg.chatId, text: 'Понял как новую задачу, а по прошлому вопросу всё ещё жду ответа.' });
    return { task, promoted };
  }

  const newState = decideState({ marker, isError: Boolean(parsed.is_error) });
  const fields = {
    state: newState,
    pendingAmbiguous: null,
    sessionId: parsed.session_id ?? task.sessionId,
  };
  // askMessageId здесь уже заведомо не пустой: маркер asking без id
  // parseFinalMarker отдаёт как failed — сопоставлять реплай всё равно было бы
  // не с чем.
  if (newState === 'asking') fields.askMessageId = marker.askMessageId;

  if (!(await hasSentSince(cfg.chatId, sessionStart))) {
    await enqueue({ chatId: cfg.chatId, text: String(parsed.result ?? '') });
  }

  task = await updateTask(task, fields);
  // Bot API ставит реакции только из своего фиксированного списка эмодзи —
  // ни ✅, ни ❌, ни ❓ в нём нет (REACTION_INVALID), отсюда выбор ниже.
  const emoji = task.state === 'done' ? '👍' : task.state === 'failed' ? '👎' : '🤔';
  await reactAll(botApi, task, emoji);

  return { task, promoted: null };
}
