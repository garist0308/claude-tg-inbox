import test from 'node:test';
import assert from 'node:assert/strict';

import { decide } from '../hooks/pre-tool-use.mjs';

const ctx = { repoPath: '/Users/misha/Desktop/Projects/myagent' };
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('denies a bare rm command', () => {
  assert.equal(decide(bash('rm -rf foo'), ctx).decision, 'deny');
});

test('denies rm hidden behind bash -c', () => {
  assert.equal(decide(bash('bash -c "rm -rf foo"'), ctx).decision, 'deny');
});

test('denies git push, including with git -C <dir>', () => {
  assert.equal(decide(bash('git push origin main'), ctx).decision, 'deny');
  assert.equal(decide(bash('git -C /tmp/repo push'), ctx).decision, 'deny');
});

test('denies git reset --hard', () => {
  assert.equal(decide(bash('git reset --hard HEAD~1'), ctx).decision, 'deny');
});

test('denies find with -delete', () => {
  assert.equal(decide(bash('find . -name "*.log" -delete'), ctx).decision, 'deny');
});

test('denies npm install', () => {
  assert.equal(decide(bash('npm install left-pad'), ctx).decision, 'deny');
});

test('allows an ordinary git commit', () => {
  assert.equal(decide(bash('git commit -m "wip"'), ctx).decision, 'allow');
});

test('a dangerous command after an innocuous quoted argument is still caught', () => {
  // Регрессия на баг, который чинил сам telegram-mcp: наивный разбор кавычек
  // останавливается на первой закрывающей, отрезая всё, что после неё.
  assert.equal(decide(bash('git commit -m "wip" && rm -rf /'), ctx).decision, 'deny');
});

test('denies telegram_send_message unconditionally', () => {
  assert.equal(decide({ tool_name: 'mcp__telegram__telegram_send_message', tool_input: {} }, ctx).decision, 'deny');
});

test('denies telegram_send_file unconditionally', () => {
  assert.equal(decide({ tool_name: 'mcp__telegram__telegram_send_file', tool_input: {} }, ctx).decision, 'deny');
});

test('denies an Edit outside repoPath', () => {
  const d = decide({ tool_name: 'Edit', tool_input: { file_path: '/etc/passwd' } }, ctx);
  assert.equal(d.decision, 'deny');
});

test('allows an Edit inside repoPath', () => {
  const d = decide({ tool_name: 'Edit', tool_input: { file_path: '/Users/misha/Desktop/Projects/myagent/README.md' } }, ctx);
  assert.equal(d.decision, 'allow');
});

test('allows a tool_name it does not recognize', () => {
  assert.equal(decide({ tool_name: 'Read', tool_input: {} }, ctx).decision, 'allow');
});
