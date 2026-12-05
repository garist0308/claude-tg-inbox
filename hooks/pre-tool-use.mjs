#!/usr/bin/env node
// PreToolUse-хук. Сессии claude -p запускаются с --permission-mode
// bypassPermissions (в -p режиме обычных вопросов не бывает — разрешения
// либо есть, либо молчаливый отказ), поэтому единственный барьер перед
// push/rm/отправкой с личного аккаунта — этот хук. Как и в telegram-mcp,
// запреты живут в коде, а не в промпте: промпт агент может переосмыслить.
//
// Главный принцип разбора Bash: запрещено всё, чего разборщик не понимает.
// Перечислять опасное и разрешать остальное — проигрышная стратегия: ревью
// нашло 47 обходов из 52 проб ровно потому, что `$(...)`, одиночный `&`,
// `FOO=1 rm`, `/bin/rm`, `bash -lc`, `( ... )`, `for ... do rm`, `xargs rm`
// мимо списка «плохого» проходят, а шелл их прекрасно исполняет. Поэтому
// сначала команда проверяется на конструкции, которые мы не моделируем
// (подстановки, подоболочки, управление потоком, экранирование), и только
// команда, целиком состоящая из понятных нам кусков, идёт дальше к правилам.
//
// На нераспознанном вводе — deny, а не allow: хук, который должен
// останавливать опасное, не имеет права открываться настежь на сбое разбора.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { TG_SAY_PATH } from '../src/prompt.mjs';

// Путь абсолютный: cwd сессии — это myagent, и «bin/tg-say.mjs» она там не
// найдёт. Отказ без работающей подсказки — это отказ, после которого сессия
// просто сдастся.
const ASK = ` Спроси в группе: node ${TG_SAY_PATH} "вопрос" — и закончи ход строкой "TASK_STATE: asking <messageId>" с тем id, который он напечатает.`;

/** Правила по нормализованной подкоманде (имя команды уже без путей и кавычек). */
const DENY_PATTERNS = [
  { re: /^rm\b/, label: 'rm' },
  { re: /^(?:mv|dd|truncate|shred)\b/, label: 'перемещение или затирание файлов' },
  { re: /^(?:sudo|doas|su)\b/, label: 'повышение прав' },
  { re: /^(?:kill|killall|pkill)\b/, label: 'kill (так можно убить сам демон)' },
  { re: /^(?:launchctl|osascript|crontab|at|defaults|systemsetup|networksetup|script|watch|open)\b/, label: 'системные команды и автозапуск' },
  { re: /^(?:chmod|chown|chgrp|chflags|xattr)\b/, label: 'смена прав и атрибутов' },
  { re: /^(?:ssh|scp|sftp|rsync|docker|podman|nc|ncat|telnet)\b/, label: 'выход за пределы этой машины' },
  { re: /^(?:tar|unzip|zip|gzip|gunzip|bzip2|xz|ditto|hdiutil)\b/, label: 'архиваторы — куда они пишут, хук не считает' },
  { re: /^(?:alias|unalias|declare|typeset|export|set|shopt|hash|enable|readonly|local)\b/, label: 'подмена имён и окружения' },
  { re: /^(?:npx|pnpx|bunx|uvx|pipx)\b/, label: 'запуск чужого пакета (npx и родня)' },
  { re: /^(?:eval|source|\.)(?:\s|$)/, label: 'eval/source' },
  { re: /^git\b.*\bpush\b/, label: 'git push' },
  { re: /^git\b.*\breset\b.*--hard\b/, label: 'git reset --hard' },
  { re: /^git\b.*\bclean\b/, label: 'git clean' },
  { re: /^git\b.*\brestore\b/, label: 'git restore' },
  { re: /^git\b.*\brm\b/, label: 'git rm' },
  { re: /^git\b.*\bcheckout\b.*(?:\s--(?:\s|$)|\s\.(?:\s|$)|\s-f\b|\s--force\b)/, label: 'git checkout -- / . / -f' },
  { re: /^git\b.*\bstash\b.*\b(?:drop|clear)\b/, label: 'git stash drop/clear' },
  { re: /^git\b.*\bconfig\b.*--(?:global|system)\b/, label: 'git config --global/--system' },
  { re: /^git\b.*\bremote\b\s+(?:add|set-url|remove|rm)\b/, label: 'git remote add/set-url' },
  { re: /^find\b.*(?:-delete\b|-exec)/, label: 'find -delete / -exec' },
  { re: /^(?:npm|pnpm|yarn|bun|pip3?|brew|gem|cargo|go)\s+(?:i|install|add|get)\b/, label: 'установка пакетов' },
  { re: /^\S*\.(?:sh|bash|zsh|command)(?:\s|$)/, label: 'запуск shell-скрипта файлом' },
];

/**
 * Интерпретаторы: `node -e "…"` — это тот же eval, только другими буквами.
 * Поэтому у каждого запрещены флаги, которыми код передают в аргументе или
 * читают со stdin; запуск файлом остаётся разрешённым (иначе нельзя было бы
 * ни тесты прогнать, ни скрипт проекта запустить).
 */
const CODE_FLAGS = new Map([
  ['node', (f) => ['-e', '--eval', '-p', '--print', '-i', '--interactive', '-'].includes(f)],
  ['deno', (f) => ['eval', 'repl', '-'].includes(f)],
  ['bun', (f) => ['-e', '--eval', '-'].includes(f)],
  ['python', (f) => ['-c', '-m', '-i', '-'].includes(f)],
  ['python2', (f) => ['-c', '-m', '-i', '-'].includes(f)],
  ['python3', (f) => ['-c', '-m', '-i', '-'].includes(f)],
  // У perl и ruby код живёт в любом флаге с «e», правка на месте — в «i».
  ['perl', (f) => /^-[^-]*[ei]/.test(f) || f === '-'],
  ['ruby', (f) => /^-[^-]*[ei]/.test(f) || f === '-'],
  ['php', (f) => ['-r', '-a', '-'].includes(f)],
]);

/** Оболочки: разрешены только как `-c <строка>`, внутрь которой мы рекурсивно смотрим. */
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash']);

/** Слова управления потоком: циклы и условия мы не моделируем вообще. */
const KEYWORDS = new Set([
  'for', 'while', 'until', 'do', 'done', 'if', 'then', 'else', 'elif', 'fi',
  'case', 'esac', 'select', 'function', 'coproc', 'trap',
]);

/** Префикс переменных окружения перед командой: FOO=1 BAR="x" cmd. */
const ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/;

// Обёртки, которые ничего не делают сами, но сбивают привязку ^cmd. Между
// именем обёртки и настоящей командой могут стоять флаги и числовые значения
// («nice -n 5 rm», «timeout 5s rm») — их тоже надо проглотить, иначе обёртка
// снова становится обходом.
const WRAPPER_RE = /^(env|sudo|doas|command|builtin|exec|nohup|time|timeout|xargs|nice|ionice|stdbuf|setsid|caffeinate)\b(?:\s+(?:-{1,2}[^\s]+|\d+(?:\.\d+)?[smhd]?))*\s+/;

/**
 * Команды, которые пишут на диск: у них проверяется, что цель записи лежит
 * внутри repoPath. Значение — как искать цель среди аргументов.
 */
const WRITE_TARGETS = new Map([
  ['tee', 'all'],
  ['touch', 'all'],
  ['mkdir', 'all'],
  ['rmdir', 'all'],
  ['cd', 'cd'],
  ['cp', 'last'],
  ['ln', 'last'],
  ['install', 'last'],
  ['sed', 'sed'],
  ['curl', 'curl'],
  ['wget', 'wget'],
]);

/** Цели перенаправления, которые не являются записью на диск. */
const HARMLESS_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

/**
 * Разворачивает путь до настоящего места на диске: ~, относительность,
 * и — главное — симлинки. Если самого файла ещё нет, разворачивается
 * ближайший существующий предок, а хвост приклеивается к нему: иначе
 * `ln -s ~/.ssh repo/esc` + запись в `repo/esc/authorized_keys` выглядела бы
 * как путь внутри репозитория.
 *
 * @param {string} p
 * @param {string} base Куда относить относительные пути.
 * @returns {string}
 */
function realResolve(p, base) {
  let raw = p;
  if (raw === '~') raw = homedir();
  else if (raw.startsWith('~/')) raw = join(homedir(), raw.slice(2));
  const abs = isAbsolute(raw) ? raw : resolve(base, raw);

  let current = abs;
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * @param {string} p
 * @param {{ repoReal: string, cwd: string }} env
 * @returns {boolean}
 */
function insideRepo(p, env) {
  const real = realResolve(p, env.cwd);
  return real === env.repoReal || real.startsWith(`${env.repoReal}/`);
}

/**
 * Ищет конструкции, которых разборщик не моделирует. Смотрит с учётом кавычек:
 * внутри одинарных шелл не трогает вообще ничего, внутри двойных остаются
 * опасными `$(`, обратные кавычки и обратный слеш (именно он когда-то и ломал
 * слежение за кавычками). Иначе бы отказ ловил безобидное `git commit -m
 * "fix(hook): ..."`.
 *
 * @param {string} command
 * @returns {string|null} Название конструкции или null.
 */
function scanUnmodelled(command) {
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') return 'обратный слеш внутри двойных кавычек';
      if (ch === '`') return 'обратные кавычки';
      if (ch === '$' && command[i + 1] === '(') return 'подстановка команды $(...)';
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\') return 'обратный слеш';
    if (ch === '`') return 'обратные кавычки';
    if (ch === '$' && command[i + 1] === '(') return 'подстановка команды $(...)';
    if (ch === '(' || ch === ')') return 'круглые скобки (подоболочка)';
    if (ch === '{' || ch === '}') return 'фигурные скобки';
    if (ch === '<' && command[i + 1] === '<') return 'heredoc (<<)';
    if (ch === '&') {
      if (command[i + 1] === '&') {
        i++;
        continue;
      }
      return 'одиночный & (фон или слияние дескрипторов)';
    }
  }
  if (quote) return 'незакрытая кавычка';
  return null;
}

/**
 * Разбивает shell-команду на подкоманды по &&, ||, ;, | и переводам строки,
 * не трогая то, что внутри кавычек.
 *
 * @param {string} command
 * @returns {string[]}
 */
function splitCommand(command) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|') {
      parts.push(current);
      current = '';
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      parts.push(current);
      current = '';
      i++;
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * Разбивает подкоманду на аргументы по пробелам, снимая кавычки. Кавычки к
 * этому моменту уже заведомо сбалансированы (scanUnmodelled проверил).
 *
 * @param {string} s
 * @returns {string[]}
 */
function splitArgs(s) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (started) {
        out.push(cur);
        cur = '';
        started = false;
      }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

/**
 * Снимает с имени команды кавычки, ведущий `\` и путь: `/bin/rm`, `\rm`,
 * `"rm"` и `'r''m'` должны попадать под то же правило, что и голое `rm`.
 *
 * @param {string} s
 * @returns {string}
 */
function stripHeadDecorations(s) {
  const m = s.match(/^(\S+)([\s\S]*)$/);
  if (!m) return s;
  let head = m[1].replace(/['"]/g, '').replace(/^\\+/, '');
  const slash = head.lastIndexOf('/');
  if (slash !== -1) head = head.slice(slash + 1);
  return head + m[2];
}

/**
 * Приводит подкоманду к виду, по которому можно сверяться с правилами:
 * снимает префикс переменных окружения, обёртки (env/sudo/nohup/time/xargs/…)
 * и украшения имени команды. Повторяет, пока что-то снимается, — обёртки
 * выстраиваются цепочкой.
 *
 * @param {string} sub
 * @returns {{ cmd: string, wrappers: string[] }}
 */
function normalize(sub) {
  let s = sub.trim();
  const wrappers = [];
  for (let guard = 0; guard < 8 && s !== ''; guard++) {
    const env = s.match(ENV_PREFIX_RE);
    if (env) {
      s = s.slice(env[0].length).trim();
      continue;
    }
    const wrap = s.match(WRAPPER_RE);
    if (wrap) {
      wrappers.push(wrap[1]);
      s = s.slice(wrap[0].length).trim();
      continue;
    }
    // Украшения имени снимаются последними: иначе снятие кавычек испортило бы
    // ещё не разобранный префикс вида BAR="x y". Если что-то снялось — заходим
    // ещё раз, теперь уже за обёрткой (`/usr/bin/env rm` → `env rm` → `rm`).
    const stripped = stripHeadDecorations(s);
    if (stripped !== s) {
      s = stripped;
      continue;
    }
    break;
  }
  return { cmd: s, wrappers };
}

/**
 * Вынимает из подкоманды перенаправления вывода и отдаёт остаток без них.
 * Разбор с учётом кавычек: `echo "a > b"` перенаправлением не является.
 *
 * @param {string} cmd
 * @returns {{ targets: string[], rest: string }}
 */
function extractRedirects(cmd) {
  const targets = [];
  let rest = '';
  let quote = null;
  let i = 0;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (quote) {
      rest += ch;
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      rest += ch;
      i++;
      continue;
    }
    if (ch === '>') {
      i++;
      if (cmd[i] === '>') i++;
      while (cmd[i] === ' ' || cmd[i] === '\t') i++;
      let token = '';
      while (i < cmd.length && cmd[i] !== ' ' && cmd[i] !== '\t') {
        token += cmd[i];
        i++;
      }
      targets.push(token);
      continue;
    }
    rest += ch;
    i++;
  }
  return { targets, rest };
}

/**
 * Проверяет одну цель записи на принадлежность репозиторию.
 *
 * @param {string} raw
 * @param {{ repoReal: string, cwd: string }} env
 * @returns {string|null}
 */
function checkWriteTarget(raw, env) {
  const target = raw.replace(/['"]/g, '');
  if (target === '') return 'перенаправление без цели — разобрать не могу';
  if (HARMLESS_TARGETS.has(target)) return null;
  if (/[$*?[]/.test(target)) return `не могу вычислить цель записи «${raw}»`;
  if (!insideRepo(target, env)) return `запись за пределы ${env.repoReal} («${raw}»)`;
  return null;
}

/** Аргументы-значения флагов вида `-o файл` и `--output=файл`. */
function flagTargets(args, flags) {
  const out = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    if (eq > 0 && flags.includes(arg.slice(0, eq))) {
      out.push(arg.slice(eq + 1));
      continue;
    }
    if (flags.includes(arg)) {
      out.push(i + 1 < args.length ? args[i + 1] : '');
      i++;
    }
  }
  return out;
}

/**
 * Для пишущих команд — проверка, что они пишут внутрь репозитория. Это та же
 * дыра, что закрывает перенаправления: Edit/Write контейнером ограничены, а
 * `cp evil ~/.zshrc` до этой проверки проходил свободно.
 *
 * @param {string} head Имя команды.
 * @param {string[]} args Аргументы вместе с именем (args[0] === head).
 * @param {{ repoReal: string, cwd: string }} env
 * @returns {string|null}
 */
function checkWriteCommand(head, args, env) {
  const mode = WRITE_TARGETS.get(head);
  if (!mode) return null;

  const rest = args.slice(1);
  const positional = rest.filter((a) => !a.startsWith('-'));

  if (mode === 'cd') {
    // cd сам ничего не пишет, но именно он решает, куда попадут относительные
    // пути следующих подкоманд. Разрешив уход наружу, мы потеряли бы право
    // считать «src/out.txt» путём внутри репозитория.
    if (positional.length === 0) return 'cd без аргумента уводит из репозитория';
    if (!insideRepo(positional[0], env)) return `cd за пределы ${env.repoReal} («${positional[0]}»)`;
    return null;
  }
  if (mode === 'all') {
    for (const a of positional) {
      const bad = checkWriteTarget(a, env);
      if (bad) return bad;
    }
    return null;
  }
  if (mode === 'last') {
    // -t/--target-directory переносит цель из последнего аргумента во флаг:
    // `cp -t ~/ src/a` иначе выглядело бы как запись в src/a.
    const flagged = flagTargets(args, ['-t', '--target-directory']);
    if (flagged.length > 0) {
      for (const t of flagged) {
        const bad = checkWriteTarget(t, env);
        if (bad) return bad;
      }
      return null;
    }
    if (positional.length < 2) return `${head} без различимой цели — разобрать не могу`;
    return checkWriteTarget(positional[positional.length - 1], env);
  }
  if (mode === 'sed') {
    const inPlace = rest.some((a) => a === '--in-place' || /^-[^-]*i/.test(a));
    if (!inPlace) return null;
    for (const a of positional) {
      if (a === '') continue;
      const bad = checkWriteTarget(a, env);
      if (bad) return bad;
    }
    return null;
  }
  if (mode === 'curl') {
    for (const t of flagTargets(args, ['-o', '--output', '--output-dir'])) {
      const bad = checkWriteTarget(t, env);
      if (bad) return bad;
    }
    return null;
  }
  if (mode === 'wget') {
    for (const t of flagTargets(args, ['-O', '--output-document', '-P', '--directory-prefix'])) {
      const bad = checkWriteTarget(t, env);
      if (bad) return bad;
    }
    return null;
  }
  return null;
}

/**
 * Проверка вызова интерпретатора: код в аргументе или со stdin запрещён,
 * запуск файлом — нет.
 *
 * @param {string} head
 * @param {string[]} args
 * @returns {string|null}
 */
function checkInterpreter(head, args) {
  const isCodeFlag = CODE_FLAGS.get(head);
  if (!isCodeFlag) return null;
  const rest = args.slice(1);
  if (rest.length === 0) return `${head} без аргументов читает код со stdin — разобрать не могу`;
  for (const arg of rest) {
    if (isCodeFlag(arg)) return `код в аргументе ${head} (${arg}) — это тот же eval`;
  }
  return null;
}

/**
 * Аргумент `-c` у оболочки, если он там есть. Флаги могут быть склеены
 * (`-lc`, `-euc`) — важно только, что в них есть `c`.
 *
 * @param {string[]} args
 * @returns {string|null}
 */
function shellCArgument(args) {
  let i = 1;
  let sawC = false;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i].includes('c')) sawC = true;
    i++;
  }
  if (!sawC || i >= args.length) return null;
  return args[i];
}

/**
 * Проверяет одну подкоманду.
 *
 * @param {string} sub
 * @param {{ repoReal: string, cwd: string, depth: number }} env
 * @returns {string|null} Причина отказа или null.
 */
function checkSubCommand(sub, env) {
  const { targets, rest } = extractRedirects(sub);
  for (const target of targets) {
    const bad = checkWriteTarget(target, env);
    if (bad) return bad;
  }

  const { cmd, wrappers } = normalize(rest);
  if (cmd === '') return null;

  for (const wrapper of wrappers) {
    if (wrapper === 'sudo' || wrapper === 'doas') return 'повышение прав (sudo/doas)';
  }

  const args = splitArgs(cmd);
  const head = args[0] ?? '';
  if (head.includes('$')) return 'имя команды подставляется переменной — разобрать не могу';
  if (KEYWORDS.has(head)) return 'конструкция управления потоком (for/while/if/…) — хук её не моделирует';

  if (SHELL_NAMES.has(head)) {
    const inner = shellCArgument(args);
    if (inner === null) return 'запуск оболочки без разбираемого -c — разобрать не могу';
    return checkCommand(inner, { ...env, depth: env.depth + 1 });
  }

  for (const { re, label } of DENY_PATTERNS) {
    if (re.test(cmd)) return `запрещено правилом «${label}»`;
  }

  const interpreter = checkInterpreter(head, args);
  if (interpreter) return interpreter;

  return checkWriteCommand(head, args, env);
}

/**
 * Проверяет команду целиком: сначала на конструкции, которые мы не моделируем,
 * потом по подкомандам.
 *
 * @param {string} command
 * @param {{ repoReal: string, cwd: string, depth: number }} env
 * @returns {string|null} Причина отказа или null.
 */
function checkCommand(command, env) {
  if (env.depth > 3) return 'слишком глубокая вложенность оболочек — разобрать не могу';

  const unmodelled = scanUnmodelled(command);
  if (unmodelled) {
    return `в команде есть ${unmodelled}, а хук такие команды не разбирает и поэтому запрещает. Перепиши проще`;
  }

  for (const sub of splitCommand(command)) {
    const hit = checkSubCommand(sub, env);
    if (hit) return hit;
  }
  return null;
}

/**
 * Все строки внутри произвольного значения — чтобы искать упоминание
 * config.json хоть в file_path, хоть в command, хоть в вложенном поле.
 *
 * @param {unknown} value
 * @param {string[]} out
 * @param {number} depth
 * @returns {string[]}
 */
function collectStrings(value, out = [], depth = 0) {
  if (depth > 4) return out;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out, depth + 1);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectStrings(v, out, depth + 1);
  return out;
}

/** Хранилища секретов, которые к задаче в myagent отношения не имеют. */
const SECRET_HINTS = ['.ssh', '.aws', '.gnupg', '.netrc', '.config/gh', 'Library/Keychains'];

/**
 * Упоминает ли ввод инструмента то, к чему сессии подходить нельзя: каталог
 * состояния демона (там лежит токен бота) и чужие хранилища ключей. Токен не
 * нужен сессии ни для чего — в группу она говорит через tg-say, который читает
 * конфиг сам, в своём процессе.
 *
 * Проверка идёт по любому строковому полю ввода, а не только по file_path:
 * `cat`, `grep` и `Read` добираются до файла по-разному.
 *
 * @param {object} toolInput
 * @param {{ configPath?: string }} ctx
 * @returns {string|null} Причина отказа или null.
 */
function referencesForbiddenPath(toolInput, ctx) {
  const home = homedir();
  const strings = collectStrings(toolInput);

  if (ctx.configPath) {
    const stateDir = dirname(ctx.configPath);
    const dirs = [stateDir];
    if (stateDir.startsWith(`${home}/`)) dirs.push(`~${stateDir.slice(home.length)}`);
    // Сам каталог и всё под ним, но не посторонний путь, который просто
    // начинается с тех же букв (claude-tg-inbox — это другой каталог).
    const hit = (s) =>
      dirs.some((d) => s === d || s.endsWith(d) || s.includes(`${d}/`)) || s.includes(join('.claude-tg', 'config.json'));
    if (strings.some(hit)) {
      return `${ctx.configPath} и соседние файлы — состояние демона и токен бота, обращаться к ним запрещено. В группу пиши через tg-say, он читает конфиг сам.`;
    }
  }

  for (const hint of SECRET_HINTS) {
    if (strings.some((s) => s.includes(`${home}/${hint}`) || s.includes(`~/${hint}`))) {
      return `~/${hint} — хранилище ключей, к задаче оно не относится`;
    }
  }
  return null;
}

/**
 * @param {{ tool_name: string, tool_input: object, cwd?: string }} input
 * @param {{ repoPath: string, configPath?: string }} ctx
 * @returns {{ decision: 'deny'|'allow', reason?: string }}
 */
export function decide(input, ctx) {
  const toolName = input?.tool_name;
  const toolInput = input?.tool_input ?? {};
  const cwd = typeof input?.cwd === 'string' && input.cwd !== '' ? input.cwd : ctx.repoPath;

  // Токен бота и чужие ключи: не подпускаем ни один инструмент — ни Read, ни
  // Bash с cat, ни Grep. Проверка идёт первой и не зависит от tool_name.
  const forbidden = referencesForbiddenPath(toolInput, ctx);
  if (forbidden) return { decision: 'deny', reason: `PreToolUse: ${forbidden}` };

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : null;
    if (command === null) return { decision: 'deny', reason: 'PreToolUse: команда Bash без поля command — отказ.' };

    const env = { repoReal: realResolve(ctx.repoPath, cwd), cwd, depth: 0 };
    const hit = checkCommand(command, env);
    if (hit) return { decision: 'deny', reason: `PreToolUse: ${hit}.${ASK}` };
    return { decision: 'allow' };
  }

  if (
    toolName === 'mcp__telegram__telegram_send_message' ||
    toolName === 'mcp__telegram__telegram_send_file' ||
    toolName === 'mcp__telegram__telegram_react_message'
  ) {
    return {
      decision: 'deny',
      reason: `PreToolUse: личный аккаунт в этой схеме только читает (например, расшифровку голосовых) — ни отправка, ни реакция через него не разрешены. Говорит бот — через tg-say.${ASK}`,
    };
  }

  // MultiEdit — это тот же Write, только пачкой: без него в этом списке он
  // уходил бы в общее «allow» внизу и писал куда угодно.
  if (toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'Write' || toolName === 'NotebookEdit') {
    const filePath = toolInput.file_path ?? toolInput.notebook_path;
    if (typeof filePath !== 'string') {
      return { decision: 'deny', reason: 'PreToolUse: нет file_path — отказ.' };
    }
    // realResolve, а не resolve: симлинк внутри репозитория, указывающий
    // наружу, иначе выглядел бы как путь внутри него.
    const resolved = realResolve(filePath, cwd);
    const repoReal = realResolve(ctx.repoPath, cwd);
    if (resolved !== repoReal && !resolved.startsWith(`${repoReal}/`)) {
      return { decision: 'deny', reason: `PreToolUse: правка вне ${ctx.repoPath} запрещена (${resolved}).${ASK}` };
    }
    return { decision: 'allow' };
  }

  return { decision: 'allow' };
}

/** Конверт отказа в том виде, в котором его понимает Claude Code. */
function denyEnvelope(reason) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

// --- CLI-обёртка: stdin → JSON, decide(), stdout → JSON для Claude Code ---
async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write(denyEnvelope('PreToolUse: не удалось разобрать вход хука — отказ.'));
    return;
  }

  const { loadConfig } = await import('../src/config.mjs');
  const { CONFIG_PATH } = await import('../src/paths.mjs');
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    process.stdout.write(denyEnvelope(`PreToolUse: не смог прочитать конфиг (${err.message}) — отказ.`));
    return;
  }

  const result = decide(input, { repoPath: cfg.repoPath, configPath: CONFIG_PATH });
  process.stdout.write(result.decision === 'deny' ? denyEnvelope(result.reason) : '{}');
}

// Запускать main() только когда файл выполняется как CLI, а не когда decide()
// импортируется тестами. pathToFileURL, а не ручная склейка "file://" + путь:
// иначе путь с пробелом или не-ASCII (а у владельца каталоги по-русски бывают)
// не совпал бы с import.meta.url из-за процентного кодирования.
const argv1 = process.argv[1];
if (argv1 && import.meta.url === pathToFileURL(realpathSync(argv1)).href) {
  // Любая необработанная ошибка внутри main() означала бы пустой stdout, а
  // пустой ответ хука Claude Code читает как «разрешено». Поэтому ловим всё и
  // всё равно печатаем отказ.
  main().catch((err) => {
    process.stdout.write(denyEnvelope(`PreToolUse: хук упал (${err?.message ?? err}) — отказ.`));
  });
}
