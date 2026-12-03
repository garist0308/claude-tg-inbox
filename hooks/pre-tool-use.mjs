#!/usr/bin/env node
// PreToolUse-хук. Сессии claude -p запускаются с --permission-mode
// bypassPermissions (в -p режиме обычных вопросов не бывает — разрешения
// либо есть, либо молчаливый отказ), поэтому единственный барьер перед
// push/rm/отправкой с личного аккаунта — этот хук. Как и в telegram-mcp,
// запреты живут в коде, а не в промпте: промпт агент может переосмыслить.
//
// На нераспознанном вводе — deny, а не allow: хук, который должен
// останавливать опасное, не имеет права открываться настежь на сбое разбора.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const DENY_PATTERNS = [
  { re: /^rm\b/, label: 'rm' },
  { re: /^git\s+(-C\s+\S+\s+)?push\b/, label: 'git push' },
  { re: /^git\s+(-C\s+\S+\s+)?reset\s+--hard\b/, label: 'git reset --hard' },
  { re: /^find\b.*-delete\b/, label: 'find -delete' },
  { re: /^(npm|pnpm|yarn|pip3?|brew)\s+(i|install|add)\b/, label: 'установка пакетов' },
];

const SHELL_C_RE = /^(bash|sh|zsh)\s+-c\s+/;

/**
 * Разбивает shell-команду на подкоманды по &&, ||, ;, | и переводам строки,
 * не трогая то, что внутри кавычек (в одинарных и двойных).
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

/** Снимает одну пару кавычек с начала/конца строки, если они есть. */
function unquote(s) {
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Проверяет одну подкоманду на опасные паттерны, рекурсивно разворачивая
 * bash -c/sh -c/zsh -c с кавычками внутрь себя же.
 *
 * @param {string} cmd
 * @returns {{ label: string }|null} Нашедшееся правило или null.
 */
function checkSubCommand(cmd) {
  const shellC = cmd.match(SHELL_C_RE);
  if (shellC) {
    const inner = unquote(cmd.slice(shellC[0].length).trim());
    for (const sub of splitCommand(inner)) {
      const hit = checkSubCommand(sub);
      if (hit) return hit;
    }
    return null;
  }
  for (const { re, label } of DENY_PATTERNS) {
    if (re.test(cmd)) return { label };
  }
  return null;
}

/**
 * @param {{ tool_name: string, tool_input: object }} input
 * @param {{ repoPath: string }} ctx
 * @returns {{ decision: 'deny'|'allow', reason?: string }}
 */
export function decide(input, ctx) {
  const toolName = input?.tool_name;
  const toolInput = input?.tool_input ?? {};
  const askInstruction = ' Спроси в группе через bin/tg-say.mjs и закончи ход строкой "TASK_STATE: asking <messageId>".';

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : null;
    if (command === null) return { decision: 'deny', reason: 'PreToolUse: команда Bash без поля command — отказ.' };
    for (const sub of splitCommand(command)) {
      const hit = checkSubCommand(sub);
      if (hit) {
        return { decision: 'deny', reason: `PreToolUse: запрещено правилом «${hit.label}».${askInstruction}` };
      }
    }
    return { decision: 'allow' };
  }

  if (toolName === 'mcp__telegram__telegram_send_message' || toolName === 'mcp__telegram__telegram_send_file') {
    return {
      decision: 'deny',
      reason: `PreToolUse: личный аккаунт в этой схеме только читает (например, расшифровку голосовых). Говорит бот — через bin/tg-say.mjs.${askInstruction}`,
    };
  }

  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') {
    const filePath = toolInput.file_path;
    if (typeof filePath !== 'string') {
      return { decision: 'deny', reason: 'PreToolUse: нет file_path — отказ.' };
    }
    const resolved = resolve(filePath);
    const repoPath = resolve(ctx.repoPath);
    if (resolved !== repoPath && !resolved.startsWith(repoPath + '/')) {
      return { decision: 'deny', reason: `PreToolUse: правка вне ${ctx.repoPath} запрещена.${askInstruction}` };
    }
    return { decision: 'allow' };
  }

  return { decision: 'allow' };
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
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'PreToolUse: не удалось разобрать вход хука — отказ.',
        },
      }),
    );
    return;
  }

  const { loadConfig } = await import('../src/config.mjs');
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `PreToolUse: не смог прочитать конфиг (${err.message}) — отказ.`,
        },
      }),
    );
    return;
  }

  const result = decide(input, { repoPath: cfg.repoPath });
  if (result.decision === 'deny') {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: result.reason,
        },
      }),
    );
  } else {
    process.stdout.write('{}');
  }
}

// Запускать main() только когда файл выполняется как CLI, а не когда decide()
// импортируется тестами.
if (import.meta.url === `file://${realpathSync(process.argv[1] ?? '')}`) {
  main();
}
