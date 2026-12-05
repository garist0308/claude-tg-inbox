// Чтение и проверка config.json.
//
// Проверка нужна, чтобы демон падал сразу и внятно, а не через полчаса в
// середине задачи. Любая ошибка называет поле, с которым беда, — на это
// опираются тесты и человек, который полез править файл руками.
import { readFileSync } from 'node:fs';

import { CONFIG_PATH } from './paths.mjs';

/**
 * @typedef {object} Config
 * @property {string} botToken        Токен бота из BotFather.
 * @property {string} botUsername     Имя бота без @, для распознавания упоминаний.
 * @property {number} chatId          Id группы, из которой берутся задачи.
 * @property {number} ownerId         Id владельца; сообщения всех остальных игнорируются.
 * @property {string} groupTitle      Название группы — только для логов и сообщений.
 * @property {string} repoPath        Репозиторий, в котором работает claude -p.
 * @property {number} pollingTimeoutSec Таймаут long polling для getUpdates.
 * @property {number} taskTimeoutSec  Сколько ждать одну сессию claude -p.
 * @property {number} maxTurns        Предел шагов внутри одной сессии.
 * @property {number} dailyTaskLimit  Сколько задач в сутки демон соглашается взять.
 * @property {string} model           Модель для claude -p, например 'opus'.
 * @property {number} maxFileMb       Потолок размера вложения, которое скачиваем.
 * @property {number} [askTimeoutSec] Сколько ждать ответа на вопрос, прежде чем
 *   закрыть задачу неудачей. Необязательное, по умолчанию сутки
 *   (DEFAULT_ASK_TIMEOUT_SEC в daemon.mjs). Отдельное от taskTimeoutSec
 *   сознательно: тот отмеряет работу процесса, а этот — терпение человека, и
 *   полчаса для ответа из телефона — не тот масштаб.
 * @property {number} [maxTaskAttempts] Сколько раз поднимать одну задачу,
 *   прежде чем признать её неудачной. Необязательное, по умолчанию 3.
 */

/**
 * Обязательные поля и их типы. Форма — ровно как у настоящего config.json.
 * Необязательные (askTimeoutSec, maxTaskAttempts) сюда не входят специально:
 * у них есть значения по умолчанию, и существующий config.json менять не надо.
 */
const SCHEMA = {
  botToken: 'string',
  botUsername: 'string',
  chatId: 'number',
  ownerId: 'number',
  groupTitle: 'string',
  repoPath: 'string',
  pollingTimeoutSec: 'number',
  taskTimeoutSec: 'number',
  maxTurns: 'number',
  dailyTaskLimit: 'number',
  model: 'string',
  maxFileMb: 'number',
};

/**
 * Читает и проверяет config.json.
 *
 * Возвращает объект как есть, добавленные руками лишние поля сохраняются —
 * проверяются только обязательные.
 *
 * @returns {Config}
 * @throws {Error} если файла нет, он не JSON, поле отсутствует или не того типа.
 */
export function loadConfig() {
  let raw;
  try {
    raw = readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`config.json не найден: ${CONFIG_PATH}. Создай его по образцу из README.`);
    }
    throw new Error(`config.json не читается (${CONFIG_PATH}): ${err.message}`);
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    throw new Error(`config.json: невалидный JSON (${CONFIG_PATH}): ${err.message}`);
  }

  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`config.json: ожидался объект с настройками (${CONFIG_PATH})`);
  }

  for (const [field, expected] of Object.entries(SCHEMA)) {
    const value = config[field];

    if (value === undefined || value === null) {
      throw new Error(`config.json: поле "${field}" обязательно (ожидался ${expected})`);
    }

    const actual = typeof value;
    if (actual !== expected) {
      throw new Error(`config.json: поле "${field}" должно быть ${expected}, а не ${actual}`);
    }

    // NaN и Infinity формально number, но настройкой быть не могут.
    if (expected === 'number' && !Number.isFinite(value)) {
      throw new Error(`config.json: поле "${field}" должно быть обычным числом, а не ${value}`);
    }
  }

  return config;
}
