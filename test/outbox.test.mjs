// CLAUDE_TG_HOME подменяется один раз на весь файл — см. test/store.test.mjs
// для объяснения, почему это обязано случиться до первого import.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-outbox-'));
process.env.CLAUDE_TG_HOME = HOME;
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

const { chunkText, enqueue, flush, FAILED_DIR, MAX_CHUNKS, MAX_TEXT_LENGTH } = await import('../src/outbox.mjs');

beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

const queued = () => readdirSync(join(HOME, 'outbox')).filter((n) => n.endsWith('.json'));
const setAside = () => (existsSync(FAILED_DIR) ? readdirSync(FAILED_DIR) : []);

function fakeBotApi(behavior) {
  const calls = [];
  return {
    calls,
    async sendMessage(chatId, text, opts) {
      calls.push({ chatId, text, opts });
      const verdict = behavior(calls.length);
      if (verdict === 'fail') throw new Error('boom');
      if (typeof verdict === 'number') {
        // Так отказывает Telegram: описание плюс код ответа.
        const err = new Error(`HTTP ${verdict}`);
        err.statusCode = verdict;
        throw err;
      }
      return { messageId: String(calls.length) };
    },
  };
}

test('enqueue then flush sends the message and removes the file', async () => {
  await enqueue({ chatId: 1, text: 'hi' });
  const bot = fakeBotApi(() => 'ok');
  const result = await flush(bot);
  assert.deepEqual(result, { sent: 1, pending: 0, failed: 0 });
  assert.deepEqual(bot.calls[0], { chatId: 1, text: 'hi', opts: { replyToMessageId: undefined } });
  assert.deepEqual(queued(), []);
});

test('flush sends entries in the order they were enqueued', async () => {
  await enqueue({ chatId: 1, text: 'first' });
  await enqueue({ chatId: 1, text: 'second' });
  await enqueue({ chatId: 1, text: 'third' });
  const bot = fakeBotApi(() => 'ok');
  await flush(bot);
  assert.deepEqual(bot.calls.map((c) => c.text), ['first', 'second', 'third']);
});

test('flush stops at the first transient failure and leaves later entries queued', async () => {
  await enqueue({ chatId: 1, text: 'first' });
  await enqueue({ chatId: 1, text: 'second' });
  const bot = fakeBotApi((n) => (n === 1 ? 'fail' : 'ok'));
  const result = await flush(bot);
  assert.deepEqual(result, { sent: 0, pending: 2, failed: 0 });
  assert.equal(queued().length, 2);
});

test('flush with an empty queue returns zeroes', async () => {
  const bot = fakeBotApi(() => 'ok');
  assert.deepEqual(await flush(bot), { sent: 0, pending: 0, failed: 0 });
});

// --- C4: очередь не имеет права заклинить на одном сообщении ----------------

test('a permanently rejected entry is set aside instead of blocking everything behind it', async () => {
  // 400 — это, например, MESSAGE_TOO_LONG: повторять можно вечно, без толку.
  await enqueue({ chatId: 1, text: 'плохое' });
  await enqueue({ chatId: 1, text: 'хорошее' });
  const bot = fakeBotApi((n) => (n === 1 ? 400 : 'ok'));

  const result = await flush(bot);

  assert.deepEqual(result, { sent: 1, pending: 0, failed: 1 });
  assert.deepEqual(bot.calls.map((c) => c.text), ['плохое', 'хорошее']);
  assert.deepEqual(queued(), []);
  assert.equal(setAside().length, 1);
});

test('a 429 is retried, not set aside', async () => {
  // Лимит Telegram — ровно тот случай, для которого очередь и существует.
  await enqueue({ chatId: 1, text: 'отчёт' });
  const bot = fakeBotApi(() => 429);

  const result = await flush(bot);

  assert.deepEqual(result, { sent: 0, pending: 1, failed: 0 });
  assert.equal(queued().length, 1);
  assert.deepEqual(setAside(), []);
});

test('a 5xx is retried, not set aside', async () => {
  await enqueue({ chatId: 1, text: 'отчёт' });
  const result = await flush(fakeBotApi(() => 502));
  assert.deepEqual(result, { sent: 0, pending: 1, failed: 0 });
  assert.equal(queued().length, 1);
});

test('a corrupt queue file is set aside, not retried forever', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(join(HOME, 'outbox'), { recursive: true });
  writeFileSync(join(HOME, 'outbox', '1.json'), '{битый');
  await enqueue({ chatId: 1, text: 'хорошее' });

  const bot = fakeBotApi(() => 'ok');
  const result = await flush(bot);

  assert.equal(result.failed, 1);
  assert.equal(result.sent, 1);
  assert.deepEqual(queued(), []);
});

// --- C4: текст приводится к тому, что Bot API вообще принимает --------------

test('empty or blank text is never enqueued', async () => {
  assert.deepEqual(await enqueue({ chatId: 1, text: '' }), { queued: 0 });
  assert.deepEqual(await enqueue({ chatId: 1, text: '   \n ' }), { queued: 0 });
  assert.deepEqual(await enqueue({ chatId: 1, text: undefined }), { queued: 0 });
  assert.equal(existsSync(join(HOME, 'outbox')) ? queued().length : 0, 0);
});

test('a text longer than Telegram allows is chunked, and only the first chunk replies', async () => {
  const long = `${'а'.repeat(MAX_TEXT_LENGTH)}\n${'б'.repeat(100)}`;
  const result = await enqueue({ chatId: 1, text: long, replyToMessageId: '42' });

  assert.equal(result.queued, 2);
  const bot = fakeBotApi(() => 'ok');
  await flush(bot);
  assert.equal(bot.calls.length, 2);
  for (const call of bot.calls) assert.ok(call.text.length <= MAX_TEXT_LENGTH, `кусок длиной ${call.text.length}`);
  assert.equal(bot.calls[0].opts.replyToMessageId, '42');
  assert.equal(bot.calls[1].opts.replyToMessageId, undefined);
});

test('chunkText prefers a line break and marks the tail it had to drop', () => {
  // На два символа длиннее предела — разрез обязан пройти по переводу строки,
  // а не посреди слова.
  const head = 'а'.repeat(MAX_TEXT_LENGTH - 2);
  assert.deepEqual(chunkText(`${head}\nхвост`), [head, 'хвост']);
  // А то, что в предел влезло, не режется вообще.
  assert.deepEqual(chunkText('короткий\nтекст'), ['короткий\nтекст']);

  const huge = 'я'.repeat(MAX_TEXT_LENGTH * (MAX_CHUNKS + 2));
  const chunks = chunkText(huge);
  assert.equal(chunks.length, MAX_CHUNKS);
  assert.match(chunks[chunks.length - 1], /обрезано/);
  for (const chunk of chunks) assert.ok(chunk.length <= MAX_TEXT_LENGTH);
});

test('chunkText returns nothing for nothing', () => {
  assert.deepEqual(chunkText(''), []);
  assert.deepEqual(chunkText(null), []);
  assert.deepEqual(chunkText('  '), []);
});
