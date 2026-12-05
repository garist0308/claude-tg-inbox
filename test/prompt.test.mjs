import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import { buildTaskPrompt, buildClassifyPrompt, TG_SAY_PATH } from '../src/prompt.mjs';

const cfg = { repoPath: '/Users/misha/Desktop/Projects/myagent', chatId: -5482050917, groupTitle: 'Claude Code' };

function task(overrides = {}) {
  return { text: 'почини кнопку', replies: [], attachments: [], voiceDate: null, sessionId: null, ...overrides };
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
  assert.match(p, /2023-11-14T22:13:20\.000Z/);
});

// --- C5: сессия обязана знать, как позвать tg-say ---------------------------

test('every prompt carries the absolute path to tg-say, and that file really exists', () => {
  // cwd сессии — myagent, в нём tg-say.mjs нет и не будет: без абсолютного
  // пути вся схема «спроси и усни» не работает вообще.
  assert.ok(TG_SAY_PATH.startsWith('/'), TG_SAY_PATH);
  assert.match(TG_SAY_PATH, /bin\/tg-say\.mjs$/);
  assert.ok(existsSync(TG_SAY_PATH), `${TG_SAY_PATH} должен существовать`);

  for (const p of [buildTaskPrompt(task(), cfg), buildClassifyPrompt({ message: { text: 'да' }, attachment: null }, cfg)]) {
    assert.match(p, new RegExp(`node ${TG_SAY_PATH.replace(/[.]/g, '\\.')} "текст"`));
    assert.match(p, /--reply-to <messageId>/);
    assert.match(p, /\{"messageId":"\.\.\."\}/);
    assert.doesNotMatch(p, /(?<!\/)bin\/tg-say\.mjs(?! )/); // только абсолютный путь, без относительного
  }
});

test('the prompt says the asking marker needs the id tg-say printed', () => {
  const p = buildTaskPrompt(task(), cfg);
  assert.match(p, /TASK_STATE: asking <messageId>/);
  assert.match(p, /обязателен/);
});

// --- I4: ответ не должен затирать постановку задачи -------------------------

test('a continuation prompt reads as an answer, not as the original task restated', () => {
  const p = buildTaskPrompt(task({ sessionId: 's1', replies: ['да'] }), cfg);
  assert.match(p, /Ответ пришёл/);
  assert.match(p, /да/);
  assert.match(p, /Продолжай ту же работу/);
  // Исходный текст остаётся напоминанием, а не новой постановкой задачи.
  assert.doesNotMatch(p, /Задача из Telegram-группы/);
  assert.match(p, /почини кнопку/);
});

test('the last reply is the one the resumed session gets', () => {
  const p = buildTaskPrompt(task({ sessionId: 's1', replies: ['первый ответ', 'нет, вот так'] }), cfg);
  assert.match(p, /нет, вот так/);
});

test('a task with replies but no session is still a fresh task prompt', () => {
  // Без sessionId возобновлять нечего: это новая задача, её надо поставить целиком.
  const p = buildTaskPrompt(task({ replies: ['да'] }), cfg);
  assert.match(p, /Задача из Telegram-группы/);
});

test('a voice reply makes the continuation prompt ask for that transcript', () => {
  const p = buildTaskPrompt(
    task({ sessionId: 's1', replies: [''], attachments: [{ path: '/tmp/v.ogg', kind: 'voice' }], voiceDate: 1700000000 }),
    cfg,
  );
  assert.match(p, /Ответ пришёл/);
  assert.match(p, /telegram_read_messages/);
});

// --- I2: разрешающий ход тоже бывает голосовым ------------------------------

test('buildClassifyPrompt explains both outcomes and the exact new_task marker', () => {
  const p = buildClassifyPrompt({ message: { text: 'а теперь почини другое' }, attachment: null }, cfg);
  assert.match(p, /а теперь почини другое/);
  assert.match(p, /TASK_STATE: new_task/);
  assert.match(p, /ОТВЕТ/);
});

test('buildClassifyPrompt tells the session where to get the transcript of a voice message', () => {
  // У голосового .text пустой, и без этого блока сессия решала бы судьбу
  // задачи по пустой строке.
  const p = buildClassifyPrompt(
    { message: { text: '', date: 1700000000 }, attachment: { path: '/tmp/v.ogg', kind: 'voice' } },
    cfg,
  );
  assert.match(p, /голосовое/);
  assert.match(p, /telegram_read_messages/);
  assert.match(p, /2023-11-14T22:13:20\.000Z/);
  assert.match(p, /\[voice\] \/tmp\/v\.ogg/);
});

test('buildClassifyPrompt mentions a non-voice attachment without asking for a transcript', () => {
  const p = buildClassifyPrompt(
    { message: { text: '', date: 1700000000 }, attachment: { path: '/tmp/a.jpg', kind: 'photo' } },
    cfg,
  );
  assert.match(p, /\[photo\] \/tmp\/a\.jpg/);
  assert.doesNotMatch(p, /telegram_read_messages/);
});
