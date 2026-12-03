// CLAUDE_TG_HOME подменяется один раз на весь файл — см. test/store.test.mjs
// для объяснения, почему это обязано случиться до первого import.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-outbox-'));
process.env.CLAUDE_TG_HOME = HOME;
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

const { enqueue, flush } = await import('../src/outbox.mjs');

beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

function fakeBotApi(behavior) {
  const calls = [];
  return {
    calls,
    async sendMessage(chatId, text, opts) {
      calls.push({ chatId, text, opts });
      if (behavior(calls.length) === 'fail') throw new Error('boom');
      return { messageId: String(calls.length) };
    },
  };
}

test('enqueue then flush sends the message and removes the file', async () => {
  await enqueue({ chatId: 1, text: 'hi' });
  const bot = fakeBotApi(() => 'ok');
  const result = await flush(bot);
  assert.deepEqual(result, { sent: 1, pending: 0 });
  assert.deepEqual(bot.calls[0], { chatId: 1, text: 'hi', opts: { replyToMessageId: undefined } });
  assert.equal(readdirSync(join(HOME, 'outbox')).length, 0);
});

test('flush sends entries in the order they were enqueued', async () => {
  await enqueue({ chatId: 1, text: 'first' });
  await enqueue({ chatId: 1, text: 'second' });
  await enqueue({ chatId: 1, text: 'third' });
  const bot = fakeBotApi(() => 'ok');
  await flush(bot);
  assert.deepEqual(bot.calls.map((c) => c.text), ['first', 'second', 'third']);
});

test('flush stops at the first failure and leaves later entries queued', async () => {
  await enqueue({ chatId: 1, text: 'first' });
  await enqueue({ chatId: 1, text: 'second' });
  const bot = fakeBotApi((n) => (n === 1 ? 'fail' : 'ok'));
  const result = await flush(bot);
  assert.deepEqual(result, { sent: 0, pending: 2 });
  assert.equal(readdirSync(join(HOME, 'outbox')).length, 2);
});

test('flush with an empty queue returns {sent:0, pending:0}', async () => {
  const bot = fakeBotApi(() => 'ok');
  assert.deepEqual(await flush(bot), { sent: 0, pending: 0 });
});
