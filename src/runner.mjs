// Раннер: один claude -p на одну задачу, разбор итога по протоколу TASK_STATE
// (Task 4), запись состояния (Task 1). Параллелизма нет — демон вызывает это
// по одной задаче за раз.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LOG_DIR } from './paths.mjs';
import { writeTask } from './store.mjs';
import { buildTaskPrompt, buildClassifyPrompt } from './prompt.mjs';
import { parseFinalMarker, decideState } from './outcome.mjs';
import { enqueue } from './outbox.mjs';

const SENT_LOG_PATH = join(LOG_DIR, 'sent.jsonl');
// daemon-settings.json лежит в корне этого репозитория, рядом с src/ — путь
// от расположения самого файла, а не от cfg.repoPath (миагент может лежать
// где угодно, этот репозиторий — не обязательно его сосед).
const DAEMON_SETTINGS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'daemon-settings.json');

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
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal === 'SIGTERM') {
        reject(new Error(`claude: убит по таймауту`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`claude: код выхода ${code}: ${stderr.slice(0, 500)}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout));
      } catch {
        reject(new Error(`claude: stdout не JSON: ${stdout.slice(0, 500)}`));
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
  if (task.state === 'claimed') {
    task.state = 'running';
    await writeTask(task);
  }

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
    task.state = 'failed';
    await writeTask(task);
    await reactAll(botApi, task, '👎');
    await enqueue({ chatId: cfg.chatId, text: `Задача ${task.id} упала: ${err.message}` });
    return { task, promoted: null };
  }

  const marker = parseFinalMarker(parsed.result);

  if (isClassifying && marker.state === 'new_task') {
    const promoted = task.pendingAmbiguous;
    task.ambiguousResolutions++;
    task.pendingAmbiguous = null;
    task.state = 'asking';
    await writeTask(task);
    await enqueue({ chatId: cfg.chatId, text: 'Понял как новую задачу, а по прошлому вопросу всё ещё жду ответа.' });
    return { task, promoted };
  }

  const newState = decideState({ marker, isError: Boolean(parsed.is_error) });
  if (newState === 'asking') task.askMessageId = marker.askMessageId;
  task.pendingAmbiguous = null;
  task.sessionId = parsed.session_id;
  task.state = newState;
  task.attempts++;

  if (!(await hasSentSince(cfg.chatId, sessionStart))) {
    await enqueue({ chatId: cfg.chatId, text: String(parsed.result ?? '') });
  }

  await writeTask(task);
  // Bot API ставит реакции только из своего фиксированного списка эмодзи —
  // ни ✅, ни ❌, ни ❓ в нём нет (REACTION_INVALID), отсюда выбор ниже.
  const emoji = newState === 'done' ? '👍' : newState === 'failed' ? '👎' : '🤔';
  await reactAll(botApi, task, emoji);

  return { task, promoted: null };
}
