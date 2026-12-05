import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeUpdate, createTaskFromMessage, classify } from '../src/taskmachine.mjs';

const OWNER = 1332284552;
const CHAT = -5482050917;

function task(overrides = {}) {
  return {
    id: '1', state: 'claimed', chatId: CHAT, messageIds: ['1'], mediaGroupId: null,
    text: '', attachments: [], voiceDate: null, sessionId: null, askMessageId: null,
    ambiguousResolutions: 0, attempts: 0, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', pendingAmbiguous: null,
    ...overrides,
  };
}

function msg(overrides = {}) {
  return {
    messageId: '10', chatId: CHAT, fromId: OWNER, date: 1700000000, text: 'привет',
    mediaGroupId: null, replyToMessageId: null, attachment: null,
    ...overrides,
  };
}

// --- normalizeUpdate ---

test('normalizeUpdate returns null for a non-message update', () => {
  assert.equal(normalizeUpdate({ update_id: 1, my_chat_member: {} }), null);
});

test('normalizeUpdate reads caption as text when there is no text field', () => {
  const n = normalizeUpdate({ message: { message_id: 5, chat: { id: CHAT }, date: 1, caption: 'подпись' } });
  assert.equal(n.text, 'подпись');
});

test('normalizeUpdate extracts the largest photo size as the attachment', () => {
  const n = normalizeUpdate({
    message: {
      message_id: 5, chat: { id: CHAT }, date: 1,
      photo: [{ file_id: 'small', file_size: 100 }, { file_id: 'big', file_size: 9000 }],
    },
  });
  assert.deepEqual(n.attachment, { kind: 'photo', fileId: 'big', fileSize: 9000 });
});

test('normalizeUpdate reads reply_to_message and media_group_id', () => {
  const n = normalizeUpdate({
    message: {
      message_id: 5, chat: { id: CHAT }, date: 1, text: 'x',
      reply_to_message: { message_id: 3 }, media_group_id: '777',
    },
  });
  assert.equal(n.replyToMessageId, '3');
  assert.equal(n.mediaGroupId, '777');
});

// --- classify ---

test('classify ignores a message from someone other than the owner', () => {
  const d = classify(msg({ fromId: 999 }), { tasks: [], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.equal(d.action, 'ignore');
});

test('classify ignores a message in a different chat', () => {
  const d = classify(msg({ chatId: -1 }), { tasks: [], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.equal(d.action, 'ignore');
});

test('classify matches a reply to the pending question as reply', () => {
  const t = task({ id: '7', state: 'asking', askMessageId: '55' });
  const d = classify(msg({ replyToMessageId: '55' }), { tasks: [t], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.deepEqual(d, { action: 'reply', taskId: '7' });
});

test('a reply to an old, already-resolved bot message is not matched as reply, falls to new', () => {
  const t = task({ id: '7', state: 'done', askMessageId: '55' });
  const d = classify(msg({ replyToMessageId: '55' }), { tasks: [t], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.equal(d.action, 'new');
});

test('classify merges a second album message into the existing claimed task', () => {
  const t = task({ id: '7', state: 'claimed', mediaGroupId: '777' });
  const d = classify(msg({ mediaGroupId: '777' }), { tasks: [t], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.deepEqual(d, { action: 'album', taskId: '7' });
});

test('classify does not merge into an album task that already moved past claimed', () => {
  const t = task({ id: '7', state: 'running', mediaGroupId: '777' });
  const d = classify(msg({ mediaGroupId: '777' }), { tasks: [t], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.equal(d.action, 'new');
});

test('an unrelated message with exactly one asking task is ambiguous', () => {
  const t = task({ id: '7', state: 'asking' });
  const d = classify(msg(), { tasks: [t], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.deepEqual(d, { action: 'ambiguous', taskId: '7' });
});

test('an unrelated message with two asking tasks is new, not ambiguous', () => {
  const t1 = task({ id: '7', state: 'asking' });
  const t2 = task({ id: '8', state: 'asking' });
  const d = classify(msg(), { tasks: [t1, t2], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.deepEqual(d, { action: 'new', remindTaskId: null });
});

test('an asking task at the ambiguous-resolutions limit produces new with remindTaskId set', () => {
  const t = task({ id: '7', state: 'asking', ambiguousResolutions: 3 });
  const d = classify(msg(), { tasks: [t], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.deepEqual(d, { action: 'new', remindTaskId: '7' });
});

test('a plain message with no pending task is new with remindTaskId null', () => {
  const d = classify(msg(), { tasks: [], ownerId: OWNER, chatId: CHAT, maxAmbiguousResolutions: 3 });
  assert.deepEqual(d, { action: 'new', remindTaskId: null });
});

// --- createTaskFromMessage ---

test('createTaskFromMessage sets state claimed, pendingAmbiguous null, and wraps the attachment in a one-item array', () => {
  const t = createTaskFromMessage(msg({ attachment: { kind: 'photo', fileId: 'f1', fileSize: 10 } }), { path: '/tmp/x.jpg', kind: 'photo' });
  assert.equal(t.state, 'claimed');
  assert.equal(t.pendingAmbiguous, null);
  assert.deepEqual(t.attachments, [{ path: '/tmp/x.jpg', kind: 'photo' }]);
  assert.equal(t.id, '10');
  assert.deepEqual(t.messageIds, ['10']);
  // Ответы владельца живут отдельно от постановки задачи — см. store.mjs.
  assert.deepEqual(t.replies, []);
});

test('createTaskFromMessage with no attachment produces an empty attachments array and null voiceDate', () => {
  const t = createTaskFromMessage(msg(), null);
  assert.deepEqual(t.attachments, []);
  assert.equal(t.voiceDate, null);
});

test('createTaskFromMessage sets voiceDate from the message date only when the attachment kind is voice', () => {
  const t = createTaskFromMessage(msg({ date: 123456 }), { path: '/tmp/v.ogg', kind: 'voice' });
  assert.equal(t.voiceDate, 123456);
  const t2 = createTaskFromMessage(msg({ date: 123456 }), { path: '/tmp/d.pdf', kind: 'document' });
  assert.equal(t2.voiceDate, null);
});
