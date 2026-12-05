// Клиент Bot API: тонкая обёртка над HTTP Telegram и больше ничего. Про задачи,
// очереди и разбор апдейтов он не знает — это дело других модулей.
//
// fetchImpl инъектируется (по умолчанию глобальный fetch) ровно затем, чтобы
// тесты проверяли настоящие запросы и настоящие ответы, не выходя в сеть.
//
// Все методы, кроме скачивания файла, — POST с JSON-телом на
// https://api.telegram.org/bot<token>/<метод>. Telegram отвечает JSON'ом
// {ok: true, result} или {ok: false, description} (с кодом 4xx), поэтому тело
// разбирается всегда, а не только на HTTP 200.
//
// Message_id у Telegram числовой, а внутри демона он строка (им называются
// файлы задач) — границу этих двух представлений держит этот модуль: наружу
// отдаёт строки, в Telegram посылает числа.
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';

const API_ORIGIN = 'https://api.telegram.org';

/**
 * Сырое обновление из getUpdates — как есть от Telegram, без нормализации.
 *
 * @typedef {{ update_id: number, message?: object }} RawUpdate
 */

/**
 * @typedef {object} BotApi
 * @property {(offset: number, timeoutSec: number) => Promise<RawUpdate[]>} getUpdates
 * @property {() => Promise<{ id: number, username: string, canReadAllGroupMessages: boolean }>} getMe
 * @property {(chatId: number, text: string, opts?: { replyToMessageId?: string }) => Promise<{ messageId: string }>} sendMessage
 * @property {(chatId: number, messageId: string, emoji: string|null) => Promise<void>} setMessageReaction
 * @property {(fileId: string) => Promise<{ filePath: string, fileSize: number|null }>} getFile
 * @property {(filePath: string, destPath: string) => Promise<void>} downloadFile
 */

/**
 * @param {object} options
 * @param {string} options.token Токен бота из BotFather.
 * @param {typeof fetch} [options.fetchImpl] Подмена fetch для тестов.
 * @returns {BotApi}
 * @throws {Error} если токен пустой — лучше упасть при сборке клиента, чем
 *   отправить первый запрос на .../bot/getUpdates и разбирать 404.
 */
export function createBotApi({ token, fetchImpl = fetch }) {
  if (typeof token !== 'string' || token === '') {
    throw new Error('createBotApi: нужен непустой token');
  }

  /**
   * Один вызов метода Bot API.
   *
   * @param {string} method
   * @param {object} payload
   * @returns {Promise<any>} Поле result из ответа.
   * @throws {Error} с description от Telegram на ok: false.
   */
  async function call(method, payload, opts = {}) {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    };
    // Таймаут нужен не для скорости, а против полуоткрытого соединения: после
    // сна ноутбука TCP-сессия к Telegram может остаться «живой» для нас и
    // мёртвой для них, и тогда ожидание ответа длится вечно, а цикл приёма
    // стоит молча.
    if (opts.timeoutMs) init.signal = AbortSignal.timeout(opts.timeoutMs);

    const response = await fetchImpl(`${API_ORIGIN}/bot${token}/${method}`, init);

    let data;
    try {
      data = await response.json();
    } catch {
      // Сюда попадают не отказы Telegram, а поломки по дороге: html от прокси,
      // обрыв соединения. Статус в тексте — единственное, что тут есть полезного.
      throw new Error(`${method}: Telegram ответил не JSON (HTTP ${response.status})`);
    }

    if (!data?.ok) {
      // Код ответа важен не меньше описания: по нему очередь исходящих
      // отличает «повторить потом» (429, 5xx, сеть) от «это сообщение не
      // примут никогда» (400 MESSAGE_TOO_LONG, 403) — см. outbox.mjs.
      const err = new Error(data?.description ?? `${method}: Telegram отказал без описания (HTTP ${response.status})`);
      err.statusCode = response.status;
      err.telegramErrorCode = data?.error_code ?? null;
      err.retryAfterSec = data?.parameters?.retry_after ?? null;
      throw err;
    }
    return data.result;
  }

  return {
    /**
     * Long polling. allowed_updates сужает поток до сообщений: реакции и
     * правки демону не нужны, а лишние типы только съедали бы offset.
     *
     * @param {number} offset
     * @param {number} timeoutSec
     * @returns {Promise<RawUpdate[]>}
     */
    async getUpdates(offset, timeoutSec) {
      return call(
        'getUpdates',
        { offset, timeout: timeoutSec, allowed_updates: ['message'] },
        // Запас в 10 секунд над самим long polling'ом: Telegram обязан
        // ответить к концу timeout, и всё, что дольше, — уже не ожидание, а
        // зависшее соединение.
        { timeoutMs: (timeoutSec + 10) * 1000 },
      );
    },

    /**
     * Кто мы. Нужен на старте: проверить токен до первой задачи и заодно
     * увидеть can_read_all_group_messages — это и есть выключенный Privacy
     * Mode, без которого бот не видит обычных сообщений и выглядит мёртвым.
     *
     * @returns {Promise<{ id: number, username: string, canReadAllGroupMessages: boolean }>}
     */
    async getMe() {
      const result = await call('getMe', {}, { timeoutMs: 30000 });
      return {
        id: result.id,
        username: result.username,
        canReadAllGroupMessages: Boolean(result.can_read_all_group_messages),
      };
    },

    /**
     * @param {number} chatId
     * @param {string} text
     * @param {{ replyToMessageId?: string }} [opts]
     * @returns {Promise<{ messageId: string }>} Id отправленного сообщения.
     */
    async sendMessage(chatId, text, opts = {}) {
      const payload = { chat_id: chatId, text };
      if (opts.replyToMessageId != null) {
        // reply_parameters — текущее поле Bot API (с 7.0); им заменили
        // reply_to_message_id, который сервер пока принимает, но из документации
        // убрали.
        //
        // allow_sending_without_reply всегда: без него удалённое (или просто
        // недоступное) сообщение-адресат превращает отправку в постоянный
        // отказ, а это навсегда заклинивало очередь исходящих. Сообщение
        // важнее, чем ниточка реплая к нему.
        payload.reply_parameters = {
          message_id: Number(opts.replyToMessageId),
          allow_sending_without_reply: true,
        };
      }
      const result = await call('sendMessage', payload);
      return { messageId: String(result.message_id) };
    },

    /**
     * Ставит или снимает реакцию. Реакция у бота всегда одна: массив reaction
     * заменяет предыдущую целиком, а пустой — снимает.
     *
     * @param {number} chatId
     * @param {string} messageId
     * @param {string|null} emoji null (или undefined) — снять реакцию.
     * @returns {Promise<void>}
     */
    async setMessageReaction(chatId, messageId, emoji) {
      await call('setMessageReaction', {
        chat_id: chatId,
        message_id: Number(messageId),
        reaction: emoji == null ? [] : [{ type: 'emoji', emoji }],
      });
    },

    /**
     * Путь и размер файла по его file_id. Ссылка живёт около часа, поэтому
     * скачивать надо сразу после вызова.
     *
     * @param {string} fileId
     * @returns {Promise<{ filePath: string, fileSize: number|null }>} fileSize —
     *   null, если Telegram размера не прислал (поле file_size необязательное):
     *   проверке лимита важно отличать неизвестный размер от нулевого.
     */
    async getFile(fileId) {
      const result = await call('getFile', { file_id: fileId });
      return { filePath: result.file_path, fileSize: result.file_size ?? null };
    },

    /**
     * Качает файл в destPath. Тело пишется потоком: writeFile с Readable
     * перекладывает кусками, поэтому вложение на 20 МБ не лежит в памяти
     * демона целиком. Каталог под destPath создаётся.
     *
     * Пишем в <destPath>.part и только потом переименовываем. Приём (Task 6)
     * пропускает скачивание, если файл на месте уже есть, — и обрыв на
     * середине иначе оставил бы обрубок, который дедупликация навсегда
     * приняла бы за готовое вложение. Суффикс фиксированный, без уникальной
     * части: качает только приём и по одному файлу за раз, а .part, оставшийся
     * после kill -9, следующая попытка перезапишет, а не размножит.
     *
     * @param {string} filePath file_path из getFile.
     * @param {string} destPath Куда положить.
     * @returns {Promise<void>}
     * @throws {Error} на ошибке HTTP или обрыве — destPath при этом не создаётся.
     */
    async downloadFile(filePath, destPath) {
      // Другой базовый путь: /file/bot<token>/<file_path>, а не вызов метода.
      const response = await fetchImpl(`${API_ORIGIN}/file/bot${token}/${filePath}`);

      if (!response.ok) {
        // Тут нет {ok:false,description}: на этом пути Telegram отдаёт обычную
        // ошибку HTTP, чаще всего 404 на просроченной ссылке из getFile.
        throw new Error(`downloadFile: не удалось скачать ${filePath} (HTTP ${response.status})`);
      }
      if (!response.body) {
        throw new Error(`downloadFile: пустой ответ на ${filePath}`);
      }

      await mkdir(dirname(destPath), { recursive: true });
      const partPath = `${destPath}.part`;
      try {
        await writeFile(partPath, Readable.fromWeb(response.body));
        await rename(partPath, destPath);
      } catch (err) {
        await unlink(partPath).catch(() => {});
        throw err;
      }
    },
  };
}
