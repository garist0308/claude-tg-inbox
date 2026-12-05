# claude-tg-inbox

Приватная Telegram-группа становится входом задач для Клода. Пишешь в группу
(текст, фото, файл, голосовое) — демон на домашнем ноутбуке подхватывает это,
запускает `claude -p` в репозитории `myagent`, и отвечает в ту же группу.

Полный дизайн и обоснование решений — в
[`docs/superpowers/specs/2026-12-03-telegram-inbox-design.md`](docs/superpowers/specs/2026-12-03-telegram-inbox-design.md).
План реализации — в
[`docs/superpowers/plans/2026-12-03-telegram-inbox-plan.md`](docs/superpowers/plans/2026-12-03-telegram-inbox-plan.md).

## Как это устроено

```
Telegram-группа ↔ бот (Bot API, long polling)
                       │
                  src/daemon.mjs — один процесс, три цикла:
                    intake  — getUpdates → задачи на диске
                    runner  — claude -p по одной задаче за раз
                    outbox  — повтор неотправленного демоном
```

Задачи и состояние — файлы в `~/.claude-tg/`, не база. Личный аккаунт
(`telegram-mcp` в `myagent`) используется только для расшифровки голосовых —
сессия читает его, писать через него запрещено хуком.

## Разовая ручная настройка (уже сделана на этой машине)

1. Бот создан через @BotFather: `@misha_tg_claude_bot`.
2. Privacy Mode у бота выключен (`Bot Settings → Group Privacy → Turn off`) —
   иначе бот видит только команды, а не обычные сообщения.
3. Бот добавлен в группу «Claude Code» как обычный участник.
4. Токен, `chatId`, `ownerId`, `groupTitle` сохранены в `~/.claude-tg/config.json`
   (права `0600`, вне репозитория).

## Установка демона

```bash
npm install   # зависимостей нет, но так принято
npm test      # должно быть всё зелёным
```

В `launchd/com.misha.claude-tg-inbox.plist` и `daemon-settings.json` уже
прописан путь этого чекаута (`/Users/misha/Desktop/Projects/claude-tg-inbox`).
Если репозиторий переехал — поправь оба файла на новый путь.

```bash
cp launchd/com.misha.claude-tg-inbox.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist
```

Проверить, что поднялся:

```bash
launchctl list | grep claude-tg-inbox
tail -f ~/.claude-tg/logs/daemon.log
```

Перезапустить после правок в коде:

```bash
launchctl unload ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist
launchctl load ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist
```

## Отладка без launchd

Сначала выгрузи службу — иначе два демона будут разбирать одни и те же задачи
из `~/.claude-tg/`, и вторая копия просто откажется стартовать (замок
`~/.claude-tg/daemon.pid`):

```bash
launchctl unload ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist
node src/daemon.mjs
```

Висит в терминале, логи — прямо в stdout/stderr. Ctrl+C останавливает честно:
убивает сессию `claude -p`, снимает `caffeinate`, помечает текущую задачу
неудачной. Закончил отладку — верни службу:

```bash
launchctl load ~/Library/LaunchAgents/com.misha.claude-tg-inbox.plist
```

## Конфигурация

Все числа — в `~/.claude-tg/config.json`: `pollingTimeoutSec`, `taskTimeoutSec`,
`maxTurns`, `dailyTaskLimit`, `maxFileMb`, `model`. Поменял — перезапусти демон.

Необязательные, со значениями по умолчанию (в файле их может не быть):

| Поле | По умолчанию | Что делает |
| --- | --- | --- |
| `askTimeoutSec` | `86400` (сутки) | сколько ждать ответа на вопрос, прежде чем закрыть задачу и напомнить в чат |
| `maxTaskAttempts` | `3` | сколько раз поднимать одну задачу (перезапуск демона на середине тоже считается попыткой) |

## Безопасность

- Запреты живут в хуке `hooks/pre-tool-use.mjs`, а не в промпте. Хук работает
  «запрещено всё, чего я не понимаю»: команда с подстановкой `$(...)`,
  обратными кавычками, одиночным `&`, подоболочкой, циклом, экранированием или
  незакрытой кавычкой отклоняется целиком, не разбираясь. Разобранная команда
  дополнительно проверяется правилами: `rm`, `mv`, `dd`, `git push`,
  `git reset --hard`, `git clean`, `git checkout -- .`, `git restore`,
  `git rm`, установка пакетов, `npx`, код в аргументе интерпретатора
  (`node -e`, `python3 -c`), `kill`, `launchctl`, `ssh`, `chmod`, архиваторы.
- Разрешён не «весь остальной шелл», а список знакомых команд: читающие
  (`ls`, `cat`, `grep`, `find`, `awk`, `sort`, …), те, у кого хук умеет
  проверить цель записи (`tee`, `cp`, `sed -i`, `curl -o`, `mkdir`, …), и
  интерпретаторы с запуском файлом. Незнакомая голова получает отказ: именно
  так мимо перечисления опасного проходили `sort -o`, `split`, `plutil -o`,
  `sqlite3`. Отдельно запрещены `git -c` и `GIT_CONFIG_*`/`GIT_SSH_COMMAND`/
  `DYLD_*`/`PATH` перед командой — это исполнение произвольной команды в обход
  всех правил, — а также подкоманды git с путём назначения (`init`, `clone`,
  `worktree add`).
- Запись ограничена репозиторием: перенаправление, `tee`, `cp`, `ln`, `sed -i`,
  `curl -o`, `mkdir`, `touch` и даже `cd` за пределы `repoPath` запрещены, а
  пути разворачиваются через `realpath` — симлинк, положенный внутрь
  репозитория, наружу не выведет.
- `~/.claude-tg/` (там токен бота) и `~/.ssh`, `~/.aws`, `~/.gnupg` закрыты для
  всех инструментов, включая `Read` и `Grep`: у читающих инструментов тот же
  контейнер `realpath`, что у `Edit`/`Write`, а рекурсивный поиск с корнем в
  домашнем каталоге (`grep -rl … ~`, `find / …`) запрещён целиком.
- Отправка и реакции с личного аккаунта (`telegram_send_message`,
  `telegram_send_file`, `telegram_react_message`) запрещены всегда: он здесь
  только читает расшифровку голосовых.
- Сессия, которой нужно запрещённое, обязана спросить в группе и дождаться
  ответа (`--resume`).
- Хук — не песочница: сессия, которая может писать файлы в репозиторий и
  запускать `node script.mjs`, в пределе может сделать что угодно. Он закрывает
  случайное и очевидное, а не защищает от собственного злого умысла.
- Отозвать доступ: `claude mcp remove telegram -s user` (личный аккаунт) и
  удаление бота в @BotFather — у токена бота нет доступа к личным чатам.
