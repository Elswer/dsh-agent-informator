/**
 * dsh-agent-informator — звучит и показывает уведомление у часов, когда агент DSH
 * закончил ход, задал вопрос или просит доступ за пределы рабочей папки.
 *
 * Два независимых источника сигнала:
 *
 * 1. Конец хода — хост-событие `agent/status` со статусом `idle`. Статусы
 *    снаружи только `idle` и `running`; `agentEvents()` сам подмешивает объект
 *    агента в payload (`@deepseek-ai/dsh-agent/lib/types/dispatch.js`).
 *    Субагенты фильтруются по `agent.session.header.parentSession`.
 *
 * 2. Вопрос, план на согласовании или запрос подтверждения — waterfall-события
 *    `user-questions/request` и `approval/request`. Оба диспетчеризуются через
 *    `scopeTarget(agent, agent)`, то есть приходят от живого корневого агента;
 *    обработчик обязан делегировать дальше через `next()`, иначе диалог
 *    с пользователем не состоится. Плагин только слушает и всегда вызывает
 *    `next()`, даже если звук или карточка не удались.
 *
 * Уведомление у часов (Windows) — отдельный канал тех же событий. Это настоящий
 * системный тост (Action Center), а не своё окно: он не перекрывает работу,
 * соблюдает «Не беспокоить» и живёт в области уведомлений рядом с часами.
 * Заголовком карточки идёт имя чата из `ctx.sessionTitle`, поэтому видно,
 * какой именно чат закончил работу или ждёт ответа.
 *
 * Карточка вопроса и карточка доступа собираются из того, что реально есть
 * в событиях:
 *
 * - текст вопроса, варианты ответа и `intent` (`plan-review`, `approval`)
 *   лежат прямо в `user-questions/request`;
 * - запрос подтверждения несёт только `toolName`, `reason`, `displayReason`
 *   и `callId` — аргументов инструмента в нём НЕТ (см. README пакета
 *   `dsh-user-approval`). Поэтому путь или команда берутся из кэша событий
 *   `tool/call`, который плагин ведёт по `session/event`: `tool/call` приходит
 *   до выполнения инструмента, то есть до запроса подтверждения;
 * - «вне папки» — сравнение найденного пути с `agent.session.header.cwd`;
 * - режим эскалации (`workspace-write → danger-full-access`) разбирается из
 *   `reason` по шаблону `escalate sandbox to <mode>: <justification>`
 *   (`dsh-sandbox/src/escalation.ts`), а исходный режим читается у живого
 *   `ctx.sandboxPolicy`.
 *
 * Зависимостей нет: только node:child_process и node:fs. Windows — .NET
 * SoundPlayer через PowerShell, macOS — afplay, Linux — paplay. Плагин
 * переносим как есть: в коде нет пользовательских путей, каталог Windows
 * берётся из %SystemRoot%, а системные звуки выбираются первым существующим
 * из каскада.
 *
 * @module dsh-agent-informator
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Корень пакета: относительные пути из конфига считаются от него. */
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

/** Детерминированный режим для тестов: вместо звука пишем в лог. */
const DRY_RUN = process.env.DSH_AGENT_INFORMATOR_DRYRUN === '1'

/** Быстрый выключатель без правки конфига: DSH_AGENT_INFORMATOR_DISABLE=1. */
const DISABLED = process.env.DSH_AGENT_INFORMATOR_DISABLE === '1'

/**
 * Диагностическая трасса в файл (opt-in): на живой установке ctx.logger может
 * не показывать debug, а «звука нет» надо отличать от «плагин не смонтирован»
 * и от «процесс не запустился». Включается DSH_AGENT_INFORMATOR_TRACE=<путь к файлу>.
 */
const TRACE_PATH = process.env.DSH_AGENT_INFORMATOR_TRACE ?? ''

/** @param {string} message */
function trace(message) {
  if (TRACE_PATH.length === 0) return
  try {
    appendFileSync(TRACE_PATH, `${new Date().toISOString()} pid=${process.pid} ${message}\n`)
  } catch {
    /* трасса не должна ломать звук */
  }
}

/**
 * Каскад системных звуков на платформу. Первый существующий файл и берётся:
 * набор `C:\Windows\Media` отличается между версиями Windows (в Server Core его
 * может не быть вовсе), на macOS и Linux пути тоже не гарантированы. Если не
 * найден ни один — возвращается первый кандидат, а на Windows сработает
 * запасной `[console]::Beep`.
 *
 * @param {NodeJS.Platform} platform
 * @param {'turn' | 'question'} kind
 * @returns {string[]}
 */
export function systemSoundCandidates(platform, kind) {
  if (platform === 'win32') {
    // Windows может стоять не на C: — каталог берём из окружения.
    const root = (process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows').replace(/[\\/]+$/, '')
    const media = [
      'Windows Notify System Generic.wav',
      'Windows Notify Calendar.wav',
      'Windows Notify.wav',
      'notify.wav',
      'chimes.wav',
      'ding.wav',
    ]
    const forQuestion = [
      'Windows Notify Messaging.wav',
      'Windows Notify Email.wav',
      'Windows Notify.wav',
      'Windows Ding.wav',
      'notify.wav',
      'chimes.wav',
    ]
    return (kind === 'question' ? forQuestion : media).map((name) => `${root}\\Media\\${name}`)
  }
  if (platform === 'darwin') {
    const turn = ['/System/Library/Sounds/Glass.aiff', '/System/Library/Sounds/Ping.aiff', '/System/Library/Sounds/Blow.aiff']
    const question = ['/System/Library/Sounds/Ping.aiff', '/System/Library/Sounds/Pop.aiff', '/System/Library/Sounds/Tink.aiff']
    return kind === 'question' ? question : turn
  }
  const turn = [
    '/usr/share/sounds/freedesktop/stereo/complete.oga',
    '/usr/share/sounds/freedesktop/stereo/bell.oga',
    '/usr/share/sounds/sound-icons/prompt.wav',
  ]
  const question = [
    '/usr/share/sounds/freedesktop/stereo/message.oga',
    '/usr/share/sounds/freedesktop/stereo/bell.oga',
    '/usr/share/sounds/sound-icons/prompt.wav',
  ]
  return kind === 'question' ? question : turn
}

/**
 * Итоговый файл сигнала: явный путь из конфига или первый существующий
 * системный. Относительный путь из конфига считается от каталога пакета,
 * чтобы настройку можно было копировать между машинами как есть.
 *
 * @param {NodeJS.Platform} platform
 * @param {'turn' | 'question'} kind
 * @param {string | undefined} configured
 * @returns {string}
 */
export function resolveSoundFile(platform, kind, configured) {
  if (typeof configured === 'string' && configured.length > 0) {
    return isAbsolute(configured) ? configured : resolve(PACKAGE_DIR, configured)
  }
  const candidates = systemSoundCandidates(platform, kind)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

const DEFAULT_COOLDOWN_MS = 300

/** Экранирование для строки PowerShell в одинарных кавычках. */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Команда воспроизведения для платформы.
 * Windows-ветка сама проверяет наличие файла и откатывается на [console]::Beep.
 *
 * @param {NodeJS.Platform} platform
 * @param {string} file
 * @returns {{ command: string, args: string[] }}
 */
export function buildPlayCommand(platform, file) {
  if (platform === 'win32') {
    const script = [
      `$p = ${psQuote(file)}`,
      'try {',
      '  if (Test-Path -LiteralPath $p) { (New-Object System.Media.SoundPlayer -ArgumentList $p).PlaySync() }',
      '  else { [console]::Beep(880, 140) }',
      '} catch { }',
    ].join('\n')
    return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script] }
  }
  if (platform === 'darwin') return { command: 'afplay', args: [file] }
  return { command: 'paplay', args: [file] }
}

/**
 * Опции spawn для проигрывателя.
 *
 * `detached` здесь запрещён намеренно: на Windows этот флаг создаёт процесс с
 * DETACHED_PROCESS, и powershell.exe 5.1 с `-Command` в таком режиме выходит
 * мгновенно (exit 0 за ~130 мс), не выполнив скрипт. Ни ошибки, ни stderr —
 * просто тишина. Проверено на живой установке: detached → тишина,
 * обычный запуск → звук.
 *
 * stdio: 'ignore' — вывод проигрывателя не нужен, а унаследованные трубы
 * держали бы хост-процесс живым.
 *
 * @returns {{ stdio: 'ignore', windowsHide: boolean }}
 */
export function buildSpawnOptions() {
  return { stdio: 'ignore', windowsHide: true }
}

/**
 * Уведомление у часов.
 *
 * Это настоящий системный тост (Action Center), а не своё окно поверх экрана:
 * он не перекрывает работу, соблюдает «Не беспокоить» и живёт в области
 * уведомлений рядом с часами.
 *
 * Для неподписанного приложения Windows показывает тост только при
 * зарегистрированном AppUserModelID: без ключа
 * `HKCU\Software\Classes\AppUserModelId\<id>` вызов `Show()` проходит без
 * ошибки, но карточки не появляется (проверено на Windows 10 22H2). Поэтому
 * скрипт тоста сначала идемпотентно регистрирует ключ, потом показывает
 * карточку — порядок обязателен.
 *
 * Весь не-ASCII текст (имя чата, папка, XML) уходит в PowerShell в base64:
 * скрипт остаётся чисто ASCII, и кириллица не зависит от кодовой страницы
 * консоли.
 */

/** AUMID уведомления: под этим именем карточка живёт в Action Center. */
export const DEFAULT_TOAST_APP_ID = 'DeepSeek Harness'

/** Имя приложения в шапке карточки. */
export const DEFAULT_TOAST_DISPLAY_NAME = 'DeepSeek Harness'

/**
 * Сколько строк `<text>` максимум кладётся в карточку. ToastGeneric показывает
 * 2–4 строки без прокрутки; всё, что длиннее, пользователь в Action Center
 * уже не увидит целиком, а всплывающая карточка обрежется.
 */
export const MAX_TOAST_LINES = 4

/** Предел текста вопроса в карточке. */
export const QUESTION_LIMIT = 200

/** Предел строки вариантов ответа. */
export const OPTIONS_LIMIT = 100

/** Предел пути или команды в карточке. */
export const TARGET_LIMIT = 160

/**
 * Ключ реестра, который делает AUMID известным оболочке.
 *
 * @param {string} appId
 * @returns {string}
 */
export function toastRegistryKey(appId) {
  return `HKCU:\\Software\\Classes\\AppUserModelId\\${appId}`
}

/**
 * Одна строка без управляющих символов, обрезанная по длине: в карточку
 * попадает текст из чата, а там бывают переводы строк и ANSI-мусор.
 *
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string}
 */
export function oneLine(value, limit = 120) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= limit) return cleaned
  return `${cleaned.slice(0, Math.max(1, limit - 1)).trimEnd()}…`
}

/**
 * Экранирование текста для XML карточки.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * чч:мм по локальным часам машины, где работает хост DSH.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatClock(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * Строки карточки конца хода: имя чата, статус со временем, третьей строкой —
 * папка проекта. Пустые строки выкидываются, чтобы карточка не состояла из
 * прочерков.
 *
 * @param {{ kind?: 'turn', title?: string, sessionTitle?: string, folder?: string, detail?: string, appName?: string, now?: Date }} [input]
 * @returns {{ title: string, message: string, detail: string, detail2: string }}
 */
export function buildToastContent({
  title = '',
  sessionTitle = '',
  folder = '',
  detail = '',
  appName = DEFAULT_TOAST_DISPLAY_NAME,
  now = new Date(),
} = {}) {
  const heading = oneLine(title) || oneLine(sessionTitle) || appName
  return {
    title: heading,
    message: `Чат завершён · ${formatClock(now)}`,
    detail: oneLine(detail) || oneLine(folder),
    detail2: '',
  }
}

/**
 * XML карточки. `<audio silent="true"/>` обязателен: звук — отдельный канал
 * плагина, и тост не должен добавлять второй. Строк не больше `MAX_TOAST_LINES`:
 * лишние отбрасываются с конца, потому что последняя строка — самая
 * необязательная.
 *
 * @param {{ title?: string, message?: string, detail?: string, detail2?: string, duration?: 'short' | 'long', silent?: boolean }} [card]
 * @returns {string}
 */
export function buildToastXml({
  title = '',
  message = '',
  detail = '',
  detail2 = '',
  duration = 'short',
  silent = true,
} = {}) {
  const lines = [title, message, detail, detail2]
    .map((line) => oneLine(line))
    .filter((line) => line.length > 0)
    .slice(0, MAX_TOAST_LINES)
  if (lines.length === 0) throw new Error('toast card needs at least one text line')
  const texts = lines.map((line) => `<text>${escapeXml(line)}</text>`).join('')
  const audio = silent ? '<audio silent="true"/>' : ''
  const length = duration === 'long' ? 'long' : 'short'
  return `<toast duration="${length}"><visual><binding template="ToastGeneric">${texts}</binding></visual>${audio}</toast>`
}

/** @param {string} text @returns {string} */
function toBase64(text) {
  return Buffer.from(String(text), 'utf8').toString('base64')
}

/**
 * PowerShell-скрипт показа карточки: регистрация AUMID, затем тост.
 *
 * @param {{ appId?: string, displayName?: string, iconUri?: string, xml: string }} input
 * @returns {string}
 */
export function buildToastScript({
  appId = DEFAULT_TOAST_APP_ID,
  displayName = DEFAULT_TOAST_DISPLAY_NAME,
  iconUri = '',
  xml,
}) {
  if (typeof xml !== 'string' || xml.length === 0) throw new Error('toast script needs card xml')
  const iconLine =
    typeof iconUri === 'string' && iconUri.length > 0
      ? `$iconUri = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${toBase64(iconUri)}'))`
      : "$iconUri = ''"
  return [
    "$ErrorActionPreference = 'Stop'",
    `$appId = ${psQuote(appId)}`,
    `$key = ${psQuote(toastRegistryKey(appId))}`,
    `$displayName = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${toBase64(displayName)}'))`,
    iconLine,
    `$xml = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${toBase64(xml)}'))`,
    'try {',
    '  if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }',
    '  New-ItemProperty -LiteralPath $key -Name DisplayName -Value $displayName -PropertyType String -Force | Out-Null',
    '  if ($iconUri) { New-ItemProperty -LiteralPath $key -Name IconUri -Value $iconUri -PropertyType String -Force | Out-Null }',
    '} catch { }',
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$doc.LoadXml($xml)',
    '$toast = New-Object Windows.UI.Notifications.ToastNotification $doc',
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
  ].join('\n')
}

/**
 * Команда показа карточки. Тосты есть только в Windows; на других платформах
 * канал просто не включается.
 *
 * `-WindowStyle Hidden` + `windowsHide` гасят мигание консоли, но `detached`
 * по-прежнему запрещён: см. buildSpawnOptions.
 *
 * @param {string} script
 * @param {NodeJS.Platform} [platform]
 * @returns {{ command: string, args: string[] } | undefined}
 */
export function buildToastCommand(script, platform = process.platform) {
  if (platform !== 'win32') return undefined
  return {
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
  }
}

/**
 * Иконка приложения для карточки: первый существующий файл из кандидатов.
 * Нет файла — тост всё равно показывается, просто без своего значка.
 *
 * @param {string[]} candidates
 * @returns {string}
 */
export function findToastIcon(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate)) return candidate
  }
  return ''
}

/**
 * Кандидаты иконки для текущей машины: рядом с исполняемым файлом и в
 * стандартном каталоге установки. Пользовательских путей в коде нет — всё
 * вычисляется из окружения, поэтому пакет остаётся переносимым.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 * @returns {string[]}
 */
export function toastIconCandidates(env = process.env, execPath = process.execPath) {
  const candidates = []
  if (typeof execPath === 'string' && execPath.length > 0) {
    candidates.push(join(dirname(execPath), 'resources', 'icon.png'))
  }
  const localAppData = env.LOCALAPPDATA
  if (typeof localAppData === 'string' && localAppData.length > 0) {
    candidates.push(join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'icon.png'))
  }
  const programFiles = env.ProgramFiles
  if (typeof programFiles === 'string' && programFiles.length > 0) {
    candidates.push(join(programFiles, 'DeepSeek Harness', 'resources', 'icon.png'))
  }
  return candidates
}

// ---------------------------------------------------------------------------
// Локализация, классификация и разбор данных событий
// ---------------------------------------------------------------------------

/**
 * Язык интерфейса машины: `ru`, `ru-RU`, `en-US`. Локализованные словари
 * ядра (`displayReason`, `intent.display.question`) приходят как
 * `{ en, ru, … }`, и выбирать из них нужно тот же язык, что видит пользователь.
 *
 * @param {string} [tag]
 * @returns {string}
 */
export function primaryLanguage(tag) {
  if (typeof tag !== 'string') return ''
  const lower = tag.toLowerCase()
  return lower.split(/[-_]/)[0] ?? ''
}

/**
 * Выбор строки из локализованного словаря ядра: точное совпадение языка,
 * затем основной подтег, затем `en`, затем `ru`, затем первое непустое
 * значение. Пустой словарь или отсутствие значения — пустая строка.
 *
 * @param {unknown} map
 * @param {string} [preferred]
 * @returns {string}
 */
export function pickLocalized(map, preferred = '') {
  if (map === null || typeof map !== 'object') return ''
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (map))
  const byLanguage = new Map()
  for (const [key, value] of entries) {
    if (typeof value === 'string' && value.trim().length > 0) byLanguage.set(key.toLowerCase(), value)
  }
  const chain = []
  if (typeof preferred === 'string' && preferred.length > 0) {
    chain.push(preferred.toLowerCase(), primaryLanguage(preferred))
  }
  chain.push('en', 'ru')
  for (const language of chain) {
    const value = language === '' ? undefined : byLanguage.get(language)
    if (value !== undefined && value.trim().length > 0) return value
  }
  for (const [, value] of byLanguage) return value
  return ''
}

/**
 * Русское склонение после числа: 1 вопрос, 2 вопроса, 5 вопросов.
 *
 * @param {number} count
 * @param {[string, string, string]} forms
 * @returns {string}
 */
export function pluralRu(count, forms) {
  const abs = Math.abs(count) % 100
  const last = abs % 10
  if (abs > 10 && abs < 20) return forms[2]
  if (last === 1) return forms[0]
  if (last >= 2 && last <= 4) return forms[1]
  return forms[2]
}

/**
 * Хвост «(+N вопроса)» для карточки, когда вопросов в запросе больше одного:
 * первый показывается целиком, остальные — счётчиком.
 *
 * @param {number} total
 * @returns {string}
 */
export function extraQuestionsSuffix(total) {
  const extra = Number(total) - 1
  if (!Number.isFinite(extra) || extra <= 0) return ''
  return ` (+${extra} ${pluralRu(extra, ['вопрос', 'вопроса', 'вопросов'])})`
}

/**
 * Классификация запроса подтверждения по `reason`.
 *
 * Эскалация песочницы приходит как `escalate sandbox to <mode>: <justification>`
 * (`dsh-sandbox/src/escalation.ts`). Всё остальное — обычное подтверждение:
 * хук, инструмент, требующий решения, и т. п.
 *
 * @param {unknown} reason
 * @returns {{ escalation: boolean, mode: string, justification: string }}
 */
export function classifyApproval(reason) {
  if (typeof reason !== 'string' || reason.length === 0) {
    return { escalation: false, mode: '', justification: '' }
  }
  const match = /^escalate sandbox to (\S+): ([\s\S]*)$/.exec(reason)
  if (match === null) return { escalation: false, mode: '', justification: '' }
  return { escalation: true, mode: match[1], justification: (match[2] ?? '').trim() }
}

/**
 * Связь пути с рабочей папкой чата.
 *
 * - `inside` — абсолютный путь под `cwd` (или совпадает с ним), а также любой
 *   относительный путь: он разрешается от `cwd` самим инструментом, то есть
 *   заведомо внутри (`FR-08`);
 * - `outside` — абсолютный путь вне `cwd`;
 * - `unknown` — пути нет или `cwd` неизвестен.
 *
 * Регистр сравнивается без учёта: тосты существуют только в Windows, где
 * `C:\Work` и `c:\work` — один каталог.
 *
 * @param {unknown} candidate
 * @param {unknown} root
 * @returns {'inside' | 'outside' | 'unknown'}
 */
export function pathRelation(candidate, root) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return 'unknown'
  if (typeof root !== 'string' || root.trim().length === 0) return 'unknown'
  if (!isAbsolute(candidate)) return 'inside'
  if (!isAbsolute(root)) return 'unknown'
  const normalize = (value) => resolve(value).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
  const target = normalize(candidate)
  const base = normalize(root)
  if (target === base) return 'inside'
  return target.startsWith(`${base}\\`) ? 'inside' : 'outside'
}

/**
 * Признак «за пределами рабочей папки».
 *
 * @param {unknown} candidate
 * @param {unknown} root
 * @returns {boolean}
 */
export function isOutsidePath(candidate, root) {
  return pathRelation(candidate, root) === 'outside'
}

/** Инструменты, у которых цель — команда, а не файл. */
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'cmd', 'powershell'])

/**
 * Первый путь из текста патча `apply_patch`: `*** Update File: <путь>`.
 *
 * @param {string} input
 * @returns {string}
 */
function patchTarget(input) {
  const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(input)
  if (match !== null) return (match[1] ?? '').trim()
  const line = input.split(/\r?\n/).find((value) => value.trim().length > 0)
  return line === undefined ? '' : line.trim()
}

/**
 * Цель запроса подтверждения: путь для файловых инструментов, команда — для
 * командных. В запросе подтверждения аргументов нет, поэтому вызывается
 * только для записи из кэша `tool/call`.
 *
 * @param {unknown} toolName
 * @param {unknown} toolArguments — JSON-строка аргументов из события `tool/call`
 * @param {unknown} cwd — рабочая папка чата, для разрешения относительного `workdir`
 * @returns {{ text: string, path: string }}
 */
export function toolCallTarget(toolName, toolArguments, cwd) {
  const empty = { text: '', path: '' }
  let args
  if (typeof toolArguments === 'string') {
    try {
      args = JSON.parse(toolArguments)
    } catch {
      return empty
    }
  } else if (toolArguments !== null && typeof toolArguments === 'object') {
    args = toolArguments
  } else {
    return empty
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return empty

  const read = (key) => (typeof args[key] === 'string' && args[key].trim().length > 0 ? args[key].trim() : '')
  const filePath = read('path') || read('file_path')
  const workdir = read('workdir') || read('cwd')
  const command = read('command')
  const patch = read('patch') || read('input')

  // workdir относителен — он считается от папки чата, то есть заведомо внутри.
  const absoluteWorkdir =
    workdir === '' ? '' : isAbsolute(workdir) ? workdir : typeof cwd === 'string' && isAbsolute(cwd) ? resolve(cwd, workdir) : ''

  if (filePath !== '') {
    // Относительный путь разрешается от папки чата, то есть заведомо внутри.
    const absoluteFile =
      isAbsolute(filePath)
        ? filePath
        : typeof cwd === 'string' && isAbsolute(cwd)
          ? resolve(cwd, filePath)
          : ''
    return { text: filePath, path: absoluteFile }
  }
  if (SHELL_TOOLS.has(String(toolName)) && command !== '') return { text: command, path: absoluteWorkdir }
  if (command !== '') return { text: command, path: absoluteWorkdir }
  if (workdir !== '') return { text: workdir, path: absoluteWorkdir }
  if (patch !== '') {
    const target = patchTarget(patch)
    return { text: target, path: isAbsolute(target) ? target : absoluteWorkdir }
  }
  return empty
}

/**
 * Кэш вызовов инструментов: `callId → аргументы`. Нужен потому, что
 * `approval/request` аргументов не несёт, а `tool/call` приходит раньше
 * запроса подтверждения. Размер ограничен, вытесняются самые старые записи;
 * по `session/disposed` запись чата стирается целиком.
 *
 * @param {number} [limit] максимум записей на один чат
 * @returns {{ remember: Function, lookup: Function, forget: Function, size: Function, limit: number }}
 */
export function createToolCallCache(limit = 200) {
  /** @type {Map<string, Map<string, { text: string, path: string, name: string }>>} */
  const bySession = new Map()
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200

  return {
    limit: max,
    /**
     * @param {unknown} sessionId
     * @param {unknown} callId
     * @param {unknown} name
     * @param {unknown} toolArguments
     * @param {unknown} cwd
     */
    remember(sessionId, callId, name, toolArguments, cwd) {
      if (sessionId === undefined || sessionId === null) return
      if (callId === undefined || callId === null || String(callId).length === 0) return
      const key = String(sessionId)
      let calls = bySession.get(key)
      if (calls === undefined) {
        calls = new Map()
        bySession.set(key, calls)
      }
      const target = toolCallTarget(name, toolArguments, cwd)
      const id = String(callId)
      calls.delete(id)
      calls.set(id, { ...target, name: String(name ?? '') })
      while (calls.size > max) {
        const oldest = calls.keys().next()
        if (oldest.done === true) break
        calls.delete(oldest.value)
      }
    },
    /**
     * @param {unknown} sessionId
     * @param {unknown} callId
     * @returns {{ text: string, path: string, name: string } | undefined}
     */
    lookup(sessionId, callId) {
      if (sessionId === undefined || callId === undefined || callId === null) return undefined
      return bySession.get(String(sessionId))?.get(String(callId))
    },
    /** @param {unknown} sessionId */
    forget(sessionId) {
      if (sessionId === undefined || sessionId === null) return
      bySession.delete(String(sessionId))
    },
    /** @param {unknown} sessionId */
    size(sessionId) {
      return bySession.get(String(sessionId))?.size ?? 0
    },
    /** @returns {number} */
    sessionCount() {
      return bySession.size
    },
  }
}

/**
 * Текст вопроса: локализованный вариант `intent.display.question`, иначе
 * обычный `question`. У `intent: 'approval'` текст вопроса технический, а
 * человеческий лежит именно в словаре.
 *
 * @param {unknown} item
 * @param {string} [language]
 * @returns {string}
 */
export function questionText(item, language = '') {
  if (item === null || typeof item !== 'object') return ''
  const intent = /** @type {{ intent?: { display?: { question?: unknown } } }} */ (item).intent
  const localized = pickLocalized(intent?.display?.question, language)
  if (localized !== '') return localized
  const question = /** @type {{ question?: unknown }} */ (item).question
  return typeof question === 'string' ? question : ''
}

/**
 * Строка вариантов ответа: `Варианты: A / B / C`, с пометкой про множественный
 * выбор. Пусто, если вариантов нет.
 *
 * @param {unknown} item
 * @param {{ limit?: number, language?: string }} [options]
 * @returns {string}
 */
export function optionsLine(item, { limit = OPTIONS_LIMIT, language = '' } = {}) {
  if (item === null || typeof item !== 'object') return ''
  const options = /** @type {{ options?: unknown }} */ (item).options
  if (!Array.isArray(options)) return ''
  const labels = []
  for (const option of options) {
    const label = option !== null && typeof option === 'object' ? option.label : undefined
    if (typeof label === 'string' && label.trim().length > 0) labels.push(label.trim())
  }
  if (labels.length === 0) return ''
  const many = /** @type {{ multiSelect?: unknown }} */ (item).multiSelect === true
  const joined = labels.join(' / ')
  const suffix = many ? ' (можно несколько)' : ''
  return oneLine(`Варианты: ${joined}${suffix}`, limit)
}

/**
 * Карточка вопроса или плана на согласовании.
 *
 * Строки: имя чата → `❓ Вопрос от ИИ · чч:мм` → текст вопроса → варианты.
 *
 * @param {{
 *   questions?: unknown,
 *   sessionTitle?: string,
 *   title?: string,
 *   appName?: string,
 *   language?: string,
 *   detailLength?: number,
 *   showOptions?: boolean,
 *   now?: Date,
 * }} [input]
 * @returns {{ kind: 'question', title: string, message: string, detail: string, detail2: string }}
 */
export function buildQuestionCard({
  questions = [],
  sessionTitle = '',
  title = '',
  appName = DEFAULT_TOAST_DISPLAY_NAME,
  language = '',
  detailLength = QUESTION_LIMIT,
  showOptions = true,
  now = new Date(),
} = {}) {
  const list = Array.isArray(questions) ? questions : []
  const first = list[0]
  const intent = first !== null && typeof first === 'object' ? first.intent : undefined
  // `intent` в ядре — объект с `kind` и `display`; строковая форма встречается
  // в старых записях лога, поэтому поддерживаются обе.
  const intentKind = typeof intent === 'string' ? intent : intent !== null && typeof intent === 'object' ? intent.kind : ''
  const planReview = intentKind === 'plan-review'
  const heading = oneLine(title) || oneLine(sessionTitle) || appName
  const marker = planReview ? '📋 План на согласовании' : '❓ Вопрос от ИИ'
  const text = oneLine(questionText(first, language) + extraQuestionsSuffix(list.length), detailLength)
  return {
    kind: 'question',
    title: heading,
    message: `${marker} · ${formatClock(now)}`,
    detail: text,
    detail2: showOptions ? optionsLine(first, { language }) : '',
  }
}

/**
 * Карточка запроса подтверждения.
 *
 * Строки: имя чата → `🔓 Нужен доступ вне папки · чч:мм` (или
 * `🔐 Нужно подтверждение`) → `инструмент · режим → режим · зачем` →
 * путь/команда (или `причина: …`, если цель неизвестна).
 *
 * @param {{
 *   toolName?: string,
 *   reason?: string,
 *   displayReason?: unknown,
 *   target?: { text?: string, path?: string },
 *   cwd?: string,
 *   currentMode?: string,
 *   sessionTitle?: string,
 *   title?: string,
 *   appName?: string,
 *   language?: string,
 *   targetLimit?: number,
 *   now?: Date,
 * }} [input]
 * @returns {{ kind: 'approval', title: string, message: string, detail: string, detail2: string, escalation: boolean, mode: string, relation: 'inside' | 'outside' | 'unknown' }}
 */
export function buildApprovalCard({
  toolName = '',
  reason = '',
  displayReason,
  target = {},
  cwd = '',
  currentMode = '',
  sessionTitle = '',
  title = '',
  appName = DEFAULT_TOAST_DISPLAY_NAME,
  language = '',
  targetLimit = TARGET_LIMIT,
  now = new Date(),
} = {}) {
  const heading = oneLine(title) || oneLine(sessionTitle) || appName
  const classified = classifyApproval(reason)
  const tool = oneLine(toolName, 60)
  const targetText = oneLine(target.text, targetLimit)
  const relation = pathRelation(target.path, cwd)
  const outside = relation === 'outside' || classified.escalation

  const localized = pickLocalized(displayReason, language)
  // У эскалации displayReason — целая фраза «Разрешить эту операцию с правами
  // <mode>: <обоснование>». В карточке режим уже вынесен отдельно, поэтому из
  // локализованного текста берётся только обоснование (часть после первого
  // двоеточия); сырой `reason` — фолбэк, если словаря нет.
  const localizedWhy =
    localized === ''
      ? ''
      : classified.escalation && localized.includes(': ')
        ? localized.slice(localized.indexOf(': ') + 2)
        : localized
  const why =
    classified.escalation
      ? oneLine(localizedWhy || classified.justification, 120)
      : oneLine(localized || reason, 160)

  const marker = outside ? '🔓 Нужен доступ вне папки' : '🔐 Нужно подтверждение'

  // Режим: `workspace-write → danger-full-access`. Левую часть шаблон reason не
  // содержит — она читается у живого ctx.sandboxPolicy; без сервиса остаётся
  // только целевой режим.
  let modeLine = tool
  if (classified.escalation) {
    const from = oneLine(currentMode, 40)
    const to = oneLine(classified.mode, 40)
    const arrow = from === '' || from === to ? to : `${from} → ${to}`
    modeLine = [tool, arrow, why].filter((part) => part.length > 0).join(' · ')
  } else if (tool === '' && why !== '') {
    modeLine = why
  }
  modeLine = oneLine(modeLine, targetLimit)

  const targetLine = targetText !== '' ? targetText : why === '' ? '' : `причина: ${why}`

  return {
    kind: 'approval',
    title: heading,
    message: `${marker} · ${formatClock(now)}`,
    detail: modeLine,
    detail2: oneLine(targetLine, targetLimit),
    escalation: classified.escalation,
    mode: classified.mode,
    relation,
  }
}

/**
 * Показывать ли карточку подтверждения при заданной политике `toastOnApproval`.
 *
 * | Значение | Поведение |
 * |---|---|
 * | `outside` | цель вне папки, цель неизвестна или это эскалация |
 * | `all` | любое подтверждение |
 * | `off` | никогда |
 *
 * @param {'outside' | 'all' | 'off'} mode
 * @param {{ escalation?: boolean, relation?: 'inside' | 'outside' | 'unknown' }} card
 * @returns {boolean}
 */
export function shouldShowApproval(mode, card) {
  if (mode === 'off') return false
  if (mode === 'all') return true
  if (card?.escalation === true) return true
  return card?.relation !== 'inside'
}

/**
 * Создаёт проигрыватель и показ карточек. Вынесен отдельно, чтобы тесты могли
 * подменить spawn/логгер и не зависеть от реального звука и тостов.
 *
 * @param {{ logger?: Record<string, Function>, get?: Function, sessionTitle?: unknown }} ctx
 * @param {{
 *   enabled?: boolean, soundFile?: string, questionSoundFile?: string, cooldownMs?: number,
 *   toast?: boolean, toastOnTurn?: boolean, toastOnQuestion?: boolean,
 *   toastOnApproval?: 'outside' | 'all' | 'off', toastDetailLength?: number,
 *   toastShowOptions?: boolean, toastDedupMs?: number,
 *   toastAppId?: string, toastDisplayName?: string, toastDuration?: 'short' | 'long',
 *   toastTitle?: string, toastIcon?: string,
 * }} [config]
 */
export function createNotifier(ctx, config = {}) {
  const platform = process.platform
  const cooldownMs = Number.isFinite(config.cooldownMs) ? Math.max(0, config.cooldownMs) : DEFAULT_COOLDOWN_MS
  const detailLength = Number.isFinite(config.toastDetailLength)
    ? Math.max(20, Math.floor(config.toastDetailLength))
    : QUESTION_LIMIT
  const dedupMs = Number.isFinite(config.toastDedupMs) ? Math.max(0, Math.floor(config.toastDedupMs)) : 30_000
  const onApproval =
    config.toastOnApproval === 'all' || config.toastOnApproval === 'off'
      ? config.toastOnApproval
      : config.toastOnApproval === 'outside'
        ? 'outside'
        : 'outside'

  const state = {
    enabled: config.enabled !== false && !DISABLED,
    cooldownMs,
    sounds: {
      turn: resolveSoundFile(platform, 'turn', config.soundFile),
      question: resolveSoundFile(platform, 'question', config.questionSoundFile),
    },
    // Свой кулдаун и своя защита от наложения на каждый вид сигнала:
    // вопрос не должен подавляться звуком только что завершённого хода.
    kinds: {
      turn: { lastPlayedAt: 0, playing: false, dryPlays: 0 },
      question: { lastPlayedAt: 0, playing: false, dryPlays: 0 },
    },
    toast: {
      // Канал существует только в Windows: на остальных платформах событий
      // просто не подписываем, и ничего не мигает.
      enabled: config.toast !== false && !DISABLED && platform === 'win32',
      onTurn: config.toastOnTurn !== false,
      // Карточка вопроса включена по умолчанию: смысл канала — видеть, что чат
      // ждёт ответа, а не только что он закончил. Явный false уважается.
      onQuestion: config.toastOnQuestion !== false,
      onApproval,
      detailLength,
      showOptions: config.toastShowOptions !== false,
      dedupMs,
      appId:
        typeof config.toastAppId === 'string' && config.toastAppId.length > 0
          ? config.toastAppId
          : DEFAULT_TOAST_APP_ID,
      displayName:
        typeof config.toastDisplayName === 'string' && config.toastDisplayName.length > 0
          ? config.toastDisplayName
          : DEFAULT_TOAST_DISPLAY_NAME,
      duration: config.toastDuration === 'short' ? 'short' : 'long',
      title: typeof config.toastTitle === 'string' ? config.toastTitle : '',
      iconUri:
        typeof config.toastIcon === 'string' && config.toastIcon.length > 0
          ? config.toastIcon
          : findToastIcon(toastIconCandidates()),
    },
    // Свой слот на каждый вид карточки: подтверждение не должно глушить
    // вопрос и конец хода, и наоборот.
    toastKinds: {
      turn: { lastShownAt: 0, dryShows: 0 },
      question: { lastShownAt: 0, dryShows: 0 },
      approval: { lastShownAt: 0, dryShows: 0 },
    },
    /** callId → время показа: один и тот же запрос не даёт двух карточек. */
    recentCalls: new Map(),
  }

  const log = (level, message) => {
    try {
      ctx.logger?.[level]?.(message)
    } catch {
      /* логгер не должен ломать звук */
    }
  }

  /**
   * @param {'turn' | 'question'} kind
   * @param {string} reason
   * @returns {boolean} прозвучал ли сигнал
   */
  function play(kind, reason) {
    trace(`play(${kind}) requested: ${reason}`)
    if (!state.enabled) {
      trace(`play(${kind}) skipped: disabled`)
      return false
    }
    const slot = state.kinds[kind]
    if (slot === undefined) return false
    if (slot.playing) {
      log('debug', `[agent-informator] skip ${kind}: previous sound is still playing (${reason})`)
      trace(`play(${kind}) skipped: previous still playing`)
      return false
    }
    const now = Date.now()
    if (now - slot.lastPlayedAt < state.cooldownMs) {
      log('debug', `[agent-informator] skip ${kind}: cooldown ${state.cooldownMs}ms (${reason})`)
      trace(`play(${kind}) skipped: cooldown`)
      return false
    }
    slot.lastPlayedAt = now
    const file = state.sounds[kind]

    if (DRY_RUN) {
      slot.dryPlays += 1
      log('info', `[dry-run] would play ${kind}: ${file} (${reason})`)
      return true
    }

    const { command, args } = buildPlayCommand(platform, file)
    try {
      // Без `detached`: на Windows флаг detached создаёт процесс с
      // DETACHED_PROCESS, и powershell.exe 5.1 с `-Command` в этом режиме
      // завершается мгновенно (exit 0), ничего не выполнив. См. buildSpawnOptions.
      const child = spawn(command, args, buildSpawnOptions())
      slot.playing = true
      const release = () => {
        slot.playing = false
      }
      child.once('error', (error) => {
        release()
        log('warn', `[agent-informator] failed to play ${kind} sound: ${error.message}`)
        trace(`play(${kind}) spawn error: ${error.message}`)
      })
      child.once('exit', (code, signal) => {
        release()
        trace(`play(${kind}) child exit code=${String(code)} signal=${String(signal)}`)
      })
      child.unref()
      log('debug', `[agent-informator] playing ${kind}: ${file} (${reason})`)
      trace(
        `play(${kind}) spawned pid=${child.pid} file=${file} ` +
          `PATH=${process.env.PATH === undefined ? 'undefined' : process.env.PATH.length} chars`,
      )
      return true
    } catch (error) {
      slot.playing = false
      log('warn', `[agent-informator] failed to spawn sound player: ${error.message}`)
      trace(`play(${kind}) spawn threw: ${error.message}`)
      return false
    }
  }

  /**
   * Показывает карточку у часов.
   *
   * @param {'turn' | 'question' | 'approval'} kind
   * @param {{ title?: string, message?: string, detail?: string, detail2?: string }} card
   * @param {string} [reason]
   * @param {{ callId?: unknown }} [options] — callId нужен для дедупликации
   * @returns {boolean} показана ли карточка
   */
  function toast(kind, card = {}, reason = '', options = {}) {
    trace(`toast(${kind}) requested: ${reason}`)
    if (!state.toast.enabled) {
      trace(`toast(${kind}) skipped: toast channel is off`)
      return false
    }
    if (kind === 'turn' && !state.toast.onTurn) {
      trace(`toast(turn) skipped: toastOnTurn is off`)
      return false
    }
    if (kind === 'question' && !state.toast.onQuestion) {
      trace(`toast(question) skipped: toastOnQuestion is off`)
      return false
    }
    if (kind === 'approval' && state.toast.onApproval === 'off') {
      trace(`toast(approval) skipped: toastOnApproval is off`)
      return false
    }
    const slot = state.toastKinds[kind]
    if (slot === undefined) return false

    // Карточка из одних пустых строк не показывается: пустой тост хуже, чем
    // его отсутствие, а причина остаётся в трассе.
    const lines = [card.title, card.message, card.detail, card.detail2]
      .map((line) => oneLine(line))
      .filter((line) => line.length > 0)
    if (lines.length === 0) {
      log('debug', `[agent-informator] skip ${kind} toast: card has no text (${reason})`)
      trace(`toast(${kind}) skipped: empty card`)
      return false
    }

    // У вопроса и подтверждения имя чата и маркер — не содержание: без строки
    // вопроса, вариантов, режима или цели карточка ничего не сообщает, поэтому
    // не показывается (FR-13). Причина остаётся в трассе.
    if (
      (kind === 'question' || kind === 'approval') &&
      oneLine(card.detail) === '' &&
      oneLine(card.detail2) === ''
    ) {
      log('debug', `[agent-informator] skip ${kind} toast: no question, options or target (${reason})`)
      trace(`toast(${kind}) skipped: no content lines`)
      return false
    }

    const dedupKey = options.callId === undefined || options.callId === null ? '' : `${kind}\u0000${String(options.callId)}`
    const now = Date.now()
    if (dedupKey !== '' && state.toast.dedupMs > 0) {
      const seenAt = state.recentCalls.get(dedupKey)
      if (seenAt !== undefined && now - seenAt < state.toast.dedupMs) {
        log('debug', `[agent-informator] skip ${kind} toast: duplicate callId within ${state.toast.dedupMs}ms (${reason})`)
        trace(`toast(${kind}) skipped: duplicate callId`)
        return false
      }
    }

    if (now - slot.lastShownAt < state.cooldownMs) {
      log('debug', `[agent-informator] skip ${kind} toast: cooldown ${state.cooldownMs}ms (${reason})`)
      trace(`toast(${kind}) skipped: cooldown`)
      return false
    }

    let payload
    let xml
    let script
    try {
      payload = {
        title: oneLine(card.title),
        message: oneLine(card.message),
        detail: oneLine(card.detail),
        detail2: oneLine(card.detail2),
      }
      xml = buildToastXml({ ...payload, duration: state.toast.duration })
      script = buildToastScript({
        appId: state.toast.appId,
        displayName: state.toast.displayName,
        iconUri: state.toast.iconUri,
        xml,
      })
    } catch (error) {
      log('warn', `[agent-informator] failed to build ${kind} toast: ${error.message}`)
      trace(`toast(${kind}) build threw: ${error.message}`)
      return false
    }

    slot.lastShownAt = now
    if (dedupKey !== '') {
      state.recentCalls.set(dedupKey, now)
      while (state.recentCalls.size > 256) {
        const oldest = state.recentCalls.keys().next()
        if (oldest.done === true) break
        state.recentCalls.delete(oldest.value)
      }
    }

    if (DRY_RUN) {
      slot.dryShows += 1
      log(
        'info',
        `[dry-run] would show toast ${kind}: "${payload.title}" / "${payload.message}"` +
          `${payload.detail === '' ? '' : ` / "${payload.detail}"`}` +
          `${payload.detail2 === '' ? '' : ` / "${payload.detail2}"`} (${reason})`,
      )
      return true
    }

    const command = buildToastCommand(script, platform)
    if (command === undefined) return false
    try {
      const child = spawn(command.command, command.args, buildSpawnOptions())
      child.once('error', (error) => {
        log('warn', `[agent-informator] failed to show toast: ${error.message}`)
        trace(`toast(${kind}) spawn error: ${error.message}`)
      })
      child.once('exit', (code, signal) => {
        trace(`toast(${kind}) child exit code=${String(code)} signal=${String(signal)} title=${payload.title}`)
      })
      child.unref()
      log('debug', `[agent-informator] toast ${kind}: "${payload.title}" (${reason})`)
      trace(`toast(${kind}) spawned pid=${child.pid}`)
      return true
    } catch (error) {
      log('warn', `[agent-informator] failed to spawn toast: ${error.message}`)
      trace(`toast(${kind}) spawn threw: ${error.message}`)
      return false
    }
  }

  return { play, toast, state }
}

/**
 * Cordis-плагин: подписка на конец хода, вопросы и подтверждения.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Parameters<typeof createNotifier>[1]} [config]
 * @returns {() => void} disposer
 */
export function apply(ctx, config = {}) {
  const notifier = createNotifier(ctx, config)
  const toastConfig = notifier.state.toast
  const calls = createToolCallCache(200)
  const language = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().locale ?? ''
    } catch {
      return ''
    }
  })()

  trace(
    `apply: platform=${process.platform} enabled=${notifier.state.enabled} ` +
      `turn=${notifier.state.sounds.turn} question=${notifier.state.sounds.question} ` +
      `cooldown=${notifier.state.cooldownMs} dryRun=${DRY_RUN} language=${language} ` +
      `toast=${toastConfig.enabled} toastOnTurn=${toastConfig.onTurn} ` +
      `toastOnQuestion=${toastConfig.onQuestion} toastOnApproval=${toastConfig.onApproval} ` +
      `toastAppId=${toastConfig.appId}`,
  )

  /**
   * Имя чата из сервиса `sessionTitle`. Сервис необязательный: в профиле без
   * `@deepseek-ai/dsh-session-title` карточка покажет имя приложения.
   *
   * @param {unknown} session
   * @returns {string}
   */
  const sessionTitleOf = (session) => {
    if (session === undefined || session === null) return ''
    try {
      const getService = typeof ctx.get === 'function' ? (name, strict) => ctx.get(name, strict) : undefined
      const service = getService?.('sessionTitle', false) ?? ctx.sessionTitle
      const snapshot = service?.get?.(session)
      return typeof snapshot?.title === 'string' ? snapshot.title : ''
    } catch {
      return ''
    }
  }

  /**
   * Что показать в карточке про чат: имя сессии и папку проекта.
   *
   * @param {{ session?: { header?: { cwd?: unknown } } } | undefined} agent
   * @returns {{ sessionTitle: string, folder: string, cwd: string }}
   */
  const chatLabel = (agent) => {
    const session = agent?.session
    const cwd = session?.header?.cwd
    return {
      sessionTitle: sessionTitleOf(session),
      folder: typeof cwd === 'string' && cwd.length > 0 ? basename(cwd) : '',
      cwd: typeof cwd === 'string' ? cwd : '',
    }
  }

  /**
   * Текущий режим песочницы чата: левая часть `workspace-write → danger-full-access`.
   * Сервис необязательный; без него строка режима покажет только целевой режим.
   *
   * @param {{ session?: unknown } | undefined} agent
   * @returns {string}
   */
  const currentModeOf = (agent) => {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy', false) : undefined
      if (service === undefined || service === null || agent?.session === undefined) return ''
      const policy = service.resolve?.({ session: agent.session })
      return typeof policy?.mode === 'string' ? policy.mode : ''
    } catch {
      return ''
    }
  }

  /**
   * Вложенный агент карточку не поднимает: у его сессии есть родитель. Вопросы
   * и подтверждения и так приходят от живого корневого агента, фильтр — страховка.
   *
   * @param {{ session?: { header?: { parentSession?: unknown } } } | undefined} agent
   * @returns {boolean}
   */
  const isSubagent = (agent) => agent?.session?.header?.parentSession !== undefined

  /** @param {unknown} request */
  const questionsOf = (request) => {
    const questions = /** @type {{ questions?: unknown }} */ (request)?.questions
    return Array.isArray(questions) ? questions : []
  }

  /** @type {Map<string, string>} */
  const previousStatus = new Map()

  const disposeStatus = ctx.on('agent/status', (payload) => {
    const agent = payload?.agent
    const status = payload?.status
    if (agent === undefined || agent === null || typeof status !== 'string') {
      trace(`agent/status ignored: agent=${agent === undefined ? 'undefined' : typeof agent} status=${String(status)}`)
      return
    }

    const agentId = String(agent.id ?? agent.session?.id ?? '')
    if (agentId.length === 0) return

    const previous = previousStatus.get(agentId)
    previousStatus.set(agentId, status)
    trace(
      `agent/status agent=${agentId} status=${status} previous=${String(previous)} ` +
        `parent=${String(agent.session?.header?.parentSession)}`,
    )

    if (status !== 'idle') return
    // Первый увиденный статус — это либо старт приложения, либо подключение
    // к уже работающему агенту. Сигнал на него не подаём.
    if (previous === undefined || previous === 'idle') return
    // Субагент: у его сессии есть родитель.
    if (agent.session?.header?.parentSession !== undefined) return

    const reason = `agent ${agentId} finished a turn`
    notifier.play('turn', reason)
    const label = chatLabel(agent)
    notifier.toast(
      'turn',
      buildToastContent({ title: toastConfig.title, sessionTitle: label.sessionTitle, folder: label.folder }),
      reason,
    )
  })

  // Кэш аргументов инструментов: `tool/call` приходит до запроса подтверждения,
  // а сам запрос аргументов не несёт. Без этого кэша карточка knows только
  // имя инструмента и причину.
  const disposeEvent = ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'tool/call') return
      const data = event.data
      if (data === undefined || data === null) return
      calls.remember(session?.id, data.callId, data.name, data.arguments, session?.header?.cwd)
    } catch (error) {
      trace(`session/event observer threw: ${String(error)}`)
    }
  })

  // Наблюдатель waterfall: звук не должен ломать цепочку ответчиков, поэтому
  // любая ошибка гасится, а next() вызывается всегда.
  //
  // prepend обязателен: waterfall останавливается на первом слушателе, который
  // не вызвал next(), а ответчик вопроса (UI-карточка) именно так и поступает.
  // Без prepend наш обработчик стоял бы последним и не получил бы событие.

  const disposeQuestion = ctx.on(
    'user-questions/request',
    (request, next) => {
      const reason = 'agent asked a question'
      try {
        notifier.play('question', reason)
        const agent = request?.agent
        if (!isSubagent(agent)) {
          const label = chatLabel(agent)
          const card = buildQuestionCard({
            questions: questionsOf(request),
            sessionTitle: label.sessionTitle,
            title: toastConfig.title,
            appName: toastConfig.displayName,
            language,
            detailLength: toastConfig.detailLength,
            showOptions: toastConfig.showOptions,
          })
          trace(
            `question card: title=${JSON.stringify(card.title)} detail=${JSON.stringify(card.detail)} ` +
              `options=${JSON.stringify(card.detail2)}`,
          )
          notifier.toast('question', card, reason, { callId: request?.wait?.callId })
        } else {
          trace('question card skipped: subagent session')
        }
      } catch (error) {
        ctx.logger?.warn?.(`[agent-informator] question observer failed: ${String(error)}`)
        trace(`question observer threw: ${String(error)}`)
      }
      return typeof next === 'function' ? next() : undefined
    },
    { prepend: true },
  )

  const disposeApproval = ctx.on(
    'approval/request',
    (request, next) => {
      const reason = 'agent requested approval'
      try {
        notifier.play('question', reason)
        const agent = request?.agent
        if (!isSubagent(agent)) {
          const label = chatLabel(agent)
          const sessionId = agent?.session?.id
          const callId = request?.callId
          const cached = calls.lookup(sessionId, callId)
          const card = buildApprovalCard({
            toolName: request?.toolName,
            reason: request?.reason,
            displayReason: request?.displayReason,
            target: cached,
            cwd: label.cwd,
            currentMode: currentModeOf(agent),
            sessionTitle: label.sessionTitle,
            title: toastConfig.title,
            appName: toastConfig.displayName,
            language,
          })
          const show = shouldShowApproval(toastConfig.onApproval, card)
          trace(
            `approval card: tool=${JSON.stringify(request?.toolName)} escalation=${card.escalation} ` +
              `mode=${card.mode} relation=${card.relation} callId=${String(callId)} ` +
              `cached=${cached === undefined ? 'no' : JSON.stringify(cached.text)} show=${show}`,
          )
          if (show) {
            notifier.toast('approval', card, reason, { callId })
          } else {
            trace('approval card skipped: target is inside the workspace and no escalation')
          }
        } else {
          trace('approval card skipped: subagent session')
        }
      } catch (error) {
        ctx.logger?.warn?.(`[agent-informator] approval observer failed: ${String(error)}`)
        trace(`approval observer threw: ${String(error)}`)
      }
      return typeof next === 'function' ? next() : undefined
    },
    { prepend: true },
  )

  const disposeSession = ctx.on('session/disposed', (session) => {
    const sessionId = session?.id
    if (sessionId !== undefined) {
      previousStatus.delete(String(sessionId))
      calls.forget(sessionId)
    }
  })

  return () => {
    trace('dispose')
    disposeStatus?.()
    disposeQuestion?.()
    disposeApproval?.()
    disposeEvent?.()
    disposeSession?.()
    previousStatus.clear()
  }
}

export const inject = []
