// Очередь исходящих сообщений демона (не сессии — та шлёт через tg-say
// напрямую). Нужна затем, что Bot API может временно отказать (сеть, лимит), а
// терять итоговый отчёт из-за этого нельзя.
import { mkdir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { OUTBOX_DIR } from './paths.mjs';
import { atomicWriteJson, readJson } from './store.mjs';

/**
 * @typedef {{ chatId: number, text: string, replyToMessageId?: string }} OutboxEntry
 */

let counter = 0;

/**
 * Кладёт сообщение в очередь. Имя файла — по времени и счётчику, чтобы
 * порядок flush совпадал с порядком постановки даже при вызовах в одну
 * миллисекунду.
 *
 * @param {OutboxEntry} entry
 * @returns {Promise<void>}
 */
export async function enqueue(entry) {
  await mkdir(OUTBOX_DIR, { recursive: true });
  const name = `${Date.now()}.${String(counter++).padStart(6, '0')}.json`;
  await atomicWriteJson(join(OUTBOX_DIR, name), entry);
}

/**
 * Пытается отправить всё, что накопилось, от старых к новым. Останавливается
 * на первой неудаче — остальное остаётся в очереди на следующий вызов, а
 * порядок доставки не ломается (не отправляем №3, пока не ушло №2).
 *
 * @param {import('./botapi.mjs').BotApi} botApi
 * @returns {Promise<{ sent: number, pending: number }>}
 */
export async function flush(botApi) {
  let names;
  try {
    names = (await readdir(OUTBOX_DIR)).filter((n) => n.endsWith('.json')).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return { sent: 0, pending: 0 };
    throw err;
  }

  let sent = 0;
  for (const name of names) {
    const path = join(OUTBOX_DIR, name);
    const entry = await readJson(path, null);
    if (entry === null) {
      // Битый файл в очереди — не блокируем остальные, просто пропускаем его
      // навсегда (он уже ничего полезного не несёт).
      await unlink(path).catch(() => {});
      continue;
    }
    try {
      await botApi.sendMessage(entry.chatId, entry.text, { replyToMessageId: entry.replyToMessageId });
    } catch {
      return { sent, pending: names.length - sent };
    }
    await unlink(path);
    sent++;
  }
  return { sent, pending: 0 };
}
