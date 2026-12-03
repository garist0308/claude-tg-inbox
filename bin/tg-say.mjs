#!/usr/bin/env node
// Единственный канал, которым сессия claude -p говорит в рабочую группу.
// mcp__telegram__telegram_send_message запрещён хуком — с личного аккаунта
// в этой схеме только читают (расшифровку голосовых), не пишут.
//
// Использование: node bin/tg-say.mjs "текст" [--reply-to <messageId>]
import { appendFile, mkdir } from 'node:fs/promises';

import { loadConfig } from '../src/config.mjs';
import { createBotApi } from '../src/botapi.mjs';
import { LOG_DIR } from '../src/paths.mjs';

function parseArgs(argv) {
  const args = [...argv];
  let replyToMessageId;
  const idx = args.indexOf('--reply-to');
  if (idx !== -1) {
    replyToMessageId = args[idx + 1];
    args.splice(idx, 2);
  }
  const text = args.join(' ');
  return { text, replyToMessageId };
}

async function main() {
  const { text, replyToMessageId } = parseArgs(process.argv.slice(2));
  if (!text) {
    console.error('tg-say: нужен текст сообщения');
    process.exitCode = 1;
    return;
  }

  const cfg = loadConfig();
  const botApi = createBotApi({ token: cfg.botToken });
  const { messageId } = await botApi.sendMessage(cfg.chatId, text, { replyToMessageId });

  await mkdir(LOG_DIR, { recursive: true });
  const entry = { at: new Date().toISOString(), chatId: cfg.chatId, messageId, textPreview: text.slice(0, 80) };
  await appendFile(`${LOG_DIR}/sent.jsonl`, `${JSON.stringify(entry)}\n`, 'utf8');

  process.stdout.write(JSON.stringify({ messageId }));
}

main().catch((err) => {
  console.error(`tg-say: ${err.message}`);
  process.exitCode = 1;
});
