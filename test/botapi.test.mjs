// Тесты клиента Bot API. Сети здесь нет: fetchImpl подменён фейком, который
// записывает запросы и отдаёт заготовленные ответы.
//
// Ответы собираются настоящим global Response — так тест проходит ровно теми
// путями, какими в бою идёт undici: разбор JSON и чтение тела файла потоком,
// а не самодельная заглушка с методом json().
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBotApi } from '../src/botapi.mjs';

const TOKEN = '12345:TEST-TOKEN';
const API = `https://api.telegram.org/bot${TOKEN}`;

/**
 * Фейковый fetch: пишет вызовы в calls и отдаёт responses по порядку
 * (последний переиспользуется, если вызовов больше, чем заготовок).
 *
 * @param {...(() => Response)} responses Фабрики, а не готовые Response: тело
 *   Response читается один раз, и фабрика не даёт случайно переиспользовать уже
 *   вычерпанное.
 */
function fakeFetch(...responses) {
  const calls = [];
  let i = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      signal: init.signal,
      json: init.body === undefined ? null : JSON.parse(init.body),
    });
    return responses[Math.min(i++, responses.length - 1)]();
  };
  return { calls, fetchImpl };
}

/** Удачный ответ Telegram: {ok:true, result}. */
const okJson = (result) => () => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

/** Отказ Telegram: он приходит с 4xx и описанием в теле. */
const failJson = (description, status = 400) => () =>
  new Response(JSON.stringify({ ok: false, error_code: status, description }), { status });

test('getUpdates posts offset and timeout, returns result array', async () => {
  const { calls, fetchImpl } = fakeFetch(okJson([{ update_id: 7 }, { update_id: 8 }]));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  const updates = await api.getUpdates(42, 30);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API}/getUpdates`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].json, { offset: 42, timeout: 30, allowed_updates: ['message'] });
  assert.deepEqual(updates, [{ update_id: 7 }, { update_id: 8 }]);
});

test('getUpdates passes an abort signal so a half-open socket cannot hang the intake loop', async () => {
  // После сна ноутбука соединение к Telegram бывает живым для нас и мёртвым
  // для них: без таймаута ожидание ответа длится вечно, и приём встаёт молча.
  const { calls, fetchImpl } = fakeFetch(okJson([]));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await api.getUpdates(0, 30);

  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(calls[0].signal.aborted, false);
});

test('getMe returns the bot identity and whether Privacy Mode is off', async () => {
  const { calls, fetchImpl } = fakeFetch(
    okJson({ id: 42, is_bot: true, username: 'misha_tg_claude_bot', can_read_all_group_messages: true }),
  );
  const api = createBotApi({ token: TOKEN, fetchImpl });

  const me = await api.getMe();

  assert.equal(calls[0].url, `${API}/getMe`);
  assert.deepEqual(me, { id: 42, username: 'misha_tg_claude_bot', canReadAllGroupMessages: true });
});

test('getMe reports a missing can_read_all_group_messages as false', async () => {
  const { fetchImpl } = fakeFetch(okJson({ id: 42, username: 'bot' }));
  const api = createBotApi({ token: TOKEN, fetchImpl });
  assert.equal((await api.getMe()).canReadAllGroupMessages, false);
});

test('getMe throws on a bad token so the daemon fails at startup, not mid-task', async () => {
  const { fetchImpl } = fakeFetch(failJson('Unauthorized', 401));
  const api = createBotApi({ token: TOKEN, fetchImpl });
  await assert.rejects(() => api.getMe(), { message: 'Unauthorized' });
});

test('sendMessage returns the new messageId as a string', async () => {
  const { calls, fetchImpl } = fakeFetch(okJson({ message_id: 101, chat: { id: -100500 } }));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  const sent = await api.sendMessage(-100500, 'готово');

  assert.equal(calls[0].url, `${API}/sendMessage`);
  assert.deepEqual(calls[0].json, { chat_id: -100500, text: 'готово' });
  assert.deepEqual(sent, { messageId: '101' });
  assert.equal(typeof sent.messageId, 'string');
});

test('sendMessage with replyToMessageId replies to that message and never fails over a deleted one', async () => {
  const { calls, fetchImpl } = fakeFetch(okJson({ message_id: 102 }));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await api.sendMessage(-100500, 'уточни, пожалуйста', { replyToMessageId: '42' });

  assert.deepEqual(calls[0].json, {
    chat_id: -100500,
    text: 'уточни, пожалуйста',
    // allow_sending_without_reply обязателен: удалённое сообщение-адресат иначе
    // даёт постоянный отказ, который заклинивает очередь исходящих.
    reply_parameters: { message_id: 42, allow_sending_without_reply: true },
  });
});

test('a Telegram refusal carries its status code so the outbox can tell permanent from temporary', async () => {
  const { fetchImpl } = fakeFetch(failJson('Bad Request: message is too long', 400));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await assert.rejects(() => api.sendMessage(-100500, 'очень длинный текст'), (err) => {
    assert.equal(err.statusCode, 400);
    assert.equal(err.telegramErrorCode, 400);
    assert.match(err.message, /too long/);
    return true;
  });
});

test('a 429 carries retry_after', async () => {
  const { fetchImpl } = fakeFetch(
    () => new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }), { status: 429 }),
  );
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await assert.rejects(() => api.sendMessage(-100500, 'x'), (err) => {
    assert.equal(err.statusCode, 429);
    assert.equal(err.retryAfterSec, 7);
    return true;
  });
});

test('setMessageReaction sends one emoji reaction', async () => {
  const { calls, fetchImpl } = fakeFetch(okJson(true));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  const nothing = await api.setMessageReaction(-100500, '42', '👀');

  assert.equal(nothing, undefined);
  assert.equal(calls[0].url, `${API}/setMessageReaction`);
  assert.deepEqual(calls[0].json, {
    chat_id: -100500,
    message_id: 42,
    reaction: [{ type: 'emoji', emoji: '👀' }],
  });
});

test('setMessageReaction(null) sends an empty reaction array', async () => {
  const { calls, fetchImpl } = fakeFetch(okJson(true));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await api.setMessageReaction(-100500, '42', null);

  assert.deepEqual(calls[0].json, { chat_id: -100500, message_id: 42, reaction: [] });
});

test('getFile returns filePath and fileSize', async () => {
  const { calls, fetchImpl } = fakeFetch(
    okJson({ file_id: 'AgACfake', file_unique_id: 'AQADfake', file_size: 2048, file_path: 'photos/file_1.jpg' }),
  );
  const api = createBotApi({ token: TOKEN, fetchImpl });

  const file = await api.getFile('AgACfake');

  assert.equal(calls[0].url, `${API}/getFile`);
  assert.deepEqual(calls[0].json, { file_id: 'AgACfake' });
  assert.deepEqual(file, { filePath: 'photos/file_1.jpg', fileSize: 2048 });
});

test('getFile reports a missing file_size as null', async () => {
  // file_size в File необязателен, и приёму (Task 6) нужно уметь отличить
  // «размер неизвестен» от нуля, иначе проверка лимита соврёт.
  const { fetchImpl } = fakeFetch(okJson({ file_id: 'AgACfake', file_path: 'voice/file_2.oga' }));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  assert.deepEqual(await api.getFile('AgACfake'), { filePath: 'voice/file_2.oga', fileSize: null });
});

test('a method throws with the Telegram description on ok:false', async () => {
  const { fetchImpl } = fakeFetch(failJson('Bad Request: message to react not found'));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await assert.rejects(() => api.setMessageReaction(-100500, '42', '👀'), {
    message: 'Bad Request: message to react not found',
  });
});

test('a reply that is not JSON throws with the HTTP status', async () => {
  // Так выглядит 502 от прокси перед Telegram: тело — html, а не {ok:...}.
  const { fetchImpl } = fakeFetch(() => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
  const api = createBotApi({ token: TOKEN, fetchImpl });

  await assert.rejects(() => api.getUpdates(0, 30), /502/);
});

test('downloadFile writes the body to destPath', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-tg-botapi-'));
  try {
    const { calls, fetchImpl } = fakeFetch(() => new Response('байты картинки', { status: 200 }));
    const api = createBotApi({ token: TOKEN, fetchImpl });
    // Подкаталога ещё нет: downloadFile должен его создать.
    const dest = join(dir, '42', 'file_1.jpg');

    await api.downloadFile('photos/file_1.jpg', dest);

    // Скачивание идёт по другому базовому пути, без /bot<token>/ перед методом.
    assert.equal(calls[0].url, `https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`);
    assert.equal(calls[0].json, null);
    assert.equal(readFileSync(dest, 'utf8'), 'байты картинки');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadFile throws on an HTTP error and leaves no file behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-tg-botapi-'));
  try {
    const { fetchImpl } = fakeFetch(() => new Response('Not Found', { status: 404 }));
    const api = createBotApi({ token: TOKEN, fetchImpl });
    const dest = join(dir, 'file_1.jpg');

    await assert.rejects(() => api.downloadFile('photos/file_1.jpg', dest), /404/);
    assert.equal(existsSync(dest), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadFile leaves nothing behind when the body breaks mid-stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-tg-botapi-'));
  try {
    // Соединение рвётся после первого куска — так выглядит потерянная сеть.
    const broken = () => {
      let sent = false;
      const body = new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode('половина файла'));
            return;
          }
          controller.error(new Error('обрыв соединения'));
        },
      });
      return new Response(body, { status: 200 });
    };
    const { fetchImpl } = fakeFetch(broken);
    const api = createBotApi({ token: TOKEN, fetchImpl });
    const dest = join(dir, 'file_1.jpg');

    await assert.rejects(() => api.downloadFile('photos/file_1.jpg', dest));

    // Ни обрубка на месте файла, ни забытого .part: иначе дедупликация приёма
    // (Task 6) приняла бы недокачанное вложение за готовое.
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBotApi rejects an empty token', () => {
  assert.throws(() => createBotApi({ token: '' }), /token/);
});
