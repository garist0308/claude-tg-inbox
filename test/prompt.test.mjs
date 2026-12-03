import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTaskPrompt, buildClassifyPrompt } from '../src/prompt.mjs';

const cfg = { repoPath: '/Users/misha/Desktop/Projects/myagent', chatId: -5482050917, groupTitle: 'Claude Code' };

function task(overrides = {}) {
  return { text: 'почини кнопку', attachments: [], voiceDate: null, ...overrides };
}

test('buildTaskPrompt includes the task text and the repo path', () => {
  const p = buildTaskPrompt(task(), cfg);
  assert.match(p, /почини кнопку/);
  assert.match(p, /\/Users\/misha\/Desktop\/Projects\/myagent/);
});

test('buildTaskPrompt lists every attachment with its absolute path and kind', () => {
  const p = buildTaskPrompt(task({ attachments: [{ path: '/tmp/a.jpg', kind: 'photo' }, { path: '/tmp/b.pdf', kind: 'document' }] }), cfg);
  assert.match(p, /\[photo\] \/tmp\/a\.jpg/);
  assert.match(p, /\[document\] \/tmp\/b\.pdf/);
});

test('buildTaskPrompt adds MTProto voice-lookup instructions only when a voice attachment is present', () => {
  const withVoice = buildTaskPrompt(task({ attachments: [{ path: '/tmp/v.ogg', kind: 'voice' }], voiceDate: 1700000000 }), cfg);
  assert.match(withVoice, /telegram_read_messages/);
  const without = buildTaskPrompt(task(), cfg);
  assert.doesNotMatch(without, /telegram_read_messages/);
});

test('buildTaskPrompt explicitly forbids id-based lookup and points at date matching instead', () => {
  const p = buildTaskPrompt(task({ attachments: [{ path: '/tmp/v.ogg', kind: 'voice' }], voiceDate: 1700000000 }), cfg);
  assert.match(p, /НЕЛЬЗЯ/);
  assert.match(p, /date/);
});

test('buildClassifyPrompt explains both outcomes and the exact new_task marker', () => {
  const p = buildClassifyPrompt('а теперь почини другое', cfg);
  assert.match(p, /а теперь почини другое/);
  assert.match(p, /TASK_STATE: new_task/);
  assert.match(p, /ОТВЕТ/);
});
