// CLAUDE_TG_HOME подменяется один раз на весь файл — см. test/store.test.mjs.
// Импорт daemon.mjs не должен поднимать демон: main() запускается только когда
// файл выполнен как CLI.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-daemon-'));
process.env.CLAUDE_TG_HOME = HOME;
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

const {
  claimDailyLimitNotice,
  dailyCount,
  describeConfig,
  expireAskingTasks,
  failOverAttempts,
  incrementDailyCount,
  installShutdown,
  pickNext,
  reconcileRunningTasks,
  startCaffeinate,
  DEFAULT_ASK_TIMEOUT_SEC,
  DEFAULT_MAX_ATTEMPTS,
} = await import('../src/daemon.mjs');
const { atomicWriteJson, readTask, writeTask } = await import('../src/store.mjs');
const { OUTBOX_DIR, TASKS_DIR } = await import('../src/paths.mjs');

/**
 * Записывает задачу с заданным updatedAt: writeTask специально переставляет
 * штамп на «сейчас», а таймаут ожидания проверяется как раз по старому.
 */
async function writeTaskAt(task, updatedAt) {
  task.updatedAt = updatedAt;
  await atomicWriteJson(join(TASKS_DIR, `${task.id}.json`), task);
}

beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

const cfg = {
  botToken: '12345:СЕКРЕТНЫЙ-ТОКЕН',
  botUsername: 'misha_tg_claude_bot',
  chatId: -5482050917,
  ownerId: 1332284552,
  groupTitle: 'Claude Code',
  repoPath: '/Users/misha/Desktop/Projects/myagent',
  pollingTimeoutSec: 30,
  taskTimeoutSec: 1800,
  maxTurns: 60,
  dailyTaskLimit: 40,
  model: 'opus',
  maxFileMb: 20,
};

function task(overrides = {}) {
  return {
    id: '1', state: 'claimed', chatId: cfg.chatId, messageIds: ['1'], mediaGroupId: null, text: 'сделай x',
    attachments: [], voiceDate: null, sessionId: null, askMessageId: null, ambiguousResolutions: 0,
    attempts: 0, createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    pendingAmbiguous: null,
    ...overrides,
  };
}

function fakeBotApi() {
  const reactions = [];
  return { reactions, async setMessageReaction(chatId, messageId, emoji) { reactions.push({ chatId, messageId, emoji }); } };
}

const outboxCount = () => (existsSync(OUTBOX_DIR) ? readdirSync(OUTBOX_DIR).length : 0);

test('describeConfig never prints the bot token', () => {
  const line = describeConfig(cfg);
  assert.doesNotMatch(line, /СЕКРЕТНЫЙ/);
  assert.doesNotMatch(line, /12345/);
  assert.match(line, /repoPath=\/Users\/misha\/Desktop\/Projects\/myagent/);
  assert.match(line, /dailyTaskLimit=40/);
  assert.match(line, new RegExp(`askTimeoutSec=${DEFAULT_ASK_TIMEOUT_SEC}`));
  assert.match(line, new RegExp(`maxTaskAttempts=${DEFAULT_MAX_ATTEMPTS}`));
});

test('pickNext takes the oldest claimed/running/pendingAmbiguous task and skips what it is told to', () => {
  const tasks = [
    task({ id: '3', state: 'done', createdAt: '2026-12-03T09:00:00.000Z' }),
    task({ id: '2', state: 'running', createdAt: '2026-12-03T11:00:00.000Z' }),
    task({ id: '1', state: 'claimed', createdAt: '2026-12-03T10:00:00.000Z' }),
  ];
  assert.equal(pickNext(tasks).id, '1');
  assert.equal(pickNext(tasks, new Set(['1'])).id, '2');
  assert.equal(pickNext(tasks, new Set(['1', '2'])), null);
  // asking сам по себе не берётся, а с pendingAmbiguous — берётся.
  assert.equal(pickNext([task({ id: '9', state: 'asking' })]), null);
  assert.equal(pickNext([task({ id: '9', state: 'asking', pendingAmbiguous: { message: {}, attachment: null } })]).id, '9');
});

test('the daily-limit notice is claimed once per day, not once per poll', async () => {
  assert.equal(await claimDailyLimitNotice(), true);
  assert.equal(await claimDailyLimitNotice(), false);
  assert.equal(await claimDailyLimitNotice(), false);
});

test('claiming the notice does not lose the task count', async () => {
  await incrementDailyCount();
  await incrementDailyCount();
  await claimDailyLimitNotice();
  assert.equal(await dailyCount(), 2);
  await incrementDailyCount();
  assert.equal(await dailyCount(), 3);
  // И флаг уведомления тоже не теряется после новой задачи.
  assert.equal(await claimDailyLimitNotice(), false);
});

test('a corrupt daily counter is counted as zero instead of killing the runner loop', async () => {
  const { writeFileSync } = await import('node:fs');
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(join(HOME, `daily-${today}.json`), '{битый');
  assert.equal(await dailyCount(), 0);
});

test('failOverAttempts marks the task failed, reacts and says so once', async () => {
  const bot = fakeBotApi();
  const t = task({ attempts: 3 });
  await writeTask(t);
  const updated = await failOverAttempts({ task: t, cfg, botApi: bot });
  assert.equal(updated.state, 'failed');
  assert.equal((await readTask('1')).state, 'failed');
  assert.deepEqual(bot.reactions, [{ chatId: cfg.chatId, messageId: '1', emoji: '👎' }]);
  assert.equal(outboxCount(), 1);
});

test('reconcileRunningTasks keeps a running task under the cap and fails one at the cap', async () => {
  await writeTask(task({ id: '1', state: 'running', attempts: 1 }));
  await writeTask(task({ id: '2', state: 'running', attempts: DEFAULT_MAX_ATTEMPTS }));
  await writeTask(task({ id: '3', state: 'done', attempts: 1 }));
  const bot = fakeBotApi();

  const result = await reconcileRunningTasks({ cfg, botApi: bot });

  assert.deepEqual(result, { resumed: 1, failed: 1 });
  assert.equal((await readTask('1')).state, 'running');
  assert.equal((await readTask('2')).state, 'failed');
  assert.equal((await readTask('3')).state, 'done');
  assert.equal(outboxCount(), 1);
});

test('an asking task with no answer expires, is marked failed and gets a reminder', async () => {
  const stale = task({ id: '1', state: 'asking', askMessageId: '55' });
  const fresh = task({ id: '2', state: 'asking', askMessageId: '56' });
  await writeTaskAt(stale, '2026-12-01T10:00:00.000Z');
  await writeTaskAt(fresh, '2026-12-03T10:00:00.000Z');
  const bot = fakeBotApi();
  const now = Date.parse('2026-12-03T11:00:00.000Z');

  const expired = await expireAskingTasks({ tasks: [stale, fresh], cfg, botApi: bot, now });

  assert.deepEqual(expired, ['1']);
  assert.equal((await readTask('1')).state, 'failed');
  assert.equal((await readTask('2')).state, 'asking');
  assert.equal(outboxCount(), 1);
  assert.deepEqual(bot.reactions, [{ chatId: cfg.chatId, messageId: '1', emoji: '👎' }]);
});

test('the ask timeout is configurable and a task waiting on a resume is not expired', async () => {
  const waiting = task({ id: '1', state: 'asking', askMessageId: '55' });
  const resolving = task({
    id: '2', state: 'asking', askMessageId: '56',
    pendingAmbiguous: { message: { messageId: '9', text: 'да' }, attachment: null },
  });
  await writeTaskAt(waiting, '2026-12-03T10:00:00.000Z');
  await writeTaskAt(resolving, '2026-12-03T10:00:00.000Z');
  const bot = fakeBotApi();
  const now = Date.parse('2026-12-03T10:30:00.000Z');

  // 10 минут ожидания — просрочено, но только для той задачи, которая и правда
  // просто ждёт: у второй уже лежит сообщение на разбор, её возьмёт раннер.
  const expired = await expireAskingTasks({ tasks: [waiting, resolving], cfg: { ...cfg, askTimeoutSec: 600 }, botApi: bot, now });

  assert.deepEqual(expired, ['1']);
  assert.equal((await readTask('2')).state, 'asking');
});

test('expireAskingTasks leaves a task with an unparseable updatedAt alone', async () => {
  const weird = task({ id: '1', state: 'asking', askMessageId: '55' });
  await writeTaskAt(weird, 'не дата');
  const expired = await expireAskingTasks({ tasks: [weird], cfg, botApi: fakeBotApi(), now: Date.now() });
  assert.deepEqual(expired, []);
});

// --- C3: SIGTERM не должен оставлять за собой ни сессию, ни caffeinate ------

test('SIGTERM kills caffeinate, marks the in-flight task failed and exits', async () => {
  await writeTask(task({ id: '7', state: 'running', attempts: 1 }));
  let caffeinateKilled = false;
  const exits = [];
  const dispose = installShutdown({
    cfg,
    caffeinate: { kill: () => { caffeinateKilled = true; } },
    inFlight: { taskId: '7' },
    exit: (code) => exits.push(code),
  });

  try {
    process.emit('SIGTERM');
    // Пометка «failed» пишется асинхронно, выход — после неё (или через 2 с).
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(caffeinateKilled, true);
    assert.deepEqual(exits, [0]);
    assert.equal((await readTask('7')).state, 'failed');
    assert.equal(outboxCount(), 1);
  } finally {
    dispose();
  }
});

test('caffeinate is also killed on a plain exit, not only on a signal', () => {
  // Регрессия: обработчик сигналов снял с процесса хук 'exit', и необработанное
  // исключение (до сигналов оно не доходит) оставляло caffeinate -dims жить
  // вечно — ноутбук больше не засыпал.
  let killed = 0;
  const fake = { on: () => {}, kill: () => { killed++; } };
  const before = process.listeners('exit').length;

  startCaffeinate(() => fake);
  const added = process.listeners('exit').slice(before);
  assert.equal(added.length, 1, 'startCaffeinate обязан поставить хук на exit');

  try {
    added[0]();
    assert.equal(killed, 1);
  } finally {
    process.off('exit', added[0]);
  }
});

test('a second signal while shutting down changes nothing', async () => {
  let kills = 0;
  const exits = [];
  const dispose = installShutdown({
    cfg,
    caffeinate: { kill: () => { kills++; } },
    inFlight: { taskId: null },
    exit: (code) => exits.push(code),
  });

  try {
    process.emit('SIGINT');
    process.emit('SIGINT');
    process.emit('SIGTERM');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(kills, 1);
    assert.deepEqual(exits, [0]);
  } finally {
    dispose();
  }
});

test('killCurrentClaude says there was nothing to kill when no session is running', async () => {
  const { killCurrentClaude } = await import('../src/runner.mjs');
  assert.equal(killCurrentClaude(), false);
});
