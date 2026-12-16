# История изменений

## 0.6.0 — 2026-12-16

- Плагин переименован: пакет `dsh-agent-informator`, строка плагина
  `agent-informator`, бандл `dsh-agent-informator`.
- Переменные окружения переименованы в `DSH_AGENT_INFORMATOR_DRYRUN`,
  `DSH_AGENT_INFORMATOR_DISABLE` и `DSH_AGENT_INFORMATOR_TRACE`.
- Подготовка к публикации: метаданные Plugin Manager (`locale/en.json`,
  `locale/ru.json`, `icon.svg`), поля `author`, `repository`, `homepage`,
  `bugs`, ограничение `engines.dsh`, `CHANGELOG.md`.
- Добавлены CI и workflow публикации в npm по тегу `v*`, инструкция
  `PUBLISHING.md`.
- Workflow публикации пропускает уже опубликованную в npm версию.
- Самопроверка использует пути текущей ОС и проходит на Linux и Windows.
- `npm test` — короткий алиас для `node scripts/selftest.mjs`.

## 0.5.1

- `install.ps1` читает манифест профиля явно как UTF-8: PowerShell 5.1 без
  этого портил путь `file:` с кириллицей при регистрации бандла.
- В комплекте переноса появился `uninstall.ps1`.

## 0.5.0

- Карточка на вопрос включена по умолчанию: текст вопроса, варианты ответа
  и счётчик `(+N вопрос)`.
- Карточка запроса доступа: инструмент, режим
  `workspace-write → danger-full-access`, путь или команда, обоснование.
- Кэш `tool/call` по `session/event` для пути в запросе подтверждения.
- `toastOnApproval`, `toastDetailLength`, `toastShowOptions`,
  `toastDedupMs`; XML карточки до 4 строк; дедупликация по `callId`.
