// CLAUDE_TG_HOME подменяется один раз на весь файл — см. test/store.test.mjs.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-intake-'));
process.env.CLAUDE_TG_HOME = HOME;
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

const { runIntakeOnce } = await import('../src/intake.mjs');
const { readTask, listTasks, readOffset } = await import('../src/store.mjs');
const { INBOX_DIR, OUTBOX_DIR } = await import('../src/paths.mjs');

beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

const OWNER = 1332284552;
const CHAT = -5482050917;
const cfg = { ownerId: OWNER, chatId: CHAT, pollingTimeoutSec: 30, maxFileMb: 20 };

function rawMessage(id, overrides = {}) {
  return {
    update_id: id,
    message: { message_id: id, chat: { id: CHAT }, from: { id: OWNER }, date: 1700000000, text: 'привет', ...overrides },
  };
}

function fakeBotApi({ updates = [], fileSize = 100, downloadShouldThrow = false } = {}) {
  const reactions = [];
  const downloadCalls = [];
  return {
    reactions,
    downloadCalls,
    async getUpdates() {
      return updates;
    },
    async setMessageReaction(chatId, messageId, emoji) {
      reactions.push({ chatId, messageId, emoji });
    },
    async getFile(fileId) {
      return { filePath: `photos/${fileId}.jpg`, fileSize };
    },
    async downloadFile(filePath, destPath) {
      downloadCalls.push({ filePath, destPath });
      if (downloadShouldThrow) throw new Error('network boom');
      mkdirSync(join(destPath, '..'), { recursive: true });
      writeFileSync(destPath, 'данные файла');
    },
  };
}

test('a brand-new text message creates a claimed task and reacts with 👀', async () => {
  const bot = fakeBotApi({ updates: [rawMessage(1)] });
  await runIntakeOnce({ botApi: bot, cfg });
  const tasks = await listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].state, 'claimed');
  assert.equal(tasks[0].text, 'привет');
  assert.deepEqual(bot.reactions, [{ chatId: CHAT, messageId: '1', emoji: '👀' }]);
  assert.equal(await readOffset(), 2);
});

test('offset only advances past updates that were fully written before a later one fails', async () => {
  const bot = fakeBotApi({
    updates: [rawMessage(1), { update_id: 2, message: { message_id: 2, chat: { id: CHAT }, from: { id: OWNER }, date: 1, text: 'x', photo: [{ file_id: 'f1' }] } }],
    downloadShouldThrow: true,
  });
  await assert.rejects(() => runIntakeOnce({ botApi: bot, cfg }));
  assert.equal(await readOffset(), 2); // прошёл апдейт 1 (id+1=2), апдейт 2 — нет
  assert.notEqual(await readTask('1'), null);
  assert.equal(await readTask('2'), null);
});

test('a photo attachment is downloaded into inbox/<id>/ and recorded on the task', async () => {
  const bot = fakeBotApi({
    updates: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, from: { id: OWNER }, date: 1, photo: [{ file_id: 'abc', file_size: 500 }] } }],
  });
  await runIntakeOnce({ botApi: bot, cfg });
  const task = await readTask('1');
  assert.equal(task.attachments.length, 1);
  assert.equal(task.attachments[0].kind, 'photo');
  assert.ok(task.attachments[0].path.startsWith(join(INBOX_DIR, '1')));
  assert.ok(existsSync(task.attachments[0].path));
});

test('a second download for the same file does not call botApi.downloadFile again', async () => {
  const destDir = join(INBOX_DIR, '1');
  mkdirSync(destDir, { recursive: true });
  writeFileSync(join(destDir, 'abc.jpg'), 'уже тут');
  const bot = fakeBotApi({
    updates: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, from: { id: OWNER }, date: 1, photo: [{ file_id: 'abc', file_size: 500 }] } }],
  });
  await runIntakeOnce({ botApi: bot, cfg });
  assert.equal(bot.downloadCalls.length, 0);
});

test('an attachment over maxFileMb is rejected with a ❌ reaction and an outbox message, no task created', async () => {
  const bot = fakeBotApi({
    updates: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, from: { id: OWNER }, date: 1, document: { file_id: 'big', file_size: 50 * 1024 * 1024 } } }],
  });
  await runIntakeOnce({ botApi: bot, cfg });
  assert.equal(await readTask('1'), null);
  assert.deepEqual(bot.reactions, [{ chatId: CHAT, messageId: '1', emoji: '👎' }]);
  assert.equal(readdirSync(OUTBOX_DIR).length, 1);
});

test('two album messages across two separate calls to runIntakeOnce merge into one task', async () => {
  const bot1 = fakeBotApi({
    updates: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, from: { id: OWNER }, date: 1, caption: 'альбом', media_group_id: 'g1', photo: [{ file_id: 'p1', file_size: 10 }] } }],
  });
  await runIntakeOnce({ botApi: bot1, cfg });

  const bot2 = fakeBotApi({
    updates: [{ update_id: 2, message: { message_id: 2, chat: { id: CHAT }, from: { id: OWNER }, date: 1, media_group_id: 'g1', photo: [{ file_id: 'p2', file_size: 10 }] } }],
  });
  await runIntakeOnce({ botApi: bot2, cfg });

  const tasks = await listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, 'альбом');
  assert.equal(tasks[0].attachments.length, 2);
  assert.deepEqual(tasks[0].messageIds, ['1', '2']);
});

test('an unrelated message while one task is asking sets pendingAmbiguous on that task and leaves its state asking', async () => {
  const { writeTask } = await import('../src/store.mjs');
  await writeTask({
    id: '1', state: 'asking', chatId: CHAT, messageIds: ['1'], mediaGroupId: null, text: 'старое',
    attachments: [], voiceDate: null, sessionId: 's1', askMessageId: '99', ambiguousResolutions: 0,
    attempts: 0, createdAt: 'x', updatedAt: 'x', pendingAmbiguous: null,
  });
  const bot = fakeBotApi({ updates: [rawMessage(2, { text: 'а это что-то новое' })] });
  await runIntakeOnce({ botApi: bot, cfg });
  const task = await readTask('1');
  assert.equal(task.state, 'asking');
  assert.equal(task.pendingAmbiguous.message.text, 'а это что-то новое');
  assert.equal(task.pendingAmbiguous.attachment, null);
});

// --- I4: ответ не затирает постановку задачи -------------------------------

const askingTask = (over = {}) => ({
  id: '1', state: 'asking', chatId: CHAT, messageIds: ['1'], mediaGroupId: null, text: 'почини кнопку',
  replies: [], attachments: [], voiceDate: null, sessionId: 's1', askMessageId: '99', ambiguousResolutions: 0,
  attempts: 1, createdAt: 'x', updatedAt: 'x', pendingAmbiguous: null, ...over,
});

test('a reply keeps the original task text and is recorded separately', async () => {
  const { writeTask } = await import('../src/store.mjs');
  await writeTask(askingTask());
  const bot = fakeBotApi({ updates: [rawMessage(2, { text: 'да', reply_to_message: { message_id: 99 } })] });

  await runIntakeOnce({ botApi: bot, cfg });

  const task = await readTask('1');
  assert.equal(task.text, 'почини кнопку');
  assert.deepEqual(task.replies, ['да']);
  assert.equal(task.state, 'running');
  assert.deepEqual(task.messageIds, ['1', '2']);
});

test('two replies stack up in order', async () => {
  const { writeTask } = await import('../src/store.mjs');
  await writeTask(askingTask({ replies: ['первый'] }));
  const bot = fakeBotApi({ updates: [rawMessage(2, { text: 'второй', reply_to_message: { message_id: 99 } })] });

  await runIntakeOnce({ botApi: bot, cfg });

  assert.deepEqual((await readTask('1')).replies, ['первый', 'второй']);
});

// --- I2: голосовое в ответе и в альбоме тоже нуждается в дате ---------------

test('a voice reply sets voiceDate, so the prompt does not send the session to 1970', async () => {
  const { writeTask } = await import('../src/store.mjs');
  await writeTask(askingTask());
  const bot = fakeBotApi({
    updates: [{
      update_id: 2,
      message: {
        message_id: 2, chat: { id: CHAT }, from: { id: OWNER }, date: 1700000123,
        reply_to_message: { message_id: 99 }, voice: { file_id: 'v1', file_size: 1000 },
      },
    }],
  });

  await runIntakeOnce({ botApi: bot, cfg });

  const task = await readTask('1');
  assert.equal(task.voiceDate, 1700000123);
  assert.equal(task.attachments[0].kind, 'voice');
});

test('a voice album part sets voiceDate too', async () => {
  const bot1 = fakeBotApi({
    updates: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, from: { id: OWNER }, date: 1, caption: 'вот', media_group_id: 'g1', photo: [{ file_id: 'p1', file_size: 10 }] } }],
  });
  await runIntakeOnce({ botApi: bot1, cfg });

  const bot2 = fakeBotApi({
    updates: [{ update_id: 2, message: { message_id: 2, chat: { id: CHAT }, from: { id: OWNER }, date: 1700000456, media_group_id: 'g1', voice: { file_id: 'v1', file_size: 10 } } }],
  });
  await runIntakeOnce({ botApi: bot2, cfg });

  const task = await readTask('1');
  assert.equal(task.voiceDate, 1700000456);
  assert.equal(task.text, 'вот');
  assert.equal(task.attachments.length, 2);
});

test('an album part without voice leaves an existing voiceDate alone', async () => {
  const bot1 = fakeBotApi({
    updates: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, from: { id: OWNER }, date: 1700000111, media_group_id: 'g1', voice: { file_id: 'v1', file_size: 10 } } }],
  });
  await runIntakeOnce({ botApi: bot1, cfg });

  const bot2 = fakeBotApi({
    updates: [{ update_id: 2, message: { message_id: 2, chat: { id: CHAT }, from: { id: OWNER }, date: 1700000999, media_group_id: 'g1', photo: [{ file_id: 'p1', file_size: 10 }] } }],
  });
  await runIntakeOnce({ botApi: bot2, cfg });

  assert.equal((await readTask('1')).voiceDate, 1700000111);
});

test('a reminder is enqueued when classify returns remindTaskId', async () => {
  const { writeTask } = await import('../src/store.mjs');
  await writeTask({
    id: '1', state: 'asking', chatId: CHAT, messageIds: ['1'], mediaGroupId: null, text: 'старое',
    attachments: [], voiceDate: null, sessionId: 's1', askMessageId: '99', ambiguousResolutions: 3,
    attempts: 0, createdAt: 'x', updatedAt: 'x', pendingAmbiguous: null,
  });
  const bot = fakeBotApi({ updates: [rawMessage(2, { text: 'новая задача' })] });
  await runIntakeOnce({ botApi: bot, cfg });
  assert.equal(readdirSync(OUTBOX_DIR).length, 1);
  const task2 = await readTask('2');
  assert.equal(task2.state, 'claimed');
});

test('a message aimed at a task file that vanished is skipped, not retried forever', async () => {
  // Файл задачи исчезает ровно между listTasks (classify уже решил «reply») и
  // чтением задачи — качаем вложение, вот и окно. Без проверки тут был бы
  // TypeError, offset не сдвинулся бы, и приём встал бы на этом сообщении
  // навсегда.
  const { writeTask } = await import('../src/store.mjs');
  const { TASKS_DIR } = await import('../src/paths.mjs');
  const { rmSync } = await import('node:fs');
  await writeTask(askingTask());

  const update = {
    update_id: 2,
    message: {
      message_id: 2, chat: { id: CHAT }, from: { id: OWNER }, date: 1,
      reply_to_message: { message_id: 99 }, photo: [{ file_id: 'p1', file_size: 10 }],
    },
  };
  const bot = fakeBotApi({ updates: [update] });
  const realDownload = bot.downloadFile;
  bot.downloadFile = async (...args) => {
    rmSync(join(TASKS_DIR, '1.json'), { force: true });
    return realDownload(...args);
  };

  await runIntakeOnce({ botApi: bot, cfg });

  assert.equal(await readOffset(), 3);
  assert.equal(await readTask('2'), null); // задачу из этого сообщения не создаём
});
