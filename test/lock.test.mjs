// CLAUDE_TG_HOME подменяется один раз на весь файл — см. test/store.test.mjs.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-lock-'));
process.env.CLAUDE_TG_HOME = HOME;
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

const { acquireLock, LOCK_PATH } = await import('../src/lock.mjs');

beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

test('acquireLock writes our pid and release removes the file', () => {
  const lock = acquireLock();
  assert.equal(lock.path, LOCK_PATH);
  assert.equal(readFileSync(LOCK_PATH, 'utf8').trim(), String(process.pid));
  lock.release();
  assert.equal(existsSync(LOCK_PATH), false);
});

test('release twice is harmless', () => {
  const lock = acquireLock();
  lock.release();
  lock.release();
  assert.equal(existsSync(LOCK_PATH), false);
});

test('a second daemon refuses to start while the first one is alive', () => {
  // Чужой, но заведомо живой pid: процесс самого теста.
  writeFileSync(LOCK_PATH, `${process.pid}\n`);
  assert.throws(() => acquireLock(), /уже запущен/);
});

test('a stale pidfile from a killed daemon is cleared instead of blocking forever', () => {
  // kill -9 не даёт снять замок, и launchd с KeepAlive упёрся бы в него навсегда.
  writeFileSync(LOCK_PATH, '2147483646\n');
  const lock = acquireLock();
  assert.equal(readFileSync(LOCK_PATH, 'utf8').trim(), String(process.pid));
  lock.release();
});

test('an unreadable pidfile is treated as stale, not as a running daemon', () => {
  writeFileSync(LOCK_PATH, 'мусор\n');
  const lock = acquireLock();
  assert.equal(readFileSync(LOCK_PATH, 'utf8').trim(), String(process.pid));
  lock.release();
});
