// Единственное место, где записано, где живёт состояние демона.
// Остальные модули берут пути отсюда и никогда не пишут ~/.claude-tg руками.
//
// CLAUDE_TG_HOME подменяет корень целиком — так тесты работают в выбрасываемом
// каталоге и не задевают настоящий токен и настоящие задачи.
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Корень состояния: ~/.claude-tg, если CLAUDE_TG_HOME не задан. */
export const HOME = process.env.CLAUDE_TG_HOME ?? join(homedir(), '.claude-tg');

/** config.json — токен бота и настройки. Создаётся руками при установке. */
export const CONFIG_PATH = join(HOME, 'config.json');

/** offset.json — последний обработанный update_id из getUpdates. */
export const OFFSET_PATH = join(HOME, 'offset.json');

/** tasks/ — по одному <id>.json на задачу. */
export const TASKS_DIR = join(HOME, 'tasks');

/** inbox/ — скачанные вложения, по подкаталогу на сообщение. */
export const INBOX_DIR = join(HOME, 'inbox');

/** outbox/ — очередь исходящих сообщений демона с повторами. */
export const OUTBOX_DIR = join(HOME, 'outbox');

/** logs/ — daemon.log и sent.jsonl. */
export const LOG_DIR = join(HOME, 'logs');
