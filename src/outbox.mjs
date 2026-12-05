// Очередь исходящих сообщений демона (не сессии — та шлёт через tg-say
// напрямую). Нужна затем, что Bot API может временно отказать (сеть, лимит), а
// терять из-за этого итоговый отчёт нельзя.
//
// Но «повторять, пока не выйдет» — это только про временные отказы. Сообщение,
// которое Telegram не примет никогда (слишком длинное, пустое, запрещённое),
// заклинивало очередь навсегда: всё остальное стояло за ним. Поэтому здесь два
// механизма: на постановке текст приводится к тому, что Bot API вообще
// принимает, а на отправке постоянный отказ (4xx, кроме 429) уносит запись в
// outbox/failed/ и не мешает остальным.
import { mkdir, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { OUTBOX_DIR } from './paths.mjs';
import { atomicWriteJson, readJson } from './store.mjs';

/**
 * @typedef {{ chatId: number, text: string, replyToMessageId?: string }} OutboxEntry
 */

/** Потолок текста у sendMessage — 4096 символов; берём с запасом. */
export const MAX_TEXT_LENGTH = 4000;

/** Сколько кусков максимум отправляем из одного длинного текста. */
export const MAX_CHUNKS = 5;

/** Куда уезжают записи, которые Telegram не примет никогда. */
export const FAILED_DIR = join(OUTBOX_DIR, 'failed');

let counter = 0;

/**
 * Режет текст на куски не длиннее MAX_TEXT_LENGTH, по возможности по границе
 * строки, а не посреди слова. Хвост сверх MAX_CHUNKS отбрасывается с пометкой:
 * отчёт на двадцать экранов в чате всё равно не читают, а очередь он займёт.
 *
 * @param {string} text
 * @returns {string[]} Пустой массив, если отправлять нечего.
 */
export function chunkText(text) {
  const normalized = String(text ?? '').trim();
  if (normalized === '') return [];

  const chunks = [];
  let rest = normalized;
  while (rest !== '' && chunks.length < MAX_CHUNKS) {
    if (rest.length <= MAX_TEXT_LENGTH) {
      chunks.push(rest);
      rest = '';
      break;
    }
    const window = rest.slice(0, MAX_TEXT_LENGTH);
    // Ищем перевод строки во второй половине куска: раньше — и кусок выйдет
    // неоправданно коротким.
    const cut = window.lastIndexOf('\n') > MAX_TEXT_LENGTH / 2 ? window.lastIndexOf('\n') : MAX_TEXT_LENGTH;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest !== '') {
    const mark = '\n…дальше обрезано, целиком — в логе задачи.';
    const last = chunks[chunks.length - 1];
    chunks[chunks.length - 1] = `${last.slice(0, MAX_TEXT_LENGTH - mark.length)}${mark}`;
  }
  return chunks.filter((c) => c !== '');
}

/**
 * Кладёт сообщение в очередь. Имя файла — по времени и счётчику, чтобы
 * порядок flush совпадал с порядком постановки даже при вызовах в одну
 * миллисекунду.
 *
 * Пустой текст не ставится вообще (Telegram отвечает на него постоянным
 * отказом), длинный — разбивается на куски; реплай ставится только у первого,
 * иначе хвост отчёта выглядел бы как пять ответов на одно сообщение.
 *
 * @param {OutboxEntry} entry
 * @returns {Promise<{ queued: number }>}
 */
export async function enqueue(entry) {
  const chunks = chunkText(entry.text);
  if (chunks.length === 0) {
    console.error('outbox: пустой текст, ставить в очередь нечего');
    return { queued: 0 };
  }

  await mkdir(OUTBOX_DIR, { recursive: true });
  for (const [i, text] of chunks.entries()) {
    const name = `${Date.now()}.${String(counter++).padStart(6, '0')}.json`;
    const part = { ...entry, text };
    if (i > 0) delete part.replyToMessageId;
    await atomicWriteJson(join(OUTBOX_DIR, name), part);
  }
  return { queued: chunks.length };
}

/**
 * Отказ, который не станет лучше от повтора: 4xx, кроме 429 (это лимит, его
 * как раз надо повторить). Сетевые ошибки и 5xx statusCode не несут — значит,
 * повторяем.
 *
 * @param {any} err
 * @returns {boolean}
 */
function isPermanent(err) {
  const status = err?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
}

/**
 * Уносит запись из очереди в outbox/failed/ — чтобы её было видно глазами и
 * чтобы она не держала всё, что за ней.
 *
 * @param {string} path
 * @param {string} name
 */
async function setAside(path, name) {
  await mkdir(FAILED_DIR, { recursive: true });
  await rename(path, join(FAILED_DIR, name)).catch(async (err) => {
    console.error(`outbox: не смог перенести ${name} в failed/ (${err.message}), удаляю`);
    await unlink(path).catch(() => {});
  });
}

/**
 * Пытается отправить всё, что накопилось, от старых к новым. На временной
 * ошибке останавливается — остальное остаётся в очереди на следующий вызов, а
 * порядок доставки не ломается (не отправляем №3, пока не ушло №2). На
 * постоянной — убирает запись в failed/ и идёт дальше.
 *
 * @param {import('./botapi.mjs').BotApi} botApi
 * @returns {Promise<{ sent: number, pending: number, failed: number }>}
 */
export async function flush(botApi) {
  let names;
  try {
    names = (await readdir(OUTBOX_DIR)).filter((n) => n.endsWith('.json')).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return { sent: 0, pending: 0, failed: 0 };
    throw err;
  }

  let sent = 0;
  let failed = 0;
  for (const [index, name] of names.entries()) {
    const path = join(OUTBOX_DIR, name);
    const entry = await readJson(path, null).catch(() => null);
    if (entry === null || typeof entry.text !== 'string') {
      // Битый файл в очереди — не блокируем остальные, просто пропускаем его
      // навсегда (он уже ничего полезного не несёт).
      console.error(`outbox: битая запись ${name}, убираю в failed/`);
      await setAside(path, name);
      failed++;
      continue;
    }
    try {
      await botApi.sendMessage(entry.chatId, entry.text, { replyToMessageId: entry.replyToMessageId });
    } catch (err) {
      if (isPermanent(err)) {
        console.error(`outbox: ${name} Telegram не примет (${err.statusCode}: ${err.message}), убираю в failed/. Текст: ${entry.text.slice(0, 120)}`);
        await setAside(path, name);
        failed++;
        continue;
      }
      console.error(`outbox: отправка ${name} не удалась (${err.message}), повторю позже`);
      return { sent, pending: names.length - index, failed };
    }
    await unlink(path);
    sent++;
  }
  return { sent, pending: 0, failed };
}
