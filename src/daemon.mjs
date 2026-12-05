#!/usr/bin/env node
// Точка входа: один процесс, три цикла (приём, раннер, исходящие), запущенные
// одновременно. В простое — ни одного claude -p; токены тратятся только пока
// задача реально выполняется.
//
// main() запускается только когда файл выполнен как CLI: функции отсюда
// проверяются тестами, и импорт модуля не должен поднимать демон.
import { spawn } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { HOME } from './paths.mjs';
import { loadConfig } from './config.mjs';
import { createBotApi } from './botapi.mjs';
import { listTasks, readTask, updateTask, writeTask } from './store.mjs';
import { createTaskFromMessage } from './taskmachine.mjs';
import { runIntakeOnce } from './intake.mjs';
import { killCurrentClaude, runOneTask } from './runner.mjs';
import { enqueue, flush } from './outbox.mjs';
import { acquireLock } from './lock.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Сколько раз пробовать одну задачу, прежде чем признать её неудачной. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** Сколько ждать ответа на вопрос, прежде чем закрыть задачу. Сутки. */
export const DEFAULT_ASK_TIMEOUT_SEC = 24 * 60 * 60;

/** Пауза на пути ошибки: без неё цикл раннера крутится вплотную. */
const ERROR_SLEEP_MS = 5000;

/** @param {import('./config.mjs').Config} cfg */
const maxAttempts = (cfg) => cfg.maxTaskAttempts ?? DEFAULT_MAX_ATTEMPTS;

/** @param {import('./config.mjs').Config} cfg */
const askTimeoutSec = (cfg) => cfg.askTimeoutSec ?? DEFAULT_ASK_TIMEOUT_SEC;

function dailyCounterPath() {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return join(HOME, `daily-${today}.json`);
}

/**
 * Счётчик задач за сутки. Битый файл не роняет цикл: это защита от выжигания
 * квоты, а не учётная система, и лучше считать с нуля и сказать об этом в лог,
 * чем встать насмерть до утра.
 *
 * @returns {Promise<{ count: number, limitNoticeSent?: boolean }>}
 */
async function readDaily() {
  let raw;
  try {
    raw = await readFile(dailyCounterPath(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { count: 0 };
    throw err;
  }
  try {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? { count: data.count ?? 0, limitNoticeSent: data.limitNoticeSent } : { count: 0 };
  } catch (err) {
    console.error(`daemon: счётчик ${dailyCounterPath()} битый (${err.message}), считаю с нуля`);
    return { count: 0 };
  }
}

/** @returns {Promise<number>} */
export async function dailyCount() {
  return (await readDaily()).count;
}

/** @returns {Promise<void>} */
export async function incrementDailyCount() {
  const data = await readDaily();
  data.count += 1;
  await writeFile(dailyCounterPath(), JSON.stringify(data), 'utf8');
}

/**
 * Отмечает, что про дневной лимит уже сказано. Файл счётчика именован датой,
 * поэтому флаг сам сбрасывается в полночь.
 *
 * @returns {Promise<boolean>} true — говорить надо, это первый раз за сутки.
 */
export async function claimDailyLimitNotice() {
  const data = await readDaily();
  if (data.limitNoticeSent) return false;
  data.limitNoticeSent = true;
  await writeFile(dailyCounterPath(), JSON.stringify(data), 'utf8');
  return true;
}

/**
 * Следующая задача в работу: старейшая из взятых, выполняемых или ждущих
 * разрешения неоднозначности.
 *
 * @param {import('./store.mjs').Task[]} tasks
 * @param {Set<string>} [skipIds]
 * @returns {import('./store.mjs').Task|null}
 */
export function pickNext(tasks, skipIds = new Set()) {
  const candidates = tasks.filter(
    (t) => !skipIds.has(t.id) && (t.state === 'claimed' || t.state === 'running' || t.pendingAmbiguous),
  );
  candidates.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  return candidates[0] ?? null;
}

/**
 * Одна строка про конфиг — без токена бота. Токен в логах не должен появляться
 * никогда: лог демона лежит открытым файлом в ~/.claude-tg/logs/.
 *
 * @param {import('./config.mjs').Config} cfg
 * @returns {string}
 */
export function describeConfig(cfg) {
  return [
    `repoPath=${cfg.repoPath}`,
    `chatId=${cfg.chatId}`,
    `ownerId=${cfg.ownerId}`,
    `group=${cfg.groupTitle}`,
    `model=${cfg.model}`,
    `pollingTimeoutSec=${cfg.pollingTimeoutSec}`,
    `taskTimeoutSec=${cfg.taskTimeoutSec}`,
    `maxTurns=${cfg.maxTurns}`,
    `dailyTaskLimit=${cfg.dailyTaskLimit}`,
    `maxFileMb=${cfg.maxFileMb}`,
    `askTimeoutSec=${askTimeoutSec(cfg)}`,
    `maxTaskAttempts=${maxAttempts(cfg)}`,
  ].join(' ');
}

/** Текст в очередь: ставим только то, что Telegram вообще примет. */
async function say(chatId, text) {
  await enqueue({ chatId, text });
}

/**
 * Реакция «не вышло» на все сообщения задачи. Ошибки Bot API здесь глотаем:
 * реакция — украшение, из-за неё нельзя терять смену состояния.
 *
 * @param {import('./botapi.mjs').BotApi} botApi
 * @param {import('./store.mjs').Task} task
 * @param {string} emoji
 */
async function reactQuietly(botApi, task, emoji) {
  for (const id of task.messageIds ?? []) {
    try {
      await botApi.setMessageReaction(task.chatId, id, emoji);
    } catch (err) {
      console.error(`daemon: не смог поставить ${emoji} на ${id}: ${err.message}`);
    }
  }
}

/**
 * Задача, у которой кончились попытки, закрывается неудачей — вместо того
 * чтобы подниматься заново каждый проход цикла. Счётчик попыток растёт в
 * раннере перед запуском сессии, поэтому демона, убитого на середине задачи,
 * это тоже считает.
 *
 * @param {{ task: import('./store.mjs').Task, cfg: import('./config.mjs').Config, botApi: import('./botapi.mjs').BotApi }} args
 * @returns {Promise<import('./store.mjs').Task>}
 */
export async function failOverAttempts({ task, cfg, botApi }) {
  const updated = await updateTask(task, { state: 'failed', pendingAmbiguous: null });
  console.error(`daemon: задача ${task.id} исчерпала попытки (${task.attempts}), закрываю как неудачную`);
  await say(cfg.chatId, `Задача ${task.id} не получилась за ${task.attempts} попытки — больше не пробую. Пришли её заново, если она ещё нужна.`);
  await reactQuietly(botApi, task, '👎');
  return updated;
}

/**
 * Что делать с задачами, застрявшими в running после перезапуска демона.
 * Процесса claude под ними уже нет (его убил SIGTERM или падение машины),
 * поэтому они снова пойдут в работу — но не бесконечно: исчерпавшие попытки
 * закрываются сразу, на старте, чтобы владелец узнал об этом не из тишины.
 *
 * @param {{ cfg: import('./config.mjs').Config, botApi: import('./botapi.mjs').BotApi }} args
 * @returns {Promise<{ resumed: number, failed: number }>}
 */
export async function reconcileRunningTasks({ cfg, botApi }) {
  const tasks = await listTasks();
  let resumed = 0;
  let failed = 0;
  for (const task of tasks) {
    if (task.state !== 'running') continue;
    if ((task.attempts ?? 0) >= maxAttempts(cfg)) {
      await failOverAttempts({ task, cfg, botApi });
      failed++;
      continue;
    }
    console.log(`daemon: задача ${task.id} осталась в running после остановки, попыток ${task.attempts ?? 0} — вернусь к ней`);
    resumed++;
  }
  return { resumed, failed };
}

/**
 * Задачи, повисшие в asking без ответа. Спецификация считает это риском
 * («задача навсегда зависла в asking»), а реализация про него молчала: сессии
 * нет, ответа нет, реакция ❓ стоит вечно.
 *
 * @param {{ tasks: import('./store.mjs').Task[], cfg: import('./config.mjs').Config, botApi: import('./botapi.mjs').BotApi, now?: number }} args
 * @returns {Promise<string[]>} Id закрытых задач.
 */
export async function expireAskingTasks({ tasks, cfg, botApi, now = Date.now() }) {
  const limitMs = askTimeoutSec(cfg) * 1000;
  const expired = [];
  for (const task of tasks) {
    if (task.state !== 'asking' || task.pendingAmbiguous) continue;
    const since = Date.parse(task.updatedAt ?? '');
    if (!Number.isFinite(since) || now - since < limitMs) continue;

    await updateTask(task, { state: 'failed', pendingAmbiguous: null });
    const hours = Math.round(askTimeoutSec(cfg) / 3600);
    const preview = String(task.text ?? '').slice(0, 80);
    await say(
      cfg.chatId,
      `Вопрос по задаче ${task.id} («${preview}») остался без ответа больше ${hours} ч — закрываю её. Нужна — пришли заново.`,
    );
    await reactQuietly(botApi, task, '👎');
    expired.push(task.id);
  }
  return expired;
}

async function intakeLoop(botApi, cfg) {
  for (;;) {
    try {
      // getUpdates внутри держит соединение до pollingTimeoutSec — сам по
      // себе и есть пауза между проходами, отдельный sleep не нужен.
      await runIntakeOnce({ botApi, cfg });
    } catch (err) {
      console.error(`intake: ${err.message}`);
      await sleep(ERROR_SLEEP_MS);
    }
  }
}

/**
 * @param {import('./botapi.mjs').BotApi} botApi
 * @param {import('./config.mjs').Config} cfg
 * @param {{ taskId: string|null }} inFlight Куда писать id задачи, которая сейчас в работе.
 */
async function runnerLoop(botApi, cfg, inFlight) {
  for (;;) {
    try {
      // listTasks и счётчик суток — внутри try: битый daily-*.json бросает
      // SyntaxError без .code, и снаружи это убивало бы весь цикл навсегда,
      // а процесс при этом оставался бы жив (приём и исходящие его держат) —
      // то есть KeepAlive у launchd ничего бы не заметил.
      const tasks = await listTasks();

      const expired = await expireAskingTasks({ tasks, cfg, botApi });
      const next = pickNext(tasks, new Set(expired));
      if (!next) {
        await sleep(2000);
        continue;
      }

      if ((next.attempts ?? 0) >= maxAttempts(cfg)) {
        await failOverAttempts({ task: next, cfg, botApi });
        continue;
      }

      if ((await dailyCount()) >= cfg.dailyTaskLimit) {
        // Один раз за сутки, а не каждые 60 секунд: иначе за ночь в группу
        // уехали бы сотни одинаковых строк.
        if (await claimDailyLimitNotice()) {
          await say(cfg.chatId, `Дневной лимит (${cfg.dailyTaskLimit}) задач исчерпан, жду до завтра.`);
        }
        await sleep(60000);
        continue;
      }

      // Счётчик суток растёт до запуска: сессия, которая упала на середине,
      // квоту всё равно потратила, и не считать её — значит остаться без
      // тормоза ровно в том случае, когда он нужнее всего.
      await incrementDailyCount();

      inFlight.taskId = next.id;
      try {
        // runOneTask уже записывает task на всех путях возврата — здесь только
        // то, чего оно не знает: повышение pendingAmbiguous до настоящей задачи.
        const { promoted } = await runOneTask({ task: next, cfg, botApi });
        if (promoted) {
          const newTask = createTaskFromMessage(promoted.message, promoted.attachment);
          await writeTask(newTask);
          console.log(`task ${newTask.id}: создана из неоднозначного сообщения (задача ${next.id} ждёт дальше)`);
        }
      } finally {
        inFlight.taskId = null;
      }
    } catch (err) {
      console.error(`runner: ${err.message}`);
      // Без паузы постоянная ошибка (не пишется диск, падает hasSentSince)
      // превратилась бы в запуск claude -p вплотную друг к другу.
      await sleep(ERROR_SLEEP_MS);
    }
  }
}

async function outboxLoop(botApi) {
  for (;;) {
    try {
      await flush(botApi);
    } catch (err) {
      console.error(`outbox: ${err.message}`);
    }
    await sleep(5000);
  }
}

/**
 * spawnFn инъецируется тестами: настоящий caffeinate в тесте поднимать нельзя
 * (он останется жить и после прогона — ровно та беда, от которой здесь
 * страховка).
 *
 * @param {(cmd: string, args: string[], opts: object) => import('node:child_process').ChildProcess} [spawnFn]
 */
export function startCaffeinate(spawnFn = spawn) {
  // -d не гасить экран, -i не засыпать из-за простоя, -m не засыпать диску,
  // -s держать и от батареи тоже. Процесс живёт, пока жив демон.
  const child = spawnFn('caffeinate', ['-dims'], { stdio: 'ignore' });
  child.on('error', (err) => console.error(`caffeinate: ${err.message}`));
  // Два убийцы, и оба нужны. installShutdown ловит SIGTERM/SIGINT (launchctl
  // unload и Ctrl+C приходят именно так, а 'exit' на них не срабатывает), но
  // необработанное исключение или отвергнутый промис до сигналов не доходят — и
  // тогда caffeinate -dims остаётся жить и не даёт ноутбуку заснуть уже
  // навсегда. 'exit' — страховка ровно на этот случай.
  process.on('exit', () => child.kill());
  return child;
}

/**
 * SIGTERM/SIGINT: launchctl unload и Ctrl+C приходят именно так, а
 * process.on('exit') на них не срабатывает — проверено на этой машине. Без
 * обработчика claude -p и caffeinate переживали демона: первый продолжал
 * править myagent без присмотра, второй не давал ноутбуку заснуть.
 *
 * exit инъецируется тестами: в бою это process.exit, но тест, который его
 * честно вызовет, убьёт сам себя.
 *
 * @param {{ cfg: import('./config.mjs').Config, caffeinate: { kill: () => void }|null, inFlight: { taskId: string|null }, exit?: (code: number) => void }} args
 * @returns {() => void} Снять обработчики (нужно только тестам).
 */
export function installShutdown({ cfg, caffeinate, inFlight, exit = (code) => process.exit(code) }) {
  let shuttingDown = false;

  const onSignal = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`daemon: ${signal} — останавливаюсь`);

    const killed = killCurrentClaude();
    if (killed) console.log('daemon: убил сессию claude -p');
    caffeinate?.kill();

    const taskId = inFlight.taskId;
    const markFailed = async () => {
      if (!taskId) return;
      const task = await readTask(taskId);
      if (!task || task.state === 'done' || task.state === 'failed') return;
      await updateTask(task, { state: 'failed' });
      await say(cfg.chatId, `Задача ${taskId} прервана остановкой демона (${signal}).`);
    };

    // Записать стараемся, но выход этим не задерживаем: launchd ждёт ответа
    // на SIGTERM недолго, а на зависшей записи он пришлёт SIGKILL.
    Promise.race([markFailed().catch((err) => console.error(`daemon: ${err.message}`)), sleep(2000)]).finally(() => {
      exit(0);
    });
  };

  const onTerm = () => onSignal('SIGTERM');
  const onInt = () => onSignal('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  return () => {
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  };
}

async function main() {
  const cfg = loadConfig();
  // Токена в этой строке нет и быть не должно — см. describeConfig.
  console.log(`daemon: старт, ${describeConfig(cfg)}`);

  const repoStat = await stat(cfg.repoPath).catch(() => null);
  if (!repoStat?.isDirectory()) {
    throw new Error(`repoPath не существует или не каталог: ${cfg.repoPath}`);
  }

  const lock = acquireLock();
  process.on('exit', () => lock.release());
  console.log(`daemon: замок ${lock.path}, pid ${process.pid}`);

  const botApi = createBotApi({ token: cfg.botToken });
  let me;
  try {
    me = await botApi.getMe();
  } catch (err) {
    // Проверяем токен до первой задачи, а не в середине работы, и говорим
    // человеку, куда смотреть: «Unauthorized» само по себе ничего не объясняет.
    throw new Error(`не представился Telegram (getMe): ${err.message}. Проверь botToken в config.json и сеть.`);
  }
  console.log(`daemon: бот @${me.username} (id ${me.id}) на связи`);
  if (!me.canReadAllGroupMessages) {
    // Это ровно тот случай, который выглядит как «демон умер»: бот видит
    // только команды и ни одной обычной задачи.
    console.error(
      'daemon: ВНИМАНИЕ, у бота включён Privacy Mode (can_read_all_group_messages=false) — ' +
        'обычных сообщений в группе он не увидит. Выключи его в @BotFather: Bot Settings → Group Privacy → Turn off.',
    );
  }

  const caffeinate = startCaffeinate();
  const inFlight = { taskId: null };
  installShutdown({ cfg, caffeinate, inFlight });

  const { resumed, failed } = await reconcileRunningTasks({ cfg, botApi });
  console.log(`daemon: после перезапуска найдено задач в running: ${resumed + failed} (вернусь к ${resumed}, закрыл ${failed})`);

  await Promise.all([intakeLoop(botApi, cfg), runnerLoop(botApi, cfg, inFlight), outboxLoop(botApi)]);
}

const argv1 = process.argv[1];
if (argv1 && import.meta.url === pathToFileURL(realpathSync(argv1)).href) {
  main().catch((err) => {
    console.error(`daemon: фатально, ${err.stack}`);
    process.exitCode = 1;
  });
}
