import test from 'node:test';
import assert from 'node:assert/strict';

import { parseFinalMarker, decideState } from '../src/outcome.mjs';

test('parseFinalMarker reads TASK_STATE: done as the last line', () => {
  assert.deepEqual(parseFinalMarker('работал работал\nTASK_STATE: done'), { state: 'done' });
});

test('parseFinalMarker reads an asking marker with its message id', () => {
  assert.deepEqual(parseFinalMarker('вопрос\nTASK_STATE: asking 12345'), { state: 'asking', askMessageId: '12345' });
});

test('an asking marker without a message id is a failure, not a silent wait', () => {
  // Реплай сопоставляется с задачей по askMessageId, так что «asking» без id —
  // это задача, которая не дождётся ответа никогда.
  const marker = parseFinalMarker('вопрос\nTASK_STATE: asking');
  assert.equal(marker.state, 'failed');
  assert.match(marker.reason, /messageId/);
  assert.equal(parseFinalMarker('TASK_STATE: asking   ').state, 'failed');
});

test('parseFinalMarker reads a failed marker with its reason text', () => {
  assert.deepEqual(parseFinalMarker('TASK_STATE: failed не нашёл файл'), { state: 'failed', reason: 'не нашёл файл' });
});

test('parseFinalMarker returns unknown when no line matches', () => {
  assert.deepEqual(parseFinalMarker('просто текст без маркера'), { state: 'unknown' });
});

test('parseFinalMarker ignores a TASK_STATE-looking line that is not last', () => {
  const text = 'TASK_STATE: asking 1\nещё подумал и сделал\nTASK_STATE: done';
  assert.deepEqual(parseFinalMarker(text), { state: 'done' });
});

test('decideState passes asking and failed through unchanged', () => {
  assert.equal(decideState({ marker: { state: 'asking', askMessageId: '1' }, isError: false }), 'asking');
  assert.equal(decideState({ marker: { state: 'failed', reason: 'x' }, isError: false }), 'failed');
});

test('decideState turns unknown or done into failed when isError is true', () => {
  assert.equal(decideState({ marker: { state: 'unknown' }, isError: true }), 'failed');
  assert.equal(decideState({ marker: { state: 'done' }, isError: true }), 'failed');
});

test('decideState turns unknown into done when isError is false', () => {
  assert.equal(decideState({ marker: { state: 'unknown' }, isError: false }), 'done');
});
