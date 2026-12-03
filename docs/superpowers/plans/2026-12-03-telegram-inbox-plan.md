# Telegram Task Inbox — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A single Node daemon that takes tasks from a private Telegram group through a bot, runs them one at a time as `claude -p` sessions against `myagent`, and lets a session pause on a question and resume by session id at zero cost while it waits.

**Architecture:** One long-running process (`src/daemon.mjs`) with three cooperating loops — `intake` (long-polls `getUpdates`, turns new messages into task files), `runner` (spawns one `claude -p` at a time, parses its JSON result, advances task state), `outbox` (retries the daemon's own sends). State lives as JSON files under `~/.claude-tg/`. A `PreToolUse` hook denies push/reset/rm/private-account-sends and makes the session ask in the group instead.

**Tech Stack:** Node 24, ESM (`.mjs`), zero npm dependencies (global `fetch`, `node:test` + `node:assert/strict`, `node:child_process`, `node:fs/promises`). Bot API over HTTP long polling. `claude` CLI invoked as a subprocess.

**Spec:** [docs/superpowers/specs/2026-12-03-telegram-inbox-design.md](../specs/2026-12-03-telegram-inbox-design.md)

## Global Constraints

- Node `>=18`, written and run on Node 24.21.0; `"type": "module"`, test via `node --test`.
- Zero new system dependencies and zero npm packages — `npm install` must have nothing to fetch.
- `telegram-mcp` is not modified. It is reached only from inside a `claude -p` session, read-only, for voice transcription.
- Bot token and all state live under `~/.claude-tg/`, outside both repos. `config.json` already exists (created during setup) with this exact shape:
  ```json
  {
    "botToken": "<secret>",
    "botUsername": "misha_tg_claude_bot",
    "chatId": -5482050917,
    "ownerId": 1332284552,
    "groupTitle": "Claude Code",
    "repoPath": "/Users/misha/Desktop/Projects/myagent",
    "pollingTimeoutSec": 30,
    "taskTimeoutSec": 1800,
    "maxTurns": 60,
    "dailyTaskLimit": 40,
    "model": "opus",
    "maxFileMb": 20
  }
  ```
- **Confirmed by spike (2026-12-03):** message ids do **not** match between the Bot API and the personal MTProto account in this group (bot saw `message_id=3`, the account saw `397077` for the same message). Voice lookup must match by timestamp (`message.date`, ±5s) and `isVoice`, never by id. The group's `chatId` **is** the same numeric value on both sides (`-5482050917`), confirmed by `telegram_find_recipient`.
- `claude -p` runs with `--permission-mode bypassPermissions` and `--settings <daemon-settings.json>`; the `PreToolUse` hook is the only barrier, so it must fail closed (deny on anything unparseable) exactly like `telegram-mcp`'s own checks do.
- One `claude -p` process at a time. No parallel sessions in `myagent`.
- Russian in comments and the design/plan docs, English in commit messages, Conventional Commits, no AI/assistant mention in commits (project convention, see `commit-style`).
- Files, not a database. Every file a human can open and fix by hand.

## Review Focus

- **Someone other than the owner posts in the group (or the bot gets a DM).** A reasonable person expects the daemon to silently ignore it, never run it as a task. → Task 3.
- **`claude -p` crashes, times out, or prints something that is not the one JSON object `--output-format json` promises.** A reasonable person expects a ❌ and a clear reason in the chat, not a stuck daemon or a silently lost task. → Task 8.
- **A reply lands on an old bot message that is not the currently pending question** (task already resolved, or message predates the bot). A reasonable person expects it to fall through to the normal new/ambiguous logic, not misfile itself as the answer to the wrong question. → Task 3.
- **An attachment is larger than the Bot API's own 20 MB download ceiling.** A reasonable person expects a ❌ and a message asking to send it another way, not a hung download or a crash. → Task 6.
- **An album's photos arrive split across two `getUpdates` polls** (slow mobile upload). A reasonable person expects one task with both photos, not two tasks where the second has no caption and no context. → Task 3 and Task 6.

---

## File Structure

```
claude-tg-inbox/
├── package.json
├── README.md
├── bin/
│   └── tg-say.mjs              # CLI the Claude session calls to post into the group
├── src/
│   ├── paths.mjs                # ~/.claude-tg/* path constants
│   ├── config.mjs               # load + validate config.json
│   ├── store.mjs                # atomic JSON read/write, offset, task CRUD
│   ├── botapi.mjs               # Bot API client (getUpdates, sendMessage, getFile, setMessageReaction, download)
│   ├── taskmachine.mjs          # pure: normalize updates, classify, task shape helpers
│   ├── prompt.mjs                # pure: build the two prompts (new task / resumed classification)
│   ├── outcome.mjs               # pure: parse the TASK_STATE marker, decide next state
│   ├── outbox.mjs                # retry queue for daemon-originated sends
│   ├── intake.mjs                # long-poll loop
│   ├── runner.mjs                # claude -p spawn + result handling
│   └── daemon.mjs                # wires intake + runner + outbox, caffeinate, daily limit
├── hooks/
│   └── pre-tool-use.mjs          # PreToolUse deny rules
├── daemon-settings.json          # --settings payload for every claude -p call
├── launchd/
│   └── com.misha.claude-tg-inbox.plist
└── test/
    ├── store.test.mjs
    ├── botapi.test.mjs
    ├── taskmachine.test.mjs
    ├── prompt.test.mjs
    ├── outcome.test.mjs
    ├── outbox.test.mjs
    ├── intake.test.mjs
    ├── pre-tool-use.test.mjs
    └── runner.test.mjs
```

---

### Task 1: Paths, config, and the task store

**Files:**
- Create: `src/paths.mjs`
- Create: `src/config.mjs`
- Create: `src/store.mjs`
- Test: `test/store.test.mjs`
- Create: `.gitignore` additions (nothing new needed — `~/.claude-tg` is outside the repo)

**Interfaces:**
- Produces:
  - `HOME: string` — `~/.claude-tg`, from `src/paths.mjs`, plus `CONFIG_PATH`, `OFFSET_PATH`, `TASKS_DIR`, `INBOX_DIR`, `OUTBOX_DIR`, `LOG_DIR` (all derived from `HOME`).
  - `loadConfig(): Config` in `src/config.mjs` — reads `CONFIG_PATH`, throws with a clear message if a required field is missing or the wrong type. `Config` fields and types exactly as the Global Constraints JSON above (`chatId`/`ownerId`/`taskTimeoutSec`/`maxTurns`/`dailyTaskLimit`/`maxFileMb`/`pollingTimeoutSec`: `number`; rest: `string`).
  - `atomicWriteJson(path: string, data: object): Promise<void>` — write to `path + '.tmp'` then `rename` (atomic on the same filesystem).
  - `readJson(path: string, fallback: object): Promise<object>` — returns `fallback` if the file does not exist.
  - `readOffset(): Promise<number>`, `writeOffset(updateId: number): Promise<void>`.
  - `Task` shape (documented as a JSDoc typedef in `store.mjs`, used by every later task):
    ```
    {
      id: string,                 // the triggering message_id, as string
      state: 'claimed'|'running'|'asking'|'done'|'failed',
      chatId: number,
      messageIds: string[],       // all message_ids merged into this task (album parts)
      mediaGroupId: string|null,
      text: string,
      attachments: { path: string, kind: 'photo'|'document'|'voice' }[],
      voiceDate: number|null,     // unix seconds of the voice message, for MTProto lookup
      sessionId: string|null,
      askMessageId: string|null,  // bot's message_id for the pending question
      ambiguousResolutions: number,
      attempts: number,
      createdAt: string,          // ISO
      updatedAt: string,          // ISO
      // Set only while state === 'asking' and an unrelated-looking message
      // arrived with no reply; null otherwise. Carries exactly what Task 3's
      // createTaskFromMessage() needs, so promoting it to a real new task
      // (Task 8/9) never re-derives anything from the raw Telegram update.
      pendingAmbiguous: {
        message: NormalizedMessage,  // Task 3's shape, verbatim
        attachment: { path: string, kind: 'photo'|'document'|'voice' } | null
      } | null
    }
    ```
  - `readTask(id: string): Promise<Task|null>`, `writeTask(task: Task): Promise<void>` (sets `updatedAt`), `listTasks(): Promise<Task[]>`.

- [ ] **Step 1: Write the failing tests**

```js
// test/store.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// store.mjs must accept an override of HOME for testing (see Step 3).
test('writeTask then readTask round-trips and stamps updatedAt', async () => { /* ... */ });
test('listTasks returns every task file, empty array when none', async () => { /* ... */ });
test('readOffset returns 0 when offset.json does not exist', async () => { /* ... */ });
test('writeOffset then readOffset round-trips', async () => { /* ... */ });
test('atomicWriteJson leaves no .tmp file behind on success', async () => { /* ... */ });
test('loadConfig throws a clear error when chatId is missing', () => { /* ... */ });
test('loadConfig throws when a numeric field is a string', () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/store.test.mjs`
Expected: FAIL — modules don't exist yet.

- [ ] **Step 3: Implement `src/paths.mjs`, `src/config.mjs`, `src/store.mjs`**

`paths.mjs` reads the home directory from `process.env.CLAUDE_TG_HOME ?? join(homedir(), '.claude-tg')` so tests can point it at a temp dir without touching the real `~/.claude-tg`. Every other module imports its paths from here, never hardcodes `~/.claude-tg`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/store.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add package.json src/paths.mjs src/config.mjs src/store.mjs test/store.test.mjs
git commit -m "feat: add config loading and the on-disk task store"
```

---

### Task 2: Bot API client

**Files:**
- Create: `src/botapi.mjs`
- Test: `test/botapi.test.mjs`

**Interfaces:**
- Consumes: nothing from earlier tasks (standalone HTTP wrapper).
- Produces:
  - `createBotApi({ token, fetchImpl = fetch }): BotApi` where `BotApi` has:
    - `getUpdates(offset: number, timeoutSec: number): Promise<RawUpdate[]>` — calls `getUpdates` with `{offset, timeout: timeoutSec, allowed_updates: ['message']}`, returns `result` array.
    - `sendMessage(chatId: number, text: string, opts?: { replyToMessageId?: string }): Promise<{ messageId: string }>`.
    - `setMessageReaction(chatId: number, messageId: string, emoji: string | null): Promise<void>` — `emoji: null` clears the reaction (empty `reaction` array).
    - `getFile(fileId: string): Promise<{ filePath: string, fileSize: number }>`.
    - `downloadFile(filePath: string, destPath: string): Promise<void>` — fetches `https://api.telegram.org/file/bot<token>/<filePath>` and writes the body to `destPath` via `node:fs/promises` + streaming the response body.
  - Every method throws `Error` with the Telegram `description` field on `ok: false`.

- [ ] **Step 1: Write the failing tests**

```js
// test/botapi.test.mjs
test('getUpdates posts offset and timeout, returns result array', async () => { /* fake fetchImpl records the URL/body, returns {ok:true, result:[...]} */ });
test('sendMessage returns the new messageId as a string', async () => { /* ... */ });
test('setMessageReaction(null) sends an empty reaction array', async () => { /* ... */ });
test('getFile returns filePath and fileSize', async () => { /* ... */ });
test('a method throws with the Telegram description on ok:false', async () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/botapi.test.mjs`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `createBotApi` in `src/botapi.mjs`**

One line on the approach: every Bot API call is a `POST` to `https://api.telegram.org/bot<token>/<method>` with a JSON body via the injected `fetchImpl`; parse the JSON response and check `ok`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/botapi.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/botapi.mjs test/botapi.test.mjs
git commit -m "feat: add a minimal Telegram Bot API client"
```

---

### Task 3: Task matching state machine

**Files:**
- Create: `src/taskmachine.mjs`
- Test: `test/taskmachine.test.mjs`

**Interfaces:**
- Consumes: the `Task` shape from Task 1 (`store.mjs`).
- Produces:
  - `normalizeUpdate(rawUpdate): NormalizedMessage|null` — `null` for anything without `update.message` (joins, edits, etc. are out of scope). `NormalizedMessage`:
    ```
    {
      messageId: string, chatId: number, fromId: number|undefined,
      date: number,                 // unix seconds
      text: string,                 // text || caption || ''
      mediaGroupId: string|null,
      replyToMessageId: string|null,
      attachment: { kind: 'photo'|'document'|'voice', fileId: string, fileSize: number|null } | null
    }
    ```
  - `classify(msg: NormalizedMessage, ctx: { tasks: Task[], ownerId: number, chatId: number, maxAmbiguousResolutions: number }): Decision`, where `Decision` is one of:
    - `{ action: 'ignore', reason: string }`
    - `{ action: 'reply', taskId: string }`
    - `{ action: 'album', taskId: string }`
    - `{ action: 'ambiguous', taskId: string }`
    - `{ action: 'new', remindTaskId: string|null }`
  - Decision rules, in order:
    1. `msg.chatId !== ctx.chatId || msg.fromId !== ctx.ownerId` → `ignore`.
    2. `msg.replyToMessageId` matches some task's `askMessageId` → `reply` on that task's `id`.
    3. `msg.mediaGroupId` matches some task's `mediaGroupId` where that task's `state === 'claimed'` → `album` on that task's `id`.
    4. Tasks with `state === 'asking'`: if there is **exactly one**, and its `ambiguousResolutions < ctx.maxAmbiguousResolutions` → `ambiguous` on its `id`. If there is exactly one but it has reached the limit → `new` with `remindTaskId` set to its `id`. If there are zero or two-or-more → `new` with `remindTaskId: null` (two-or-more is intentionally not disambiguated — see spec risk table).
    5. Otherwise → `new` with `remindTaskId: null`.
  - `createTaskFromMessage(message: NormalizedMessage, attachment: { path: string, kind: 'photo'|'document'|'voice' } | null): Task` — builds a fresh `Task` object (`state: 'claimed'`, `id: message.messageId`, `messageIds: [message.messageId]`, `mediaGroupId: message.mediaGroupId`, `text: message.text`, `attachments: attachment ? [attachment] : []`, `voiceDate: attachment?.kind === 'voice' ? message.date : null`, every other field at its zero value, `pendingAmbiguous: null`). Pure — does not write to disk. This is the **only** place a `Task` is constructed from a message; Task 6 (a brand-new message) and Task 9 (promoting a resolved `pendingAmbiguous`) both call it instead of building the object inline, so the two call sites can never drift apart on what a freshly created task looks like.

- [ ] **Step 1: Write the failing tests**

```js
// test/taskmachine.test.mjs
test('normalizeUpdate returns null for a non-message update', () => { /* my_chat_member */ });
test('normalizeUpdate reads caption as text when there is no text field', () => { /* ... */ });
test('normalizeUpdate extracts the largest photo size as the attachment', () => { /* ... */ });
test('classify ignores a message from someone other than the owner', () => { /* ... */ });
test('classify ignores a message in a different chat', () => { /* ... */ });
test('classify matches a reply to the pending question as reply', () => { /* ... */ });
test('a reply to an old, already-resolved bot message is not matched as reply, falls to new', () => { /* ... */ });
test('classify merges a second album message into the existing claimed task', () => { /* ... */ });
test('classify does not merge into an album task that already moved past claimed', () => { /* ... */ });
test('an unrelated message with exactly one asking task is ambiguous', () => { /* ... */ });
test('an unrelated message with two asking tasks is new, not ambiguous', () => { /* ... */ });
test('an asking task at the ambiguous-resolutions limit produces new with remindTaskId set', () => { /* ... */ });
test('a plain message with no pending task is new with remindTaskId null', () => { /* ... */ });
test('createTaskFromMessage sets state claimed, pendingAmbiguous null, and wraps the attachment in a one-item array', () => { /* ... */ });
test('createTaskFromMessage with no attachment produces an empty attachments array and null voiceDate', () => { /* ... */ });
test('createTaskFromMessage sets voiceDate from the message date only when the attachment kind is voice', () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/taskmachine.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement `normalizeUpdate`, `classify`, and `createTaskFromMessage` in `src/taskmachine.mjs`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/taskmachine.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/taskmachine.mjs test/taskmachine.test.mjs
git commit -m "feat: classify incoming messages into task actions"
```

---

### Task 4: Prompt building and the TASK_STATE protocol

**Files:**
- Create: `src/prompt.mjs`
- Create: `src/outcome.mjs`
- Test: `test/prompt.test.mjs`
- Test: `test/outcome.test.mjs`

**Interfaces:**
- Consumes: `Task` shape (Task 1), `Config` (Task 1).
- Produces:
  - The protocol, used by both files and documented once here: every `claude -p` turn that ends the session (whether a brand-new task or a resumed one) must end its visible output with exactly one of these as the **last line**:
    - `TASK_STATE: done`
    - `TASK_STATE: asking <messageId>`
    - `TASK_STATE: failed <short reason>`
    - `TASK_STATE: new_task` — only valid as the *entire* output of a resumed classification turn (Task 8 uses this one specially).
  - `buildTaskPrompt(task: Task, cfg: Config): string` — includes: the task text, absolute attachment paths with their `kind`, the repo path, instructions to report progress and the final line via `bin/tg-say.mjs`, and the exact `TASK_STATE` protocol above. If any attachment has `kind === 'voice'`, adds the MTProto lookup instructions: peer `String(cfg.chatId)`, `expect_title: cfg.groupTitle`, and the voice message's ISO date with the instruction to match by `isVoice` and a date within 5 seconds — **never by message id**, because bot and MTProto ids do not correspond in this group (state this fact in the prompt so the session does not try id lookup first and waste a turn).
  - `buildClassifyPrompt(incomingText: string, cfg: Config): string` — tells the resumed session: this new message may be the answer to your pending question or a brand-new unrelated task; if it's the answer, continue the original work normally and end with a normal `TASK_STATE` line; if it's unrelated, output only `TASK_STATE: new_task` and nothing else.
  - `parseFinalMarker(resultText: string): { state: 'done'|'asking'|'failed'|'new_task'|'unknown', askMessageId?: string, reason?: string }` in `src/outcome.mjs` — scans lines from the end for the last one matching `/^TASK_STATE:\s*(\S+)(?:\s+(.*))?$/`; `'unknown'` when no line matches.
  - `decideState({ marker, isError }: { marker: ReturnType<typeof parseFinalMarker>, isError: boolean }): 'done'|'asking'|'failed'` — `asking`/`failed` pass through from the marker; `done`/`unknown` become `failed` if `isError`, else `done`. (`new_task` is handled by the caller, not by this function — see Task 8.)

- [ ] **Step 1: Write the failing tests**

```js
// test/prompt.test.mjs
test('buildTaskPrompt includes the task text and the repo path', () => { /* ... */ });
test('buildTaskPrompt lists every attachment with its absolute path and kind', () => { /* ... */ });
test('buildTaskPrompt adds MTProto voice-lookup instructions only when a voice attachment is present', () => { /* ... */ });
test('buildTaskPrompt never tells the session to look up the voice message by id', () => { /* asserts the string does NOT suggest id-based lookup, and DOES mention date-based matching */ });
test('buildClassifyPrompt explains both outcomes and the exact new_task marker', () => { /* ... */ });

// test/outcome.test.mjs
test('parseFinalMarker reads TASK_STATE: done as the last line', () => { /* ... */ });
test('parseFinalMarker reads an asking marker with its message id', () => { /* ... */ });
test('parseFinalMarker reads a failed marker with its reason text', () => { /* ... */ });
test('parseFinalMarker returns unknown when no line matches', () => { /* ... */ });
test('parseFinalMarker ignores a TASK_STATE-looking line that is not last', () => { /* uses the LAST match */ });
test('decideState passes asking and failed through unchanged', () => { /* ... */ });
test('decideState turns unknown or done into failed when isError is true', () => { /* ... */ });
test('decideState turns unknown into done when isError is false', () => { /* the safety-net default */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/prompt.test.mjs test/outcome.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement `buildTaskPrompt`/`buildClassifyPrompt` in `src/prompt.mjs`, `parseFinalMarker`/`decideState` in `src/outcome.mjs`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/prompt.test.mjs test/outcome.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/prompt.mjs src/outcome.mjs test/prompt.test.mjs test/outcome.test.mjs
git commit -m "feat: define the task prompt and the TASK_STATE outcome protocol"
```

---

### Task 5: Outbox retry queue

**Files:**
- Create: `src/outbox.mjs`
- Test: `test/outbox.test.mjs`

**Interfaces:**
- Consumes: `BotApi` shape (Task 2), `paths.OUTBOX_DIR` (Task 1).
- Produces:
  - `enqueue(entry: { chatId: number, text: string, replyToMessageId?: string }): Promise<void>` — writes a JSON file under `OUTBOX_DIR` named by a monotonically increasing id (timestamp + counter).
  - `flush(botApi: BotApi): Promise<{ sent: number, pending: number }>` — attempts every queued entry oldest-first via `botApi.sendMessage`; deletes the file on success; stops and leaves the rest queued on the first failure (preserves order, avoids hammering a rate limit).

- [ ] **Step 1: Write the failing tests**

```js
test('enqueue then flush sends the message and removes the file', async () => { /* fake botApi */ });
test('flush sends entries in the order they were enqueued', async () => { /* ... */ });
test('flush stops at the first failure and leaves later entries queued', async () => { /* fake botApi that fails on the 2nd call */ });
test('flush with an empty queue returns {sent:0, pending:0}', async () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/outbox.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement `enqueue`/`flush` in `src/outbox.mjs`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/outbox.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/outbox.mjs test/outbox.test.mjs
git commit -m "feat: add a retrying outbox for daemon-originated messages"
```

---

### Task 6: Intake loop

**Files:**
- Create: `src/intake.mjs`
- Test: `test/intake.test.mjs`

**Interfaces:**
- Consumes: `createBotApi` (Task 2), `classify`/`normalizeUpdate`/`createTaskFromMessage` (Task 3), `store.mjs` (Task 1), `enqueue` (Task 5).
- Produces:
  - `runIntakeOnce({ botApi, cfg }): Promise<{ processed: number }>` — one `getUpdates` round and its processing, exposed separately from the infinite loop so it is testable without a sleep/poll.
  - Processing order per raw update, from old to new:
    1. `normalizeUpdate`; skip (but still advance past) anything that normalizes to `null`.
    2. `classify` against the current `listTasks()`.
    3. Download any attachment to `INBOX_DIR/<messageId>/<basename>`, skipping the download if the destination file already exists (dedup); attachments over `cfg.maxFileMb` MB (from `getFile`'s `fileSize` when present, else checked after download) are not downloaded — instead `setMessageReaction('❌')` and `enqueue` a message asking to send it another way, and the update is still consumed as `ignore`.
    4. Apply the decision:
       - `ignore` → log and continue.
       - `reply` → load that task, append the message's text/attachments to it, set `state: 'running'`, write it.
       - `album` → load that task, append attachment + merge text (first non-empty caption wins), write it, **do not** change `state`.
       - `ambiguous` → load that task, leave `state: 'asking'` unchanged, set `pendingAmbiguous: { message, attachment }` (the `Task` field defined in Task 1) using this message's own normalized form and the attachment downloaded in step 3, write it. Task 8's runner is what actually invokes the resumed classification — intake only records that a candidate answer arrived.
       - `new` → `createTaskFromMessage(message, attachment)` (Task 3), write it, and if `remindTaskId` is set, `enqueue` a one-line reminder referencing the still-pending question.
    5. `setMessageReaction('👀')` on the triggering message **after** the task file is written.
    6. Only after all of the above for this update, advance and persist the offset to this update's `update_id + 1`.

- [ ] **Step 1: Write the failing tests**

```js
test('a brand-new text message creates a claimed task and reacts with 👀', async () => { /* fake botApi + temp HOME */ });
test('offset only advances after the task file exists on disk', async () => { /* kill mid-processing by throwing after write but before offset save is impossible to simulate directly; instead assert the write-then-offset ORDER via a recording fake store */ });
test('a photo attachment is downloaded into inbox/<id>/ and recorded on the task', async () => { /* ... */ });
test('a second download for the same file does not call botApi.downloadFile again', async () => { /* dedup */ });
test('an attachment over maxFileMb is rejected with a ❌ reaction and an outbox message, no task created', async () => { /* ... */ });
test('two album messages across two separate calls to runIntakeOnce merge into one task', async () => { /* call twice with different raw updates sharing media_group_id */ });
test('a reminder is enqueued when classify returns remindTaskId', async () => { /* ... */ });
test('an unrelated message while one task is asking sets pendingAmbiguous on that task and leaves its state asking', async () => { /* asserts pendingAmbiguous.message.text and .attachment match the incoming update, task.state is unchanged */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/intake.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement `runIntakeOnce` in `src/intake.mjs`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/intake.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/intake.mjs test/intake.test.mjs
git commit -m "feat: add the intake loop that turns updates into tasks"
```

---

### Task 7: PreToolUse safety hook

**Files:**
- Create: `hooks/pre-tool-use.mjs`
- Create: `daemon-settings.json`
- Test: `test/pre-tool-use.test.mjs`

**Interfaces:**
- Consumes: `cfg.repoPath` (Task 1), read from `CLAUDE_TG_CONFIG` env var or the default config path at hook run time (the hook is a separate process spawned by the `claude` CLI, so it reads config fresh, not via import from a running daemon).
- Produces:
  - `decide(input: { tool_name: string, tool_input: object }): { decision: 'deny'|'allow', reason?: string }` — pure, the testable core.
  - A thin CLI wrapper at the bottom of `hooks/pre-tool-use.mjs` (not separately tested, just wiring): read all of stdin, `JSON.parse` (on parse failure, **deny** — fail closed), call `decide`, print `{}` for `allow` or `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason": reason}}` for `deny`, exit 0.
  - `decide` rules:
    1. `tool_name === 'Bash'`: split `tool_input.command` on `&&`, `||`, `;`, `|`, newline into sub-commands; for any sub-command starting with `bash -c`, `sh -c`, or `zsh -c` followed by a quoted string, recurse into that quoted string as more sub-commands. Deny if any sub-command, trimmed:
       - starts with `rm ` or is `rm`,
       - matches `/^git\s+(-C\s+\S+\s+)?push\b/` or `/^git\s+(-C\s+\S+\s+)?reset\s+--hard\b/`,
       - contains `-delete` as a `find` flag (`/^find\b.*-delete\b/`),
       - matches `/^(npm|pnpm|yarn|pip3?|brew)\s+(i|install|add)\b/` (package installs).
       Each deny reason names which rule fired and says: *"Спроси в группе через tg-say и закончи ход с `TASK_STATE: asking <id>`."*
    2. `tool_name === 'mcp__telegram__telegram_send_message' || tool_name === 'mcp__telegram__telegram_send_file'`: always deny, reason explains the personal account is read-only in this flow, use `tg-say` instead.
    3. `tool_name` is `'Edit'`, `'Write'`, or `'NotebookEdit'`: deny if `tool_input.file_path`, resolved to an absolute path, does not start with `cfg.repoPath`.
    4. Anything else → `{ decision: 'allow' }`.

- [ ] **Step 1: Write the failing tests**

```js
test('denies a bare rm command', () => { /* ... */ });
test('denies rm hidden behind bash -c', () => { /* command: `bash -c "rm -rf foo"` */ });
test('denies git push, including with git -C <dir>', () => { /* ... */ });
test('denies git reset --hard', () => { /* ... */ });
test('denies find with -delete', () => { /* ... */ });
test('denies npm install', () => { /* ... */ });
test('allows an ordinary git commit', () => { /* ... */ });
test('denies telegram_send_message unconditionally', () => { /* ... */ });
test('denies telegram_send_file unconditionally', () => { /* ... */ });
test('denies an Edit outside repoPath', () => { /* ... */ });
test('allows an Edit inside repoPath', () => { /* ... */ });
test('allows a tool_name it does not recognize', () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/pre-tool-use.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement `decide` and the stdin/stdout wrapper in `hooks/pre-tool-use.mjs`; write `daemon-settings.json`**

`daemon-settings.json`:
```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "node /ABSOLUTE/PATH/hooks/pre-tool-use.mjs" }] },
      { "matcher": "Edit", "hooks": [{ "type": "command", "command": "node /ABSOLUTE/PATH/hooks/pre-tool-use.mjs" }] },
      { "matcher": "Write", "hooks": [{ "type": "command", "command": "node /ABSOLUTE/PATH/hooks/pre-tool-use.mjs" }] },
      { "matcher": "NotebookEdit", "hooks": [{ "type": "command", "command": "node /ABSOLUTE/PATH/hooks/pre-tool-use.mjs" }] },
      { "matcher": "mcp__telegram__telegram_send_message", "hooks": [{ "type": "command", "command": "node /ABSOLUTE/PATH/hooks/pre-tool-use.mjs" }] },
      { "matcher": "mcp__telegram__telegram_send_file", "hooks": [{ "type": "command", "command": "node /ABSOLUTE/PATH/hooks/pre-tool-use.mjs" }] }
    ]
  }
}
```
(Task 9 substitutes the real absolute path when generating this file, since the repo's checkout path is only known at install time.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/pre-tool-use.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add hooks/pre-tool-use.mjs daemon-settings.json test/pre-tool-use.test.mjs
git commit -m "feat: add the PreToolUse hook that stands in for normal permissions"
```

---

### Task 8: Runner

**Files:**
- Create: `src/runner.mjs`
- Test: `test/runner.test.mjs`

**Interfaces:**
- Consumes: `store.mjs` (Task 1), `buildTaskPrompt`/`buildClassifyPrompt` (Task 4), `parseFinalMarker`/`decideState` (Task 4), `enqueue` (Task 5), `BotApi.setMessageReaction` (Task 2).
- Produces:
  - `runOneTask({ task, cfg, botApi, spawnImpl = defaultSpawn }): Promise<{ task: Task, promoted: { message: NormalizedMessage, attachment: object|null } | null }>` — the whole lifecycle for one `claimed`/`running` task, or the ambiguous-resolution path for a task carrying `pendingAmbiguous` (set by Task 6). `promoted` is non-null **only** in the one case where an unrelated message must become its own new task (step 6) — it is what `task.pendingAmbiguous` held, handed back because step 6 clears that field from `task` itself:
    0. **If `task.state === 'claimed'`**, set `task.state = 'running'` and `await store.writeTask(task)` **before anything else in this function** — a run can take up to `cfg.taskTimeoutSec` (30 minutes by default), and Task 3's album-merge rule only matches `state === 'claimed'`; flipping state the instant work begins, not after it ends, is what stops intake from still merging a late album photo into a task that has already started running. A task already `'running'` (a continuation after a reply, or the `pendingAmbiguous` resume path) skips this step unchanged.
    1. Build the prompt: `buildClassifyPrompt(task.pendingAmbiguous.message.text, cfg)` if `task.pendingAmbiguous` is set and `task.sessionId` exists (resume case), else `buildTaskPrompt(task, cfg)` with `claude -p --resume task.sessionId` if `task.sessionId` exists (plain continuation after a reply), else a fresh `claude -p`.
    2. Spawn via `spawnImpl(args, { cwd: cfg.repoPath, timeout: cfg.taskTimeoutSec * 1000 })` with the fixed flags: `--output-format json --model cfg.model --permission-mode bypassPermissions --settings <repo>/daemon-settings.json --max-turns cfg.maxTurns --add-dir cfg.repoPath`.
    3. On spawn error/timeout/non-zero exit: `state = 'failed'`, reason from the error; react ❌; `enqueue` the failure text; return `{ task, promoted: null }`.
    4. `JSON.parse` stdout; on parse failure: same failed path as Step 3, reason `'bad_output'`.
    5. `marker = parseFinalMarker(parsed.result)`.
    6. If this was the classification path (`task.pendingAmbiguous` set) **and** `marker.state === 'new_task'`: save `const promoted = task.pendingAmbiguous`, increment `task.ambiguousResolutions`, set `task.pendingAmbiguous = null`, keep `state: 'asking'`, `enqueue` the "понял как новую задачу, а по прошлому вопросу всё ещё жду" note, write the task, and return `{ task, promoted }` — Task 9's daemon loop calls `createTaskFromMessage(promoted.message, promoted.attachment)` (Task 3) and writes the result as a brand-new task; `runOneTask` never constructs that new task itself.
    7. Otherwise: `newState = decideState({ marker, isError: parsed.is_error })`; if `newState === 'asking'`, store `marker.askMessageId` on the task; set `task.pendingAmbiguous = null` if it was set; store `parsed.session_id` on the task.
    8. **Fallback report:** check `LOG_DIR`-adjacent `sent.jsonl` (written by `bin/tg-say.mjs`, Task 9) for any entry with `chatId === cfg.chatId` and a timestamp `>= sessionStartTime`; if none exists, `enqueue({ chatId: cfg.chatId, text: parsed.result })` so the owner still gets a report.
    9. React on the task's `messageIds` per `newState` (✅/❌/❓), write the task, return `{ task, promoted: null }`.

- [ ] **Step 1: Write the failing tests**

```js
test('a successful run with a done marker sets state done and reacts ✅', async () => { /* fake spawnImpl returns {result:'...\nTASK_STATE: done', session_id:'s1', is_error:false} */ });
test('an asking marker sets state asking and stores askMessageId', async () => { /* ... */ });
test('a failed marker sets state failed and reacts ❌', async () => { /* ... */ });
test('no marker and is_error:false falls back to done (the safety net)', async () => { /* ... */ });
test('a spawn timeout sets state failed with reason timeout', async () => { /* fake spawnImpl that rejects/times out */ });
test('non-JSON stdout sets state failed with reason bad_output', async () => { /* ... */ });
test('when the session sent nothing to the group, runner enqueues the result as a fallback report', async () => { /* fake sent.jsonl reader returns [] */ });
test('when the session already sent a message, runner does not enqueue a duplicate', async () => { /* fake sent.jsonl reader returns a matching entry */ });
test('a pendingAmbiguous task with a new_task marker stays asking, increments ambiguousResolutions, clears pendingAmbiguous, and returns the cleared value as promoted', async () => { /* assert result.promoted deep-equals the task's original pendingAmbiguous */ });
test('a pendingAmbiguous task with a normal done marker clears pendingAmbiguous, resolves like a continuation, and returns promoted: null', async () => { /* ... */ });
test('a normal (non-ambiguous) task run always returns promoted: null', async () => { /* ... */ });
test('a claimed task is written as running before spawnImpl is ever called', async () => { /* a recording fake store asserts writeTask({state:'running'}) happened before the fake spawnImpl was invoked */ });
test('a task that is already running when passed in is not re-written before the spawn (state-flip step is skipped)', async () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/runner.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement `runOneTask` in `src/runner.mjs`**

One line on the approach: `defaultSpawn` wraps `node:child_process.spawn('claude', args, { cwd, timeout })`, buffers stdout, and resolves `{ result, session_id, is_error }` parsed from the final JSON line; injected `spawnImpl` in tests returns a canned object directly, no process involved.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/runner.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/runner.mjs test/runner.test.mjs
git commit -m "feat: run one task per claude -p session and resolve its outcome"
```

---

### Task 9: tg-say, the daemon, and the launchd job

**Files:**
- Create: `bin/tg-say.mjs`
- Create: `src/daemon.mjs`
- Create: `launchd/com.misha.claude-tg-inbox.plist`
- Create: `README.md`
- Modify: `daemon-settings.json` (fill in the real absolute hook path, written by an install step, not hand-edited)

**Interfaces:**
- Consumes: everything from Tasks 1–8.
- Produces:
  - `bin/tg-say.mjs <text> [--reply-to <messageId>]`: loads config, sends via `createBotApi(...).sendMessage(cfg.chatId, text, { replyToMessageId })`, appends `{ at: ISOString, chatId, messageId, textPreview: text.slice(0, 80) }` to `LOG_DIR/sent.jsonl`, prints the new `messageId` to stdout as `{"messageId":"..."}`. This is the only way a `claude -p` session talks to the group; it is allowed by the hook (Task 7 only touches Bash/Edit/Write/NotebookEdit/the two `telegram_send_*` MCP tools, never plain `node bin/tg-say.mjs ...` invocations — confirm this is covered by Task 7's rule 1 regexes, which it is, since `tg-say.mjs` matches none of them).
  - `src/daemon.mjs`: wires three loops with `setInterval`-free `while (true)` + `await` loops run concurrently via `Promise.all`:
    - intake loop: `await runIntakeOnce(...)` back-to-back (the `pollingTimeoutSec` long-poll timeout IS the pacing — no extra sleep needed).
    - runner loop: pick the oldest task with `state` in `('claimed', 'running')`, or a task with `pendingAmbiguous` set, one at a time (`listTasks()` then sort by `createdAt`); skip if a daily counter (date-stamped file in `HOME`) has reached `cfg.dailyTaskLimit`, instead enqueuing a message saying the daily limit is reached; call `runOneTask(...)` (Task 8 — which itself flips a `claimed` task to `running` and persists that before doing anything else, see Task 8 Step 0) and write its `task` back via `store.writeTask`; when the result's `promoted` is non-null, also call `createTaskFromMessage(promoted.message, promoted.attachment)` (Task 3) and `store.writeTask` the result as a new `claimed` task — this is the only place that happens, so an ambiguous message is never silently dropped nor double-created; sleep ~2s between empty scans.
    - outbox loop: `await flush(botApi)` every ~5s.
    - On startup, spawn `caffeinate -dims` as a detached child process tied to the daemon's own lifetime (killed when the daemon exits) so the laptop does not sleep while the daemon runs.
  - `launchd/com.misha.claude-tg-inbox.plist`: `ProgramArguments` runs `node <repo>/src/daemon.mjs`, `RunAtLoad: true`, `KeepAlive: true`, `StandardOutPath`/`StandardErrorPath` into `LOG_DIR/daemon.log`.
  - `README.md`: the manual setup steps already completed (bot creation, privacy mode, group membership — documented as history/reference) plus install/uninstall commands (`launchctl load/unload`), and how to tail logs.

- [ ] **Step 1: Implement `bin/tg-say.mjs`**

- [ ] **Step 2: Implement `src/daemon.mjs`**

- [ ] **Step 3: Write `launchd/com.misha.claude-tg-inbox.plist` and `README.md`**

- [ ] **Step 4: Manual smoke test — run in the foreground first**

Run: `node src/daemon.mjs` (foreground, not yet via launchd)
From the phone: send a trivial text task to the group (e.g. "напиши в README этого чата одну строку: привет из телефона" — but scoped to `myagent`, e.g. "создай файл smoke-test.txt с текстом привет").
Expected: 👀 within a couple seconds, then a progress message, then ✅ and the file exists in `myagent`.

- [ ] **Step 5: Commit**

```bash
git add bin/tg-say.mjs src/daemon.mjs launchd/com.misha.claude-tg-inbox.plist README.md
git commit -m "feat: wire the daemon together and add the launchd job"
```

---

### Task 10: Go live under launchd

**Files:**
- No new source files. Operates the system built in Tasks 1–9.

- [ ] **Step 1: Fill in the real absolute path in `daemon-settings.json` and the plist, then install**

```bash
launchctl load ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist
```

- [ ] **Step 2: Verify the daemon survives closing the terminal**

Run: `launchctl list | grep claude-tg-inbox`
Expected: a PID is listed.

- [ ] **Step 3: End-to-end: a task that asks a question**

From the phone, send a task whose only reasonable completion requires confirmation (e.g. "обнови README в myagent и запушь"). Expected: progress message, then a question with ❓, then the daemon has no `claude` process running (`ps aux | grep claude` shows nothing for this task) while waiting.

- [ ] **Step 4: Reply and confirm resume**

Reply "да" to the bot's question. Expected: the same `session_id` resumes (visible in `tasks/<id>.json`), the push happens, ✅ and a final report arrive.

- [ ] **Step 5: End-to-end: a voice task**

Send a voice message describing a small task. Expected: the session finds the transcript via the personal account by date (not id), acts on it, and reports back — confirming the Global Constraints' documented id-mismatch workaround actually works live, not just in the unit tests.

- [ ] **Step 6: End-to-end: an ambiguous follow-up**

While a task is in `asking`, send an unrelated new instruction instead of an answer, with no reply. Expected: the daemon resumes the waiting session once, it classifies this as `new_task`, the original question stays open, a reminder arrives, and the new instruction is picked up as its own task.

- [ ] **Step 7: Commit (if any config values were tuned during go-live)**

```bash
git add daemon-settings.json launchd/com.misha.claude-tg-inbox.plist
git commit -m "chore: finalize the installed daemon-settings and launchd paths"
```

---

## Self-Review Notes

- **Spec coverage:** §3/§4/§5 (goals/non-goals/anti-goals) map to the Review Focus list and Task 3/6/7/8 tests. §6 constraints are all in Global Constraints or a specific task (Privacy Mode and the 20MB cap → Task 6; bypassPermissions + hook → Task 7/8; files-not-a-database → Task 1). §7 (bot vs personal, ask/resume) are architectural and drove the whole file structure rather than one task. §8 architecture maps directly to the three loops (Tasks 6, 8, 5) plus Task 9's wiring. §9's sub-sections map one-to-one to Tasks 3 (intake rules, ask-or-new), 6 (intake mechanics), 7 (hook), 8 (runner, outbox fallback), 4 (voice prompt instructions updated with the spike's real finding). §10's builder decisions (one process, files, dedup, short classify turn) are all reflected in Task 9's single `daemon.mjs` and Task 8's `pendingAmbiguous` handling. §12 risks: the id-mismatch risk is resolved (confirmed, not hypothetical, and Task 4/10 test the fix); the remaining risks (owner reboots, daily limit, 3-strike) are covered in Tasks 1 (fields), 3 (3-strike logic), 9 (launchd `KeepAlive`, daily counter).
- **Type consistency checked:** `Task` fields introduced in Task 1 (`pendingAmbiguous`, `voiceDate` noted there even though first used in Task 4/6) are used with the same names through Tasks 3, 6, 8. `Decision.action` values (`ignore`/`reply`/`album`/`ambiguous`/`new`) are the same set in Task 3's implementation and Task 6's consumption. `parseFinalMarker`'s return shape is identical between its definition (Task 4) and every consumer (Task 8).
- **Proportion:** this plan is long because the spec's §9 is unusually detailed and most of that detail is exactly the kind of cross-task interface decision a plan exists to pin down (marker protocol, decision shape, task fields). No task step carries a full function body; bodies are left to the implementer except the one-line approach notes.
