// CLAUDE_TG_HOME подменяется один раз на весь файл — см. test/store.test.mjs.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-runner-'));
process.env.CLAUDE_TG_HOME = HOME;
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

const { runOneTask } = await import('../src/runner.mjs');
const { readTask, writeTask } = await import('../src/store.mjs');
const { LOG_DIR, OUTBOX_DIR } = await import('../src/paths.mjs');

beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

const cfg = {
  ownerId: 1, chatId: -1, groupTitle: 'Claude Code', repoPath: '/tmp/repo',
  model: 'opus', maxTurns: 10, taskTimeoutSec: 60,
};

function task(overrides = {}) {
  return {
    id: '1', state: 'claimed', chatId: -1, messageIds: ['1'], mediaGroupId: null, text: 'сделай x',
    attachments: [], voiceDate: null, sessionId: null, askMessageId: null, ambiguousResolutions: 0,
    attempts: 0, createdAt: 'x', updatedAt: 'x', pendingAmbiguous: null,
    ...overrides,
  };
}

function fakeBotApi() {
  const reactions = [];
  return { reactions, async setMessageReaction(chatId, messageId, emoji) { reactions.push({ chatId, messageId, emoji }); } };
}

function spawnReturning(payload) {
  return async () => payload;
}

function spawnThrowing(message) {
  return async () => { throw new Error(message); };
}

// Пишем метку на 5с в будущее: hasSentSince сравнивает with момент непосредственно
// перед запуском claude -p внутри runOneTask, который наступит чуть позже вызова
// markSent в тесте — реальный tg-say пишет свою метку уже ВО ВРЕМЯ сессии, то
// есть строго после этого момента, сдвиг тут просто имитирует эту разницу.
function markSent(chatId) {
  mkdirSync(LOG_DIR, { recursive: true });
  const at = new Date(Date.now() + 5000).toISOString();
  writeFileSync(join(LOG_DIR, 'sent.jsonl'), JSON.stringify({ at, chatId, messageId: '1', textPreview: 'x' }) + '\n');
}

test('a successful run with a done marker sets state done and reacts ✅', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  const { task: t, promoted } = await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'готово\nTASK_STATE: done', session_id: 's1', is_error: false }) });
  assert.equal(t.state, 'done');
  assert.equal(promoted, null);
  assert.deepEqual(bot.reactions, [{ chatId: -1, messageId: '1', emoji: '👍' }]);
});

test('an asking marker sets state asking and stores askMessageId', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  const { task: t } = await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'вопрос\nTASK_STATE: asking 777', session_id: 's1', is_error: false }) });
  assert.equal(t.state, 'asking');
  assert.equal(t.askMessageId, '777');
  assert.deepEqual(bot.reactions, [{ chatId: -1, messageId: '1', emoji: '🤔' }]);
});

test('a failed marker sets state failed and reacts ❌', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  const { task: t } = await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'TASK_STATE: failed не нашёл файл', session_id: 's1', is_error: false }) });
  assert.equal(t.state, 'failed');
  assert.deepEqual(bot.reactions, [{ chatId: -1, messageId: '1', emoji: '👎' }]);
});

test('no marker and is_error:false falls back to done (the safety net)', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  const { task: t } = await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'просто текст', session_id: 's1', is_error: false }) });
  assert.equal(t.state, 'done');
});

test('a spawn timeout/error sets state failed with the error message enqueued', async () => {
  const bot = fakeBotApi();
  const { task: t, promoted } = await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnThrowing('claude: убит по таймауту') });
  assert.equal(t.state, 'failed');
  assert.equal(promoted, null);
  assert.deepEqual(bot.reactions, [{ chatId: -1, messageId: '1', emoji: '👎' }]);
  assert.equal(readdirSync(OUTBOX_DIR).length, 1);
});

test('when the session sent nothing to the group, runner enqueues the result as a fallback report', async () => {
  const bot = fakeBotApi();
  await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'отчёт прямо тут\nTASK_STATE: done', session_id: 's1', is_error: false }) });
  assert.equal(readdirSync(OUTBOX_DIR).length, 1);
});

test('when the session already sent a message, runner does not enqueue a duplicate', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'TASK_STATE: done', session_id: 's1', is_error: false }) });
  assert.equal(existsSync(OUTBOX_DIR) ? readdirSync(OUTBOX_DIR).length : 0, 0);
});

test('a pendingAmbiguous task with a new_task marker stays asking, increments ambiguousResolutions, and returns the cleared value as promoted', async () => {
  const pending = { message: { messageId: '9', text: 'новое' }, attachment: null };
  const t0 = task({ state: 'asking', sessionId: 's1', askMessageId: '55', pendingAmbiguous: pending });
  const bot = fakeBotApi();
  const { task: t, promoted } = await runOneTask({ task: t0, cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'TASK_STATE: new_task', session_id: 's1', is_error: false }) });
  assert.equal(t.state, 'asking');
  assert.equal(t.ambiguousResolutions, 1);
  assert.equal(t.pendingAmbiguous, null);
  assert.deepEqual(promoted, pending);
});

test('a pendingAmbiguous task with a normal done marker clears pendingAmbiguous and returns promoted: null', async () => {
  markSent(-1);
  const pending = { message: { messageId: '9', text: 'это был ответ' }, attachment: null };
  const t0 = task({ state: 'asking', sessionId: 's1', askMessageId: '55', pendingAmbiguous: pending });
  const bot = fakeBotApi();
  const { task: t, promoted } = await runOneTask({ task: t0, cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'TASK_STATE: done', session_id: 's1', is_error: false }) });
  assert.equal(t.pendingAmbiguous, null);
  assert.equal(t.state, 'done');
  assert.equal(promoted, null);
});

test('a claimed task is written as running before spawnImpl is ever called', async () => {
  const bot = fakeBotApi();
  let sawRunningBeforeSpawn = false;
  const spawnImpl = async () => {
    const onDisk = await readTask('1');
    sawRunningBeforeSpawn = onDisk?.state === 'running';
    return { result: 'TASK_STATE: done', session_id: 's1', is_error: false };
  };
  markSent(-1);
  await runOneTask({ task: task(), cfg, botApi: bot, spawnImpl });
  assert.ok(sawRunningBeforeSpawn);
});

test('a task that is already running when passed in keeps its sessionId flow (resume), state flip is a no-op', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  const t0 = task({ state: 'running', sessionId: 's1' });
  const { task: t } = await runOneTask({ task: t0, cfg, botApi: bot, spawnImpl: spawnReturning({ result: 'TASK_STATE: done', session_id: 's1', is_error: false }) });
  assert.equal(t.state, 'done');
});

// --- I10: argv запуска claude -p -------------------------------------------

/** Перехватывает args, с которыми позвали spawnImpl. */
function spawnCapturing(payload) {
  const captured = { args: null, opts: null };
  const spawnImpl = async (args, opts) => {
    captured.args = args;
    captured.opts = opts;
    return payload;
  };
  return { captured, spawnImpl };
}

test('the claude -p argv carries the whole fixed flag set, and no --resume for a fresh task', async () => {
  markSent(-1);
  const { captured, spawnImpl } = spawnCapturing({ result: 'TASK_STATE: done', session_id: 's1', is_error: false });
  await runOneTask({ task: task(), cfg, botApi: fakeBotApi(), spawnImpl });

  const args = captured.args;
  assert.equal(args[0], '-p');
  assert.equal(typeof args[1], 'string'); // сам промпт
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.ok(args.includes('--output-format'));
  assert.equal(flag('--output-format'), 'json');
  assert.equal(flag('--model'), 'opus');
  assert.equal(flag('--permission-mode'), 'bypassPermissions');
  assert.match(flag('--settings'), /daemon-settings\.json$/);
  assert.equal(flag('--max-turns'), '10');
  assert.equal(flag('--add-dir'), '/tmp/repo');
  assert.equal(args.includes('--resume'), false);
  // Таймаут и рабочий каталог — не флаги, а опции самого spawn.
  assert.deepEqual(captured.opts, { cwd: '/tmp/repo', timeout: 60000 });
});

test('--resume <sessionId> appears exactly when the task already had a session', async () => {
  markSent(-1);
  const { captured, spawnImpl } = spawnCapturing({ result: 'TASK_STATE: done', session_id: 's1', is_error: false });
  await runOneTask({ task: task({ state: 'running', sessionId: 's1' }), cfg, botApi: fakeBotApi(), spawnImpl });

  const args = captured.args;
  assert.equal(args[args.indexOf('--resume') + 1], 's1');
  // Остальной набор флагов от этого не меняется.
  assert.ok(args.includes('--permission-mode') && args.includes('--settings') && args.includes('--add-dir'));
});

// --- C3/I3: попытки и чужие правки -----------------------------------------

test('attempts is counted before the spawn, so a daemon killed mid-session still leaves a trace', async () => {
  const bot = fakeBotApi();
  let onDiskDuringRun = null;
  const spawnImpl = async () => {
    onDiskDuringRun = await readTask('1');
    throw new Error('claude: убит сигналом SIGTERM');
  };
  await runOneTask({ task: task({ attempts: 1 }), cfg, botApi: bot, spawnImpl });
  assert.equal(onDiskDuringRun.attempts, 2);
  assert.equal(onDiskDuringRun.state, 'running');
});

test('a write by intake during the session is not clobbered by the runner', async () => {
  // Приём дописывает в задачу вторую часть альбома, пока сессия работает.
  markSent(-1);
  const t0 = task();
  await writeTask({ ...t0 });
  const spawnImpl = async () => {
    const live = await readTask('1');
    live.messageIds = ['1', '2'];
    live.attachments = [{ path: '/tmp/b.jpg', kind: 'photo' }];
    await writeTask(live);
    return { result: 'TASK_STATE: done', session_id: 's1', is_error: false };
  };

  const { task: t } = await runOneTask({ task: t0, cfg, botApi: fakeBotApi(), spawnImpl });

  assert.equal(t.state, 'done');
  assert.deepEqual(t.messageIds, ['1', '2']);
  assert.deepEqual(t.attachments, [{ path: '/tmp/b.jpg', kind: 'photo' }]);
  const onDisk = await readTask('1');
  assert.deepEqual(onDisk.messageIds, ['1', '2']);
  assert.equal(onDisk.state, 'done');
});

test('a new_task resolution stores the session id too', async () => {
  const pending = { message: { messageId: '9', text: 'новое' }, attachment: null };
  const t0 = task({ state: 'asking', sessionId: 's1', askMessageId: '55', pendingAmbiguous: pending });
  const { task: t } = await runOneTask({
    task: t0, cfg, botApi: fakeBotApi(),
    spawnImpl: spawnReturning({ result: 'TASK_STATE: new_task', session_id: 's2', is_error: false }),
  });
  assert.equal(t.sessionId, 's2');
});

test('an asking marker with no messageId is treated as a failure, not as a silent wait', async () => {
  markSent(-1);
  const bot = fakeBotApi();
  const { task: t } = await runOneTask({
    task: task(), cfg, botApi: bot,
    spawnImpl: spawnReturning({ result: 'спросил\nTASK_STATE: asking', session_id: 's1', is_error: false }),
  });
  assert.equal(t.state, 'failed');
  assert.equal(t.askMessageId, null);
  assert.deepEqual(bot.reactions, [{ chatId: -1, messageId: '1', emoji: '👎' }]);
});
