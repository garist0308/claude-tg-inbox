// Тесты для paths/config/store.
//
// Все они работают в выбрасываемом каталоге: CLAUDE_TG_HOME подменяет ~/.claude-tg,
// так что настоящее состояние демона и настоящий токен тесты не видят и не трогают.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'claude-tg-test-'));
process.env.CLAUDE_TG_HOME = HOME;

// Через exit, а не через after(): каталог надо убрать и когда импорт ниже упал,
// и когда тест бросил на середине, иначе в /tmp копится мусор.
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

// paths.mjs вычисляет каталоги один раз при загрузке, поэтому импортируем
// модули только после подмены env — статический import отработал бы раньше.
const { CONFIG_PATH, OFFSET_PATH, TASKS_DIR, HOME: PATHS_HOME } = await import('../src/paths.mjs');
const { atomicWriteJson, listTasks, readJson, readOffset, readTask, updateTask, writeOffset, writeTask } =
  await import('../src/store.mjs');
const { loadConfig } = await import('../src/config.mjs');

// Чистый лист перед каждым тестом: сам HOME остаётся, всё внутри удаляется.
beforeEach(() => {
  for (const entry of readdirSync(HOME)) rmSync(join(HOME, entry), { recursive: true, force: true });
});

/** Валидный config.json той же формы, что настоящий, но с выдуманными значениями. */
const VALID_CONFIG = {
  botToken: 'fake-token-for-tests',
  botUsername: 'test_bot',
  chatId: -100500,
  ownerId: 777,
  groupTitle: 'Test Group',
  repoPath: '/tmp/test-repo',
  pollingTimeoutSec: 30,
  taskTimeoutSec: 1800,
  maxTurns: 60,
  dailyTaskLimit: 40,
  model: 'opus',
  maxFileMb: 20,
};

function writeConfig(config) {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

/** Задача со всеми полями из типажа Task. */
function sampleTask(over = {}) {
  return {
    id: '42',
    state: 'claimed',
    chatId: -100500,
    messageIds: ['42'],
    mediaGroupId: null,
    text: 'почини тесты',
    attachments: [],
    voiceDate: null,
    sessionId: null,
    askMessageId: null,
    ambiguousResolutions: 0,
    attempts: 0,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
    pendingAmbiguous: null,
    ...over,
  };
}

test('updateTask writes only its own fields over the copy that is on disk', async () => {
  // Так теряется правка: раннер держит задачу всю сессию (до получаса), за это
  // время приём дописывает в неё часть альбома, и полная запись устаревшего
  // объекта затёрла бы её.
  const stale = sampleTask();
  await writeTask(stale);
  const fresh = await readTask('42');
  fresh.messageIds = ['42', '43'];
  fresh.attachments = [{ path: '/tmp/a.jpg', kind: 'photo' }];
  await writeTask(fresh);

  const merged = await updateTask(stale, { state: 'done', sessionId: 's1' });

  assert.equal(merged.state, 'done');
  assert.equal(merged.sessionId, 's1');
  assert.deepEqual(merged.messageIds, ['42', '43']);
  assert.deepEqual(merged.attachments, [{ path: '/tmp/a.jpg', kind: 'photo' }]);
  const onDisk = await readTask('42');
  assert.deepEqual(onDisk.messageIds, ['42', '43']);
  assert.equal(onDisk.state, 'done');
});

test('updateTask falls back to the in-memory task when there is no file yet', async () => {
  const merged = await updateTask(sampleTask(), { state: 'running' });
  assert.equal(merged.state, 'running');
  assert.equal((await readTask('42')).text, 'почини тесты');
});

test('updateTask restamps updatedAt', async () => {
  await writeTask(sampleTask());
  const merged = await updateTask(sampleTask(), { state: 'running' });
  assert.notEqual(merged.updatedAt, '2026-12-03T10:00:00.000Z');
});

test('paths puts every state file under CLAUDE_TG_HOME', () => {
  assert.equal(PATHS_HOME, HOME);
  for (const p of [CONFIG_PATH, OFFSET_PATH, TASKS_DIR]) {
    assert.ok(p.startsWith(HOME + '/'), `${p} должен лежать внутри ${HOME}`);
  }
});

test('writeTask then readTask round-trips and stamps updatedAt', async () => {
  const task = sampleTask();
  await writeTask(task);

  const loaded = await readTask('42');
  assert.equal(loaded.id, '42');
  assert.equal(loaded.state, 'claimed');
  assert.equal(loaded.text, 'почини тесты');
  assert.deepEqual(loaded.messageIds, ['42']);
  assert.deepEqual(loaded.attachments, []);

  // createdAt остаётся как был, updatedAt переставлен на now
  assert.equal(loaded.createdAt, '2026-12-03T10:00:00.000Z');
  assert.notEqual(loaded.updatedAt, '2026-12-03T10:00:00.000Z');
  assert.ok(Number.isFinite(Date.parse(loaded.updatedAt)));
  // и тот же штамп виден в переданном объекте, а не только в файле
  assert.equal(loaded.updatedAt, task.updatedAt);

  // задачи, которой нет, — null, а не бросок
  assert.equal(await readTask('999'), null);
});

test('a task carrying pendingAmbiguous round-trips unchanged', async () => {
  const pendingAmbiguous = {
    message: {
      messageId: '51',
      chatId: -100500,
      fromId: 777,
      date: 1764800000,
      text: 'а ещё посмотри логи',
      mediaGroupId: null,
      replyToMessageId: null,
      attachment: null,
    },
    attachment: { path: '/tmp/test-repo/inbox/51/photo.jpg', kind: 'photo' },
  };
  await writeTask(sampleTask({ state: 'asking', askMessageId: '50', pendingAmbiguous }));

  const loaded = await readTask('42');
  assert.deepEqual(loaded.pendingAmbiguous, pendingAmbiguous);
});

test('listTasks returns every task file, empty array when none', async () => {
  assert.deepEqual(await listTasks(), []);

  await writeTask(sampleTask({ id: '2', createdAt: '2026-12-03T11:00:00.000Z' }));
  await writeTask(sampleTask({ id: '1', createdAt: '2026-12-03T10:00:00.000Z' }));

  // по порядку создания, а не в порядке readdir
  assert.deepEqual((await listTasks()).map((t) => t.id), ['1', '2']);

  // посторонние файлы в каталоге задачами не считаются
  writeFileSync(join(TASKS_DIR, 'notes.txt'), 'не задача');
  assert.equal((await listTasks()).length, 2);
});

test('listTasks skips a file with broken JSON and returns the rest', async (ctx) => {
  // console.error здесь ожидаем — заодно и глушим его, чтобы не сорить в вывод тестов
  const logged = ctx.mock.method(console, 'error', () => {});

  await writeTask(sampleTask({ id: '1', createdAt: '2026-12-03T10:00:00.000Z' }));
  await writeTask(sampleTask({ id: '3', createdAt: '2026-12-03T12:00:00.000Z' }));
  writeFileSync(join(TASKS_DIR, '2.json'), '{ "id": "2", "state": "claimed"');

  // одна битая задача не отнимает у вызывающего все остальные
  assert.deepEqual((await listTasks()).map((t) => t.id), ['1', '3']);

  // и о пропуске сказано в stderr, с путём к файлу
  assert.equal(logged.mock.callCount(), 1);
  assert.match(logged.mock.calls[0].arguments[0], /2\.json/);

  // а прямой запрос именно этой задачи по-прежнему бросает, а не отдаёт null
  await assert.rejects(() => readTask('2'), SyntaxError);
});

test('readOffset returns 0 when offset.json does not exist', async () => {
  assert.equal(existsSync(OFFSET_PATH), false);
  assert.equal(await readOffset(), 0);
});

test('readOffset returns 0 when offset.json holds the literal null', async () => {
  // null разбирается как валидный JSON, запасное значение readJson не включается
  writeFileSync(OFFSET_PATH, 'null\n');
  assert.equal(await readOffset(), 0);
});

test('writeOffset then readOffset round-trips', async () => {
  await writeOffset(948123456);
  assert.equal(await readOffset(), 948123456);
});

test('atomicWriteJson leaves no .tmp file behind on success', async () => {
  const path = join(HOME, 'thing.json');
  await atomicWriteJson(path, { a: 1 });
  assert.deepEqual(await readJson(path, null), { a: 1 });
  assert.equal(existsSync(`${path}.tmp`), false);

  // пишет и туда, где каталога ещё нет
  const nested = join(HOME, 'deep', 'nested.json');
  await atomicWriteJson(nested, { b: 2 });
  assert.deepEqual(await readJson(nested, null), { b: 2 });
  assert.equal(existsSync(`${nested}.tmp`), false);

  // readJson отдаёт запасное значение, если файла нет
  assert.deepEqual(await readJson(join(HOME, 'missing.json'), { fallback: true }), { fallback: true });
});

test('two concurrent atomicWriteJson calls to one path leave one whole file', async () => {
  const path = join(HOME, 'race.json');
  // Полезная нагрузка крупная нарочно: на одном фиксированном <путь>.tmp записи
  // успели бы перемешаться, и JSON.parse ниже увидел бы обрывок.
  const first = { who: 'first', filler: 'a'.repeat(100_000) };
  const second = { who: 'second', filler: 'b'.repeat(100_000) };

  await Promise.all([atomicWriteJson(path, first), atomicWriteJson(path, second)]);

  // на месте — ровно один из двух, целиком
  const loaded = await readJson(path, null);
  assert.ok(loaded?.who === 'first' || loaded?.who === 'second', `неожиданное содержимое: ${loaded?.who}`);
  assert.deepEqual(loaded, loaded.who === 'first' ? first : second);

  // и ни одного временного файла после себя
  assert.deepEqual(readdirSync(HOME).filter((name) => name.endsWith('.tmp')), []);
});

test('loadConfig returns every field of a well-formed config', () => {
  writeConfig(VALID_CONFIG);
  assert.deepEqual(loadConfig(), VALID_CONFIG);
});

test('loadConfig throws a clear error when chatId is missing', () => {
  const { chatId, ...withoutChatId } = VALID_CONFIG;
  writeConfig(withoutChatId);
  assert.throws(() => loadConfig(), /chatId/);
});

test('loadConfig throws when a numeric field is a string', () => {
  writeConfig({ ...VALID_CONFIG, maxTurns: '60' });
  assert.throws(() => loadConfig(), /maxTurns/);
});

test('loadConfig throws a clear error when config.json does not exist', () => {
  assert.equal(existsSync(CONFIG_PATH), false);
  assert.throws(() => loadConfig(), /config\.json/);
});
