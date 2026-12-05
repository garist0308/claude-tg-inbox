// Замок на единственный экземпляр демона.
//
// Два демона на одном ~/.claude-tg/ — это одна задача, выполненная дважды
// (анти-цель из дизайн-документа): оба видят её в состоянии claimed, оба
// поднимают claude -p в одном рабочем дереве. Поэтому вместо «как-нибудь
// договорятся» — pid-файл, созданный с O_EXCL: либо он наш, либо мы не
// работаем вообще.
//
// Всё синхронное специально: замок берётся на старте, а снимается из
// обработчика process.on('exit'), где асинхронному коду доработать уже не дадут.
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { HOME } from './paths.mjs';

export const LOCK_PATH = join(HOME, 'daemon.pid');

/**
 * Жив ли процесс с таким pid. kill(pid, 0) ничего не посылает, только
 * проверяет; EPERM означает «живой, но чужой», и это тоже «занято».
 *
 * @param {number} pid
 * @returns {boolean}
 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * @param {string} lockPath
 * @returns {number|null}
 */
function readPid(lockPath) {
  try {
    const pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Берёт замок. Протухший файл (демона убили kill -9, pid уже не существует)
 * снимается сам: иначе launchd с KeepAlive упирался бы в него навсегда, а
 * человек ночью об этом не узнал бы.
 *
 * @param {string} [lockPath]
 * @returns {{ path: string, release: () => void }}
 * @throws {Error} если демон действительно уже запущен.
 */
export function acquireLock(lockPath = LOCK_PATH) {
  mkdirSync(dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx'); // O_CREAT | O_EXCL — проверка и создание неделимы
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        path: lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            unlinkSync(lockPath);
          } catch {
            // Файл уже убрали — нам всё равно, замок свободен.
          }
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      const owner = readPid(lockPath);
      if (owner !== null && isAlive(owner)) {
        throw new Error(
          `демон уже запущен (pid ${owner}, замок ${lockPath}). ` +
            'Если это служба launchd — сначала launchctl unload ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist.',
        );
      }
      console.error(`lock: снимаю протухший замок ${lockPath} (pid ${owner ?? 'неизвестен'} не отвечает)`);
      try {
        unlinkSync(lockPath);
      } catch {
        // Кто-то успел раньше — на следующем проходе просто возьмём замок.
      }
    }
  }

  throw new Error(`не смог взять замок ${lockPath}: он появляется снова после снятия`);
}
