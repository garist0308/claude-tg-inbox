#!/usr/bin/env node
// Точка входа: один процесс, три цикла (приём, раннер, исходящие), запущенные
// одновременно. В простое — ни одного claude -p; токены тратятся только пока
// задача реально выполняется.
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { HOME } from './paths.mjs';
import { loadConfig } from './config.mjs';
import { createBotApi } from './botapi.mjs';
import { listTasks, writeTask } from './store.mjs';
import { createTaskFromMessage } from './taskmachine.mjs';
import { runIntakeOnce } from './intake.mjs';
import { runOneTask } from './runner.mjs';
import { enqueue, flush } from './outbox.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dailyCounterPath() {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return join(HOME, `daily-${today}.json`);
}

async function dailyCount() {
  try {
    const raw = await readFile(dailyCounterPath(), 'utf8');
    return JSON.parse(raw).count ?? 0;
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
}

async function incrementDailyCount() {
  const n = (await dailyCount()) + 1;
  await writeFile(dailyCounterPath(), JSON.stringify({ count: n }), 'utf8');
}

async function intakeLoop(botApi, cfg) {
  for (;;) {
    try {
      // getUpdates внутри держит соединение до pollingTimeoutSec — сам по
      // себе и есть пауза между проходами, отдельный sleep не нужен.
      await runIntakeOnce({ botApi, cfg });
    } catch (err) {
      console.error(`intake: ${err.message}`);
      await sleep(5000);
    }
  }
}

function pickNext(tasks) {
  const candidates = tasks.filter((t) => t.state === 'claimed' || t.state === 'running' || t.pendingAmbiguous);
  candidates.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  return candidates[0] ?? null;
}

async function runnerLoop(botApi, cfg) {
  for (;;) {
    const tasks = await listTasks();
    const next = pickNext(tasks);
    if (!next) {
      await sleep(2000);
      continue;
    }

    if ((await dailyCount()) >= cfg.dailyTaskLimit) {
      await enqueue({ chatId: cfg.chatId, text: `Дневной лимит (${cfg.dailyTaskLimit}) задач исчерпан, жду до завтра.` });
      await sleep(60000);
      continue;
    }

    try {
      // runOneTask уже записывает task на всех путях возврата — здесь только
      // то, чего оно не знает: повышение pendingAmbiguous до настоящей задачи.
      const { promoted } = await runOneTask({ task: next, cfg, botApi });
      if (promoted) {
        const newTask = createTaskFromMessage(promoted.message, promoted.attachment);
        await writeTask(newTask);
      }
      await incrementDailyCount();
    } catch (err) {
      console.error(`runner: ${err.message}`);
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

function startCaffeinate() {
  // -d не гасить экран, -i не засыпать из-за простоя, -m не засыпать диску,
  // -s держать и от батареи тоже. Процесс живёт, пока жив демон.
  const child = spawn('caffeinate', ['-dims'], { stdio: 'ignore' });
  process.on('exit', () => child.kill());
  return child;
}

async function main() {
  const cfg = loadConfig();
  const botApi = createBotApi({ token: cfg.botToken });
  startCaffeinate();

  await Promise.all([intakeLoop(botApi, cfg), runnerLoop(botApi, cfg), outboxLoop(botApi)]);
}

main().catch((err) => {
  console.error(`daemon: фатально, ${err.stack}`);
  process.exitCode = 1;
});
