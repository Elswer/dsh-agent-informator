# Публикация плагина

Статус на 16.12.2026: репозиторий public; пакет
`dsh-agent-informator@0.6.0` опубликован в npm; Trusted Publishing для
GitHub Actions настроен. Ниже — выполненный порядок первой публикации и
инструкция для следующих версий.

## 1. Перед первым коммитом

Проверьте `package.json`:

- `name`: `dsh-agent-informator`;
- `version`: `0.6.0`;
- `repository`, `homepage`, `bugs`: адреса репозитория
  `https://github.com/Elswer/dsh-agent-informator`;
- `private` отсутствует;
- `files` перечисляет `lib`, `scripts`, `locale`, `cordis.patch.yml`,
  `icon.svg`, `README.md`, `CHANGELOG.md`, `LICENSE`.

Локальные проверки:

```powershell
npm test
npm run check
npm pack --dry-run
```

`npm pack --dry-run` должен показать `lib/`, `scripts/`, `locale/`,
`cordis.patch.yml`, `icon.svg`, `README.md`, `CHANGELOG.md`, `LICENSE`.
Файлы `PUBLISHING.md`, `.github/` и `dist/` в npm-пакет не попадают.

## 2. Репозиторий GitHub: сначала private

Репозиторий `dsh-agent-informator` создавайте приватным. Не переключайте его
на public, пока не пройдена проверка из раздела 3.

1. Инициализируйте git в папке плагина и отправьте `main`:

```powershell
git init -b main
git add .
git commit -m "dsh-agent-informator 0.6.0"
git remote add origin https://github.com/Elswer/dsh-agent-informator.git
git push -u origin main
```

2. GitHub Pages включать не нужно: плагин распространяется через npm и сам
   репозиторий.
3. Дождитесь зелёного CI (`npm run check`, `npm test`, `npm pack --dry-run`
   на Ubuntu и Windows).
4. После проверки сделайте репозиторий публичным: **Settings → General →
   Danger Zone → Change repository visibility → Make public**.
5. В описании репозитория укажите `DeepSeek Harness plugin` и темы
   `dsh-plugin`, `deepseek-harness`, `dsh`.

## 3. Проверка до public

Проверка идёт на приватном репозитории и не требует npm.

1. Склонируйте репозиторий в отдельную папку и повторите проверки:

```powershell
git clone https://github.com/Elswer/dsh-agent-informator.git
cd dsh-agent-informator
npm test
npm run check
npm pack --dry-run
npm pack
```

2. Установите собранный `.tgz` в отдельный профиль, не в рабочий `desktop`:

```powershell
$env:DSH_HOME = "$PWD\.dsh-test"
dsh plugin --profile pubtest add file:$PWD\dsh-agent-informator-0.6.0.tgz
dsh --profile pubtest --dump-config | Select-String "agent-informator"
```

Проверьте в **Plugins** отдельного профиля название, описание и иконку, затем
восстановите прежнее значение `DSH_HOME` (или откройте новое окно терминала).

3. Проверьте установку прямо из приватного GitHub-репозитория:

```powershell
dsh plugin --profile pubgit add git+https://github.com/Elswer/dsh-agent-informator.git
```

Для приватного репозитория Git должен иметь доступ к нему (credential helper
или `gh auth login`). Если доступ к приватному репозиторию у пользователя не
настроен, этот шаг пропускается: после public та же команда должна работать
без авторизации.

4. После успешной проверки переключите репозиторий на public и повторите
   клонирование без авторизации:

```powershell
git clone https://github.com/Elswer/dsh-agent-informator.git
```

## 4. Первая публикация в npm

Публикация в GitHub не делает пакет доступным для `dsh plugin add`: для этого
нужен npm (или локальный `.tgz`). Пакет `dsh-agent-informator@0.6.0`
опубликован 16.12.2026. Для аккаунта npm `elswer` включена 2FA
(auth-and-writes, security key/passkey).

Первичная настройка (уже выполнена):

1. Войдите в npm из интерактивного терминала: `npm login --auth-type=web`.
2. Опубликуйте первую версию вручную:

```powershell
npm publish --access public
```

   npm запросит подтверждение passkey в браузере. После отправки реестр
   несколько минут обрабатывает новый пакет, поэтому `npm view` может
   временно показывать только служебную версию `0.0.0-stage`.
3. Создайте доверенного публикатора GitHub Actions:

```powershell
npm trust github dsh-agent-informator `
  --file publish.yml `
  --repository Elswer/dsh-agent-informator `
  --allow-publish --yes
```

   npm запросит подтверждение passkey и вернёт конфигурацию `type: github`,
   `file: publish.yml`, `repository: Elswer/dsh-agent-informator`,
   `permissions: publish, stage publish`.
4. Проверьте: `npm view dsh-agent-informator version` → `0.6.0`.

После этого следующие версии публикуются workflow `.github/workflows/publish.yml`
по тегу:

```powershell
npm version patch   # или minor / major
git push --follow-tags
```

Тег должен совпадать с версией в `package.json` (`v0.6.1` ↔ `0.6.1`).
Workflow сам прогоняет самопроверку и публикует пакет с provenance.
Шаг публикации использует Node 24: обновление до `npm@latest` (12.x)
требует Node `^22.22.2 || ^24.15.0 || >=26.0.0`.
Если версия из `package.json` уже есть в npm, шаг публикации пропускается:
поэтому тег `v0.6.0` можно создать и после первой ручной публикации.

## 5. Установка пользователем

После публикации в npm:

```powershell
dsh plugin add dsh-agent-informator
```

Проверьте в **Plugins**, что появился бандл «Уведомления агента», и
перезапустите DeepSeek Harness. Если пакет ещё не в npm, но есть GitHub
Release с `.tgz`:

```powershell
dsh plugin add file:/path/to/dsh-agent-informator-0.6.0.tgz
```

## 6. Что проверить после релиза

- `npm view dsh-agent-informator` показывает версию, README и репозиторий;
- в DSH Plugin Manager видны название, описание и иконка;
- после установки звук и карточки работают на Windows;
- тег `v0.6.0` и GitHub Release опубликованы.
