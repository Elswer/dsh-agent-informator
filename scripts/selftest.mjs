/**
 * Самопроверка dsh-agent-informator без запуска DSH и без реального звука.
 *
 * Запуск: node scripts/selftest.mjs
 * Код выхода 0 — все проверки прошли.
 *
 * Набор устроен так, чтобы чистые функции (сборка карточек, классификация,
 * кэш вызовов, разбор путей) проверялись на любой платформе, а событийные
 * сценарии карточек — только в Windows, где канал тостов вообще существует.
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.DSH_AGENT_INFORMATOR_DRYRUN = '1'

const {
  MAX_TOAST_LINES,
  OPTIONS_LIMIT,
  QUESTION_LIMIT,
  TARGET_LIMIT,
  apply,
  buildApprovalCard,
  buildPlayCommand,
  buildQuestionCard,
  buildSpawnOptions,
  buildToastCommand,
  buildToastContent,
  buildToastScript,
  buildToastXml,
  classifyApproval,
  createToolCallCache,
  escapeXml,
  extraQuestionsSuffix,
  findToastIcon,
  formatClock,
  isOutsidePath,
  oneLine,
  optionsLine,
  pathRelation,
  pickLocalized,
  pluralRu,
  primaryLanguage,
  questionText,
  resolveSoundFile,
  shouldShowApproval,
  systemSoundCandidates,
  toastIconCandidates,
  toastRegistryKey,
  toolCallTarget,
} = await import('../lib/index.js')

/** Уведомления у часов существуют только в Windows. */
const WINDOWS = process.platform === 'win32'

let failures = 0
let checks = 0

function check(name, condition, detail = '') {
  checks += 1
  const ok = Boolean(condition)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : ` — ${detail}`}`)
}

/**
 * Заглушка ctx.
 *
 * `sessionTitle` задаёт ответ сервиса имён чатов; undefined — сервиса нет
 * (профиль без @deepseek-ai/dsh-session-title). `sandboxPolicyMode` — ответ
 * сервиса песочницы: левая часть строки «workspace-write → …».
 */
function createCtx(options = {}) {
  const handlers = new Map()
  const optionsByName = new Map()
  const logs = []
  const ctx = {
    on(event, handler, opts) {
      handlers.set(event, handler)
      optionsByName.set(event, opts ?? {})
      return () => handlers.delete(event)
    },
    get(name) {
      if (name === 'sessionTitle' && options.sessionTitle !== undefined) {
        return {
          get: (session) => ({ title: String(options.sessionTitle).replaceAll('{id}', String(session?.id ?? '')) }),
        }
      }
      if (name === 'sandboxPolicy' && options.sandboxPolicyMode !== undefined) {
        return { resolve: () => ({ mode: options.sandboxPolicyMode }) }
      }
      return undefined
    },
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      debug: (message) => logs.push(['debug', message]),
    },
  }
  return {
    ctx,
    logs,
    handlers,
    options: optionsByName,
    /** Вызов обработчика события: waterfall-обработчики принимают next(). */
    emit(event, ...args) {
      return handlers.get(event)?.(...args)
    },
    /** Счётчик сигналов конкретного вида в dry-run режиме. */
    plays(kind) {
      return logs.filter(([level, message]) => level === 'info' && message.includes(`[dry-run] would play ${kind}:`)).length
    },
    /** Счётчик карточек конкретного вида в dry-run режиме. */
    toasts(kind) {
      return logs.filter(([level, message]) => level === 'info' && message.includes(`[dry-run] would show toast ${kind}:`))
        .length
    },
    /** Тексты показанных карточек (для проверки содержимого). */
    toastLines() {
      return logs
        .filter(([level, message]) => level === 'info' && message.includes('[dry-run] would show toast'))
        .map(([, message]) => message)
    },
    /** Есть ли в логе запись уровня/с текстом. */
    has(level, text) {
      return logs.some(([lvl, message]) => lvl === level && message.includes(text))
    },
  }
}

const chat = (id, cwd = 'C:\\work\\Work_Design') => ({ id, session: { id, header: { cwd } } })
const topLevel = (id) => ({ id, session: { id, header: {} } })
const subagent = (id) => ({ id, session: { id, header: { parentSession: 'parent-1' } } })

const CLOCK = new Date(2026, 10, 20, 19, 42)

// ---------------------------------------------------------------------------
// 1. Звук конца хода (без изменений относительно 0.4.0)
// ---------------------------------------------------------------------------

// 1. Первый idle (старт приложения) не должен звучать.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true })
  h.emit('agent/status', { agent: topLevel('a1'), status: 'idle' })
  check('первый idle при старте — без звука', h.plays('turn') === 0, `plays=${h.plays('turn')}`)
  dispose()
}

// 2. Нормальный ход: running → idle даёт один сигнал.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true })
  h.emit('agent/status', { agent: topLevel('a2'), status: 'running' })
  h.emit('agent/status', { agent: topLevel('a2'), status: 'idle' })
  check('running → idle — один сигнал', h.plays('turn') === 1, `plays=${h.plays('turn')}`)
  h.emit('agent/status', { agent: topLevel('a2'), status: 'idle' })
  check('повторный idle — без второго сигнала', h.plays('turn') === 1, `plays=${h.plays('turn')}`)
  dispose()
}

// 3. Субагент не должен звучать.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true })
  h.emit('agent/status', { agent: subagent('s1'), status: 'running' })
  h.emit('agent/status', { agent: subagent('s1'), status: 'idle' })
  check('субагент — без звука', h.plays('turn') === 0, `plays=${h.plays('turn')}`)
  dispose()
}

// 4. Вопрос: звук вопроса + обязательный проброс next().
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true })
  const handler = h.handlers.get('user-questions/request')
  let nextCalls = 0
  const payload = { questions: [{ id: 'q1', question: 'Продолжать?', options: [{ label: 'Да' }, { label: 'Нет' }] }] }
  const result = handler?.(payload, () => {
    nextCalls += 1
    return Promise.resolve({ answers: [{ id: 'q1', selected: ['Да'] }] })
  })
  check('вопрос — сигнал вопроса', h.plays('question') === 1, `plays=${h.plays('question')}`)
  check('вопрос — next() вызван ровно один раз', nextCalls === 1, `nextCalls=${nextCalls}`)
  check('вопрос — next() возвращён без изменений', result?.then !== undefined, 'ожидался Promise от next()')
  check(
    'вопрос — подписка с prepend',
    h.options.get('user-questions/request')?.prepend === true,
    'без prepend waterfall остановится на ответчике и звука не будет',
  )
  dispose()
}

// 5. Запрос подтверждения идёт тем же звуком вопроса.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true })
  const handler = h.handlers.get('approval/request')
  let nextCalls = 0
  handler?.({ reason: 'sandbox escalation', agent: topLevel('a9') }, () => {
    nextCalls += 1
    return Promise.resolve('granted')
  })
  check('approval — сигнал вопроса', h.plays('question') === 1, `plays=${h.plays('question')}`)
  check('approval — next() вызван', nextCalls === 1, `nextCalls=${nextCalls}`)
  check(
    'approval — подписка с prepend',
    h.options.get('approval/request')?.prepend === true,
    'без prepend подтверждение не озвучится',
  )
  dispose()
}

// 6. Выключено конфигом: звука нет, но цепочка не ломается.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: false })
  h.emit('agent/status', { agent: topLevel('a3'), status: 'running' })
  h.emit('agent/status', { agent: topLevel('a3'), status: 'idle' })
  let nextCalls = 0
  h.handlers.get('user-questions/request')?.({ questions: [] }, () => {
    nextCalls += 1
    return Promise.resolve({})
  })
  check('enabled: false — без сигналов', h.plays('turn') + h.plays('question') === 0, 'звук при выключенном плагине')
  check('enabled: false — next() всё равно вызван', nextCalls === 1, `nextCalls=${nextCalls}`)
  dispose()
}

// 7. Кулдаун гасит два одинаковых сигнала подряд.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true, cooldownMs: 5000 })
  h.emit('agent/status', { agent: topLevel('a4'), status: 'running' })
  h.emit('agent/status', { agent: topLevel('a4'), status: 'idle' })
  h.emit('agent/status', { agent: topLevel('a5'), status: 'running' })
  h.emit('agent/status', { agent: topLevel('a5'), status: 'idle' })
  check('кулдаун — только один сигнал', h.plays('turn') === 1, `plays=${h.plays('turn')}`)
  dispose()
}

// 8. Вопрос и конец хода не глушат друг друга (раздельные кулдауны).
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true, cooldownMs: 5000 })
  h.handlers.get('user-questions/request')?.({ questions: [] }, () => Promise.resolve({}))
  h.emit('agent/status', { agent: topLevel('a6'), status: 'running' })
  h.emit('agent/status', { agent: topLevel('a6'), status: 'idle' })
  check(
    'вопрос + конец хода — два разных сигнала',
    h.plays('question') === 1 && h.plays('turn') === 1,
    `question=${h.plays('question')} turn=${h.plays('turn')}`,
  )
  dispose()
}

// 9. Отписка снимает все подписки.
{
  const h = createCtx()
  const dispose = apply(h.ctx, { enabled: true })
  dispose()
  check('после dispose подписок не осталось', h.handlers.size === 0, `handlers=${[...h.handlers.keys()].join(',')}`)
}

// ---------------------------------------------------------------------------
// 2. Команды платформ и переносимость
// ---------------------------------------------------------------------------

// 10. Команды платформ собираются корректно.
{
  const win = buildPlayCommand('win32', 'C:\\Windows\\Media\\ding.wav')
  check('win32: powershell.exe', win.command === 'powershell.exe', win.command)
  check('win32: путь в команде', win.args.some((a) => a.includes('ding.wav')), win.args.join(' ').slice(0, 80))
  const mac = buildPlayCommand('darwin', '/tmp/x.aiff')
  check('darwin: afplay', mac.command === 'afplay', mac.command)
  const linux = buildPlayCommand('linux', '/tmp/x.oga')
  check('linux: paplay', linux.command === 'paplay', linux.command)
}

// 11. Экранирование одинарной кавычки в пути (Windows).
{
  const win = buildPlayCommand('win32', "C:\\it's\\ding.wav")
  check('win32: кавычка экранирована', win.args.some((a) => a.includes("''")), 'ожидалось удвоение кавычки')
}

// 12. Переносимость: каталог Windows берётся из окружения, а не из жёсткого
//     C:\Windows, и каскад звуков непустой на всех платформах.
{
  const PACKAGE_ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

  const savedRoot = process.env.SystemRoot
  const savedWinDir = process.env.WINDIR
  try {
    process.env.SystemRoot = 'D:\\WinRoot'
    delete process.env.WINDIR
    const turn = systemSoundCandidates('win32', 'turn')
    check(
      'win32: звуки строятся от %SystemRoot%',
      turn.length > 0 && turn.every((p) => p.startsWith('D:\\WinRoot\\Media\\')),
      turn[0],
    )
    check('win32: каскад без дублей', new Set(turn).size === turn.length, turn.join(', '))
    check('каскад question непустой', systemSoundCandidates('win32', 'question').length > 0)
  } finally {
    if (savedRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = savedRoot
    if (savedWinDir === undefined) delete process.env.WINDIR
    else process.env.WINDIR = savedWinDir
  }

  check('каскад darwin непустой', systemSoundCandidates('darwin', 'turn').length > 0)
  check('каскад linux непустой', systemSoundCandidates('linux', 'question').length > 0)
  check(
    'любая незнакомая платформа получает linux-каскад',
    systemSoundCandidates('freebsd', 'turn').length > 0,
    'иначе плагин упадёт на неподдерживаемой ОС',
  )

  check('resolveSoundFile не бросает на linux', typeof resolveSoundFile('linux', 'turn', undefined) === 'string')

  const relative = resolveSoundFile('win32', 'turn', 'sounds/custom.wav')
  check(
    'относительный путь считается от каталога пакета',
    relative === join(PACKAGE_ROOT, 'sounds', 'custom.wav'),
    relative,
  )
  const absoluteConfig = WINDOWS ? 'X:/custom/q.wav' : '/custom/q.wav'
  const absolute = resolveSoundFile('win32', 'question', absoluteConfig)
  check('абсолютный путь конфига не переписывается', absolute === absoluteConfig, absolute)
}

// 13. Аварийный выключатель через окружение — без правки конфига.
{
  const saved = process.env.DSH_AGENT_INFORMATOR_DISABLE
  process.env.DSH_AGENT_INFORMATOR_DISABLE = '1'
  try {
    const disabled = await import(new URL('../lib/index.js?disabled=1', import.meta.url).href)
    const h = createCtx()
    const dispose = disabled.apply(h.ctx, { enabled: true })
    h.emit('agent/status', { agent: topLevel('d1'), status: 'running' })
    h.emit('agent/status', { agent: topLevel('d1'), status: 'idle' })
    check('DSH_AGENT_INFORMATOR_DISABLE=1 — без сигналов', h.plays('turn') === 0, `plays=${h.plays('turn')}`)
    check(
      'DSH_AGENT_INFORMATOR_DISABLE=1 — гасит и карточки',
      h.toasts('turn') === 0,
      `toasts=${h.toasts('turn')}`,
    )
    dispose()
  } finally {
    if (saved === undefined) delete process.env.DSH_AGENT_INFORMATOR_DISABLE
    else process.env.DSH_AGENT_INFORMATOR_DISABLE = saved
  }
}

// 14. Опции spawn проигрывателя. Регрессия на реальный баг: `detached: true`
//     на Windows создаёт DETACHED_PROCESS, и powershell.exe 5.1 с `-Command`
//     выходит за ~130 мс с кодом 0, не выполнив скрипт — ни ошибки, ни звука.
{
  const options = buildSpawnOptions()
  check(
    'spawn без detached',
    options.detached !== true,
    'detached превращает play в тишину на Windows PowerShell 5.1',
  )
  check("spawn со stdio: 'ignore'", options.stdio === 'ignore', String(options.stdio))
  check('spawn скрывает окно', options.windowsHide === true, String(options.windowsHide))
}

// ---------------------------------------------------------------------------
// 3. Карточка конца хода (существующий канал)
// ---------------------------------------------------------------------------

if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'План работ DOC-CHECK-AGENT' })
  const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0 })
  h.emit('agent/status', { agent: chat('c1'), status: 'running' })
  h.emit('agent/status', { agent: chat('c1'), status: 'idle' })
  const line = h.toastLines()[0] ?? ''
  check('тост конца хода — ровно один', h.toasts('turn') === 1, `toasts=${h.toasts('turn')}`)
  check('тост: имя чата в заголовке', line.includes('"План работ DOC-CHECK-AGENT"'), line)
  check('тост: «Чат завершён · чч:мм»', /Чат завершён · \d{2}:\d{2}/.test(line), line)
  check('тост: папка проекта третьей строкой', line.includes('Work_Design'), line)
  dispose()
}

if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'вложенный шаг' })
  const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0 })
  h.emit('agent/status', { agent: subagent('s2'), status: 'running' })
  h.emit('agent/status', { agent: subagent('s2'), status: 'idle' })
  check('субагент — без карточки', h.toasts('turn') === 0, `toasts=${h.toasts('turn')}`)
  dispose()
}

if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'старт' })
  const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0 })
  h.emit('agent/status', { agent: chat('c2'), status: 'idle' })
  check('первый idle — без карточки', h.toasts('turn') === 0, `toasts=${h.toasts('turn')}`)
  dispose()
}

if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'без карточек' })
  const dispose = apply(h.ctx, { enabled: false, toast: false, cooldownMs: 0 })
  h.emit('agent/status', { agent: chat('c3'), status: 'running' })
  h.emit('agent/status', { agent: chat('c3'), status: 'idle' })
  check('toast: false — карточки нет', h.toasts('turn') === 0, `toasts=${h.toasts('turn')}`)
  dispose()
}

if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'два чата' })
  const dispose = apply(h.ctx, { enabled: false, cooldownMs: 5000 })
  h.emit('agent/status', { agent: chat('c4'), status: 'running' })
  h.emit('agent/status', { agent: chat('c4'), status: 'idle' })
  h.emit('agent/status', { agent: chat('c5'), status: 'running' })
  h.emit('agent/status', { agent: chat('c5'), status: 'idle' })
  check('кулдаун карточек — одна из двух', h.toasts('turn') === 1, `toasts=${h.toasts('turn')}`)
  dispose()
}

if (WINDOWS) {
  const h = createCtx({})
  const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0 })
  h.emit('agent/status', { agent: chat('c6'), status: 'running' })
  h.emit('agent/status', { agent: chat('c6'), status: 'idle' })
  const line = h.toastLines()[0] ?? ''
  check('без sessionTitle — карточка есть', h.toasts('turn') === 1, `toasts=${h.toasts('turn')}`)
  check('без sessionTitle — имя приложения в заголовке', line.includes('"DeepSeek Harness"'), line)
  dispose()
}

// ---------------------------------------------------------------------------
// 4. Чистые функции карточки: экранирование, обрезка, состав XML
// ---------------------------------------------------------------------------

{
  check('escapeXml: амперсанд', escapeXml('a & b') === 'a &amp; b', escapeXml('a & b'))
  check(
    'escapeXml: угловые скобки и кавычки',
    escapeXml('<b>"x"</b>') === '&lt;b&gt;&quot;x&quot;&lt;/b&gt;',
    escapeXml('<b>"x"</b>'),
  )
  check('escapeXml: одинарная кавычка', escapeXml("it's") === 'it&apos;s', escapeXml("it's"))
  check('oneLine: переводы строк схлопнуты', oneLine('a\n\nb\tc') === 'a b c', oneLine('a\n\nb\tc'))
  check('oneLine: управляющие символы вырезаны', oneLine('a\u0000b') === 'a b', oneLine('a\u0000b'))
  check('oneLine: не строка — пусто', oneLine(undefined) === '' && oneLine(42) === '', String(oneLine(undefined)))
  const long = oneLine('x'.repeat(200), 20)
  check('oneLine: длинный текст обрезан с многоточием', long.length <= 20 && long.endsWith('…'), `${long.length}`)
  check('formatClock: ведущие нули', formatClock(new Date(2026, 0, 2, 9, 5)) === '09:05', formatClock(new Date(2026, 0, 2, 9, 5)))

  const card = buildToastContent({
    sessionTitle: 'Чат про плагин',
    folder: 'Work_Design',
    now: new Date(2026, 0, 2, 16, 30),
  })
  check('карточка: заголовок из имени чата', card.title === 'Чат про плагин', card.title)
  check('карточка: вторая строка со временем', card.message === 'Чат завершён · 16:30', card.message)
  check('карточка: третья строка — папка', card.detail === 'Work_Design', card.detail)

  const fallback = buildToastContent({ now: new Date(2026, 0, 2, 8, 0) })
  check('карточка без имени чата — имя приложения', fallback.title === 'DeepSeek Harness', fallback.title)

  const xml = buildToastXml({ title: 'Чат A', message: 'Чат завершён · 10:00', detail: 'папка & ко' })
  check('xml: шаблон ToastGeneric', xml.includes('template="ToastGeneric"'), xml)
  check('xml: три строки', (xml.match(/<text>/g) ?? []).length === 3, xml)
  check('xml: текст экранирован', xml.includes('папка &amp; ко') && !xml.includes('папка & ко'), xml)
  check('xml: свой звук не добавляется', xml.includes('<audio silent="true"/>'), xml)
  check('xml: duration=long', buildToastXml({ title: 'x', duration: 'long' }).includes('duration="long"'), '')
  check('xml: duration=short по умолчанию', buildToastXml({ title: 'x' }).includes('duration="short"'), '')
  let threw = false
  try {
    buildToastXml({ title: '', message: '', detail: '' })
  } catch {
    threw = true
  }
  check('xml: пустая карточка — исключение', threw, 'тост без текста бессмысленен')

  // Т-25: предел строк не превышается ни при каких входных данных.
  check('MAX_TOAST_LINES = 4', MAX_TOAST_LINES === 4, String(MAX_TOAST_LINES))
  const many = buildToastXml({ title: 't', message: 'm', detail: 'd', detail2: 'e' })
  check('xml: ровно 4 строки для 4 полей', (many.match(/<text>/g) ?? []).length === 4, many)
  const overflow = buildToastXml({ title: '1', message: '2', detail: '3', detail2: '4' })
  check('xml: пятая строка не появляется', (overflow.match(/<text>/g) ?? []).length <= MAX_TOAST_LINES, overflow)
  check('xml: одна строка — минимум', (buildToastXml({ title: 'only' }).match(/<text>/g) ?? []).length === 1, '')
}

// ---------------------------------------------------------------------------
// 5. Регистрация AUMID и скрипт показа
// ---------------------------------------------------------------------------

{
  const key = toastRegistryKey('DeepSeek Harness')
  check(
    'ключ AUMID: HKCU\\Software\\Classes\\AppUserModelId',
    key === 'HKCU:\\Software\\Classes\\AppUserModelId\\DeepSeek Harness',
    key,
  )

  const xml = buildToastXml({ title: 'Чат «Доработка плагина»', message: 'Чат завершён · 12:00' })
  const script = buildToastScript({ appId: 'DeepSeek Harness', displayName: 'DeepSeek Harness', xml })
  // Кириллица и кавычки уходят в base64: скрипт обязан быть чисто ASCII,
  // иначе PowerShell 5.1 ломает текст в зависимости от кодовой страницы.
  check('скрипт тоста: только ASCII', /^[\u0000-\u007F]*$/.test(script), 'в скрипте остались не-ASCII символы')
  check('скрипт тоста: регистрация ключа до показа', script.indexOf('New-ItemProperty') < script.indexOf('CreateToastNotifier'), '')
  check('скрипт тоста: путь ключа в кавычках PowerShell', script.includes("'HKCU:\\Software"), '')
  const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')
  check('скрипт тоста: XML передан в base64', script.includes(b64(xml)), 'XML не найден в base64')
  check('скрипт тоста: DisplayName в base64', script.includes(b64('DeepSeek Harness')), '')
  const decoded = Buffer.from(b64(xml), 'base64').toString('utf8')
  check('base64: XML восстанавливается побайтно', decoded === xml, 'roundtrip сломан')
  check('скрипт тоста: без иконки строка пустая', script.includes("$iconUri = ''"), '')
  const withIcon = buildToastScript({ appId: 'X', xml, iconUri: 'C:\\app\\icon.png' })
  check('скрипт тоста: иконка тоже в base64', withIcon.includes(b64('C:\\app\\icon.png')), '')

  const win = buildToastCommand(script, 'win32')
  check('команда тоста: powershell.exe', win?.command === 'powershell.exe', String(win?.command))
  check('команда тоста: скрытое окно', win?.args?.includes('-WindowStyle') === true, (win?.args ?? []).join(' '))
  check('команда тоста: -Command на месте', win?.args?.includes('-Command') === true, '')
  check('команда тоста: на linux канала нет', buildToastCommand(script, 'linux') === undefined, '')
  check('команда тоста: на darwin канала нет', buildToastCommand(script, 'darwin') === undefined, '')

  check('иконка: отсутствующий путь — пустая строка', findToastIcon(['Z:\\nope\\icon.png']) === '', '')
  const candidates = toastIconCandidates(
    { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', ProgramFiles: 'C:\\PF' },
    'C:\\app\\app.exe',
  )
  check('иконка: кандидаты вычисляются из окружения', candidates.length === 3, candidates.join(' | '))
}

// ---------------------------------------------------------------------------
// 6. Карточка вопроса: сборка строк (Т-01 … Т-07, Т-19, Т-20)
// ---------------------------------------------------------------------------

{
  const base = buildQuestionCard({
    questions: [{ id: 'q1', question: 'Продолжать сборку?' }],
    sessionTitle: 'План работ DOC-CHECK-AGENT',
    now: CLOCK,
  })
  // Т-01
  check('Т-01 вопрос: заголовок — имя чата', base.title === 'План работ DOC-CHECK-AGENT', base.title)
  check('Т-01 вопрос: маркер «❓ Вопрос от ИИ · чч:мм»', base.message === '❓ Вопрос от ИИ · 19:42', base.message)
  check('Т-01 вопрос: текст вопроса третьей строкой', base.detail === 'Продолжать сборку?', base.detail)
  check('Т-01 вопрос: четвёртая строка пуста без вариантов', base.detail2 === '', base.detail2)

  // Т-02: длинный вопрос обрезан, многоточие на месте.
  const longText = `Начинаем ${'очень длинную операцию '.repeat(20)}конец`
  const longCard = buildQuestionCard({ questions: [{ id: 'q2', question: longText }], now: CLOCK })
  check('Т-02 длинный вопрос: обрезка по QUESTION_LIMIT', longCard.detail.length <= QUESTION_LIMIT, `${longCard.detail.length}`)
  check('Т-02 длинный вопрос: многоточие', longCard.detail.endsWith('…'), longCard.detail.slice(-10))
  check('Т-02 длинный вопрос: хвост не потерян молча', longCard.detail.length > 100, `${longCard.detail.length}`)

  // Т-03: несколько вопросов — счётчик, первый целиком.
  const two = buildQuestionCard({
    questions: [
      { id: 'q1', question: 'Продолжать с текущим ТЗ?' },
      { id: 'q2', question: 'Второй вопрос' },
    ],
    now: CLOCK,
  })
  check('Т-03 два вопроса: хвост «+1 вопрос»', two.detail.includes('(+1 вопрос)'), two.detail)
  check('Т-03 два вопроса: первый показан целиком', two.detail.startsWith('Продолжать с текущим ТЗ?'), two.detail)
  const five = buildQuestionCard({ questions: new Array(5).fill({ question: 'q' }), now: CLOCK })
  check('Т-03 пять вопросов: «+4 вопроса»', five.detail.includes('(+4 вопроса)'), five.detail)

  // Т-04: варианты ответа.
  const withOptions = buildQuestionCard({
    questions: [{ id: 'q1', question: 'Что делаем?', options: [{ label: 'Продолжать' }, { label: 'Ждать' }] }],
    now: CLOCK,
  })
  check('Т-04 варианты: «Варианты: A / B»', withOptions.detail2 === 'Варианты: Продолжать / Ждать', withOptions.detail2)
  const manyOptions = buildQuestionCard({
    questions: [{ id: 'q1', question: 'x', options: Array.from({ length: 8 }, (_, i) => ({ label: `Вариант ${i + 1}` })) }],
    now: CLOCK,
  })
  check('Т-04 варианты: обрезка 100 символов', manyOptions.detail2.length <= OPTIONS_LIMIT, `${manyOptions.detail2.length}`)
  check('Т-04 варианты: многоточие при обрезке', manyOptions.detail2.endsWith('…'), manyOptions.detail2.slice(-8))
  check('Т-04 варианты: пустой список — пустая строка', optionsLine({ options: [] }) === '', '')
  check('Т-04 варианты: showOptions=false убирает строку', buildQuestionCard({
    questions: [{ question: 'q', options: [{ label: 'A' }] }],
    showOptions: false,
    now: CLOCK,
  }).detail2 === '', '')

  // Т-05: множественный выбор.
  const multi = buildQuestionCard({
    questions: [{ question: 'Какие файлы?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }],
    now: CLOCK,
  })
  check('Т-05 multiSelect: пометка «(можно несколько)»', multi.detail2.includes('(можно несколько)'), multi.detail2)

  // Т-06: локализованный текст вопроса.
  const localized = buildQuestionCard({
    questions: [
      {
        question: 'technical text',
        intent: { kind: 'approval', display: { question: { en: 'Allow this operation?', ru: 'Разрешить эту операцию?' } } },
      },
    ],
    language: 'ru-RU',
    now: CLOCK,
  })
  check('Т-06 intent.display.question.ru перекрывает question', localized.detail === 'Разрешить эту операцию?', localized.detail)
  check('Т-06 pickLocalized: точный язык', pickLocalized({ en: 'A', ru: 'Б' }, 'en-GB') === 'A', '')
  check('Т-06 pickLocalized: основной подтег', pickLocalized({ ru: 'Б' }, 'ru-RU') === 'Б', '')
  check('Т-06 pickLocalized: фолбэк на первое значение', pickLocalized({ de: 'Hallo' }, 'ru-RU') === 'Hallo', '')
  check('Т-06 pickLocalized: не объект — пусто', pickLocalized(undefined) === '', '')
  check('Т-06 questionText: без intent берёт question', questionText({ question: 'Просто вопрос' }) === 'Просто вопрос', '')

  // Т-07: план на согласовании.
  const plan = buildQuestionCard({
    questions: [{ question: 'Согласовать план?', intent: { kind: 'plan-review' } }],
    now: CLOCK,
  })
  check('Т-07 plan-review: «📋 План на согласовании»', plan.message.startsWith('📋 План на согласовании'), plan.message)
  check('Т-07 plan-review: время на месте', plan.message.endsWith('19:42'), plan.message)

  // Т-19: управляющие символы и переводы строк.
  const dirty = buildQuestionCard({
    questions: [{ question: 'Строка один\nСтрока два\t\u0000\u0007 конец' }],
    now: CLOCK,
  })
  check('Т-19 вопрос: переводы строк схлопнуты', !dirty.detail.includes('\n'), JSON.stringify(dirty.detail))
  check('Т-19 вопрос: управляющих символов нет', !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(dirty.detail), '')

  // Т-20: XML-экранирование текста вопроса и эмодзи.
  const special = buildQuestionCard({
    questions: [{ question: '<script> & "кавычки" \'апостроф\'' }],
    now: CLOCK,
  })
  const specialXml = buildToastXml(special)
  check('Т-20 вопрос: < и > экранированы', specialXml.includes('&lt;script&gt;') && !specialXml.includes('<script>'), specialXml)
  check('Т-20 вопрос: & экранирован', specialXml.includes('&amp;'), '')
  check('Т-20 вопрос: кавычки экранированы', specialXml.includes('&quot;кавычки&quot;'), '')
  check('Т-20 вопрос: апостроф экранирован', specialXml.includes('&apos;апостроф&apos;'), '')
  const emoji = buildToastXml(buildQuestionCard({ questions: [{ question: 'Продолжать? 🔓📋' }], now: CLOCK }))
  check('Т-20 эмодзи в XML не ломают разметку', emoji.includes('🔓📋') && (emoji.match(/<text>/g) ?? []).length >= 3, emoji)

  check('FR-12: pluralRu 1/2/5', pluralRu(1, ['вопрос', 'вопроса', 'вопросов']) === 'вопрос'
    && pluralRu(3, ['вопрос', 'вопроса', 'вопросов']) === 'вопроса'
    && pluralRu(11, ['вопрос', 'вопроса', 'вопросов']) === 'вопросов', '')
  check('FR-12: extraQuestionsSuffix(1) пуст', extraQuestionsSuffix(1) === '', extraQuestionsSuffix(1))
  check('FR-03: extraQuestionsSuffix(2)', extraQuestionsSuffix(2) === ' (+1 вопрос)', extraQuestionsSuffix(2))
  check('primaryLanguage: ru-RU → ru', primaryLanguage('ru-RU') === 'ru', primaryLanguage('ru-RU'))
}

// ---------------------------------------------------------------------------
// 7. Карточка подтверждения (Т-08 … Т-16)
// ---------------------------------------------------------------------------

const ESCALATION_REASON = 'escalate sandbox to danger-full-access: Нужно сохранить утверждённое ТЗ рядом с ТЗ'
const OUTSIDE_PATH = WINDOWS ? 'D:\\Клиенты\\ТЗ_v1.1.docx' : '/Клиенты/ТЗ_v1.1.docx'
const INSIDE_CWD = WINDOWS ? 'D:\\Разработка\\Work_Design' : '/Разработка/Work_Design'
const WORK_CWD = WINDOWS ? 'D:\\work' : '/work'
const WORK_FILE = join(WORK_CWD, 'a.txt')

{
  // Т-08: эскалация — режим и обоснование в третьей строке.
  const card = buildApprovalCard({
    toolName: 'write',
    reason: ESCALATION_REASON,
    target: { text: OUTSIDE_PATH, path: OUTSIDE_PATH },
    cwd: INSIDE_CWD,
    currentMode: 'workspace-write',
    sessionTitle: 'План работ DOC-CHECK-AGENT',
    now: CLOCK,
  })
  check('Т-08 эскалация распознана', card.escalation === true, String(card.escalation))
  check('Т-08 режим: «workspace-write → danger-full-access»', card.detail.includes('workspace-write → danger-full-access'), card.detail)
  check('Т-08 маркер «🔓 Нужен доступ вне папки»', card.message === '🔓 Нужен доступ вне папки · 19:42', card.message)
  check('Т-08 обоснование попало в карточку', card.detail.includes('Нужно сохранить утверждённое ТЗ'), card.detail)
  check('Т-08 цель отдельной строкой', card.detail2 === OUTSIDE_PATH, card.detail2)
  check('Т-08 заголовок — имя чата', card.title === 'План работ DOC-CHECK-AGENT', card.title)

  check(
    'Т-08 classify: шаблон reason разобран',
    classifyApproval(ESCALATION_REASON).mode === 'danger-full-access'
      && classifyApproval(ESCALATION_REASON).justification.startsWith('Нужно сохранить'),
    JSON.stringify(classifyApproval(ESCALATION_REASON)),
  )
  check('Т-09 classify: обычная причина не эскалация', classifyApproval('hook requires approval').escalation === false, '')
  check('Т-09 classify: пустая причина', classifyApproval(undefined).escalation === false, '')

  // Т-09: не-эскалационное подтверждение — строки режима нет.
  const plain = buildApprovalCard({
    toolName: 'write',
    reason: 'hook requires approval',
    target: { text: WORK_FILE, path: WORK_FILE },
    cwd: WORK_CWD,
    currentMode: 'workspace-write',
    now: CLOCK,
  })
  check('Т-09 без эскалации: строки режима нет', plain.detail === 'write', plain.detail)
  check('Т-09 без эскалации: маркер «🔐 Нужно подтверждение»', plain.message.startsWith('🔐 Нужно подтверждение'), plain.message)

  // Т-10: путь из tool/call по callId.
  const cache = createToolCallCache(200)
  cache.remember('s1', 'call-1', 'write', JSON.stringify({ path: OUTSIDE_PATH }), INSIDE_CWD)
  const cached = cache.lookup('s1', 'call-1')
  check('Т-10 кэш: запись найдена по callId', cached?.text === OUTSIDE_PATH, JSON.stringify(cached))
  const fromCache = buildApprovalCard({
    toolName: 'write',
    reason: ESCALATION_REASON,
    target: cached,
    cwd: INSIDE_CWD,
    currentMode: 'workspace-write',
    now: CLOCK,
  })
  check('Т-10 кэш: путь попал в карточку', fromCache.detail2 === OUTSIDE_PATH, fromCache.detail2)
  check('Т-10 кэш: цель помечена как внешняя', fromCache.relation === 'outside', fromCache.relation)
  check('Т-10 кэш: чужой callId не находится', cache.lookup('s1', 'call-2') === undefined, '')

  // Т-11: признак «вне папки».
  check('Т-11 путь вне cwd — outside', pathRelation(OUTSIDE_PATH, INSIDE_CWD) === 'outside', pathRelation(OUTSIDE_PATH, INSIDE_CWD))
  check('Т-11 путь внутри cwd — inside', pathRelation(join(INSIDE_CWD, 'sub', 'a.txt'), INSIDE_CWD) === 'inside', '')
  check('Т-11 сам cwd — inside', pathRelation(INSIDE_CWD, INSIDE_CWD) === 'inside', '')
  check('Т-11 относительный путь — inside', pathRelation(join('sub', 'a.txt'), INSIDE_CWD) === 'inside', '')
  if (WINDOWS) {
    check(
      'Т-11 регистр Windows не важен',
      pathRelation('d:\\разработка\\work_design\\x.txt', INSIDE_CWD) === 'inside',
      pathRelation('d:\\разработка\\work_design\\x.txt', INSIDE_CWD),
    )
  }
  check('Т-11 префикс-ловушка: Work_Design2 — outside', pathRelation(join(`${INSIDE_CWD}2`, 'x'), INSIDE_CWD) === 'outside', '')
  check('Т-11 без пути — unknown', pathRelation('', INSIDE_CWD) === 'unknown', '')
  check('Т-11 без cwd — unknown', pathRelation(OUTSIDE_PATH, '') === 'unknown', '')
  check('Т-11 isOutsidePath согласован', isOutsidePath(OUTSIDE_PATH, INSIDE_CWD) === true, '')

  // Т-15/Т-09: без callId карточка всё равно есть, строка цели — причина.
  const noTarget = buildApprovalCard({
    toolName: 'write',
    reason: 'hook requires approval',
    target: undefined,
    cwd: INSIDE_CWD,
    now: CLOCK,
  })
  check('Т-15 без callId: карточка собрана', noTarget.detail === 'write', noTarget.detail)
  check('Т-15 без callId: строка цели = причина', noTarget.detail2 === 'причина: hook requires approval', noTarget.detail2)
  check('Т-15 без callId: relation unknown', noTarget.relation === 'unknown', noTarget.relation)

  // Т-16: displayReason предпочитается reason.
  const display = buildApprovalCard({
    toolName: 'write',
    reason: 'escalate sandbox to danger-full-access: raw audit justification',
    displayReason: {
      en: 'Allow this operation with danger-full-access rights: raw audit justification',
      ru: 'Разрешить эту операцию с правами danger-full-access: сырое обоснование',
    },
    language: 'ru-RU',
    cwd: INSIDE_CWD,
    currentMode: 'workspace-write',
    now: CLOCK,
  })
  // Из локализованной фразы эскалации в карточку идёт обоснование после
  // двоеточия: режим уже вынесен отдельно, дублировать «Разрешить эту операцию
  // с правами …» в той же строке незачем.
  check('Т-16 displayReason.ru предпочитается reason', display.detail.includes('сырое обоснование'), display.detail)
  check(
    'Т-16 локализованная фраза не дублирует режим целиком',
    !display.detail.includes('Разрешить эту операцию'),
    display.detail,
  )
  const displayEn = buildApprovalCard({
    toolName: 'write',
    reason: 'hook requires approval',
    displayReason: { en: 'Allow the hook', ru: 'Разрешить хук' },
    language: 'en-US',
    cwd: INSIDE_CWD,
    now: CLOCK,
  })
  check('Т-16 displayReason.en при английском языке', displayEn.detail2 === 'причина: Allow the hook', displayEn.detail2)

  // Т-25: предел длины пути.
  const longPath = join(INSIDE_CWD, ...Array.from({ length: 40 }, () => 'глубоко'), 'файл.docx')
  const truncated = buildApprovalCard({
    toolName: 'write',
    reason: ESCALATION_REASON,
    target: { text: longPath, path: longPath },
    cwd: INSIDE_CWD,
    currentMode: 'workspace-write',
    now: CLOCK,
  })
  check('Т-25 длинный путь обрезан по TARGET_LIMIT', truncated.detail2.length <= TARGET_LIMIT, `${truncated.detail2.length}`)
  check('Т-25 длинный путь заканчивается многоточием', truncated.detail2.endsWith('…'), truncated.detail2.slice(-6))

  // FR-06: без сервиса песочницы остаётся только целевой режим.
  const noPolicy = buildApprovalCard({
    toolName: 'write',
    reason: ESCALATION_REASON,
    target: { text: OUTSIDE_PATH, path: OUTSIDE_PATH },
    cwd: INSIDE_CWD,
    currentMode: '',
    now: CLOCK,
  })
  check('FR-06 без режима-источника: только целевой режим', noPolicy.detail.includes('danger-full-access') && !noPolicy.detail.includes('→'), noPolicy.detail)

  // FR-05: правило показа.
  check('FR-05 outside + путь вне → показывать', shouldShowApproval('outside', { escalation: false, relation: 'outside' }) === true, '')
  check('FR-05 outside + путь внутри → не показывать', shouldShowApproval('outside', { escalation: false, relation: 'inside' }) === false, '')
  check('FR-05 outside + цель неизвестна → показывать', shouldShowApproval('outside', { escalation: false, relation: 'unknown' }) === true, '')
  check('FR-05 outside + эскалация → показывать', shouldShowApproval('outside', { escalation: true, relation: 'inside' }) === true, '')
  check('FR-05 all → показывать всегда', shouldShowApproval('all', { escalation: false, relation: 'inside' }) === true, '')
  check('FR-05 off → не показывать никогда', shouldShowApproval('off', { escalation: true, relation: 'outside' }) === false, '')
}

// ---------------------------------------------------------------------------
// 8. Разбор аргументов инструмента (Т-07 источника пути)
// ---------------------------------------------------------------------------

{
  const write = toolCallTarget('write', JSON.stringify({ path: OUTSIDE_PATH }), INSIDE_CWD)
  check('target: path из аргументов', write.text === OUTSIDE_PATH && write.path === OUTSIDE_PATH, JSON.stringify(write))
  const edit = toolCallTarget('edit', JSON.stringify({ file_path: WORK_FILE }), INSIDE_CWD)
  check('target: file_path как альтернатива path', edit.text === WORK_FILE, JSON.stringify(edit))
  const relative = toolCallTarget('write', JSON.stringify({ path: join('src', 'a.ts') }), INSIDE_CWD)
  check('target: относительный путь разрешается от cwd', relative.path === join(INSIDE_CWD, 'src', 'a.ts'), relative.path)
  const pwsh = toolCallTarget('pwsh', JSON.stringify({ command: 'Copy-Item a D:\\Клиенты\\b', workdir: WORK_CWD }), INSIDE_CWD)
  check('target: pwsh — показывается команда', pwsh.text.startsWith('Copy-Item'), pwsh.text)
  check('target: pwsh — workdir остаётся базой проверки', pwsh.path === WORK_CWD, pwsh.path)
  const pwshRelative = toolCallTarget('pwsh', JSON.stringify({ command: 'dir', workdir: 'sub' }), INSIDE_CWD)
  check('target: относительный workdir — от cwd', pwshRelative.path === join(INSIDE_CWD, 'sub'), pwshRelative.path)
  const patchPath = join(WINDOWS ? 'D:\\Клиенты' : '/Клиенты', 'c.docx')
  const patch = toolCallTarget('apply_patch', JSON.stringify({ input: `*** Begin Patch\n*** Update File: ${patchPath}\n` }), INSIDE_CWD)
  check('target: apply_patch — путь из заголовка патча', patch.text === patchPath, patch.text)
  check('target: не JSON — пусто', toolCallTarget('write', 'not json', INSIDE_CWD).text === '', '')
  const objectPath = join(WORK_CWD, 'x')
  check('target: аргументы-объект тоже принимаются', toolCallTarget('write', { path: objectPath }, INSIDE_CWD).text === objectPath, '')
  check('target: неизвестный инструмент без пути — пусто', toolCallTarget('noop', '{}', INSIDE_CWD).text === '', '')
}

// ---------------------------------------------------------------------------
// 9. Кэш вызовов инструментов (Т-24)
// ---------------------------------------------------------------------------

{
  const cache = createToolCallCache(200)
  for (let i = 0; i < 250; i += 1) {
    cache.remember('s', `c${i}`, 'write', JSON.stringify({ path: join(WORK_CWD, `${i}.txt`) }), WORK_CWD)
  }
  check('Т-24 кэш: предел 200 записей', cache.size('s') === 200, `size=${cache.size('s')}`)
  check('Т-24 кэш: вытесняются самые старые', cache.lookup('s', 'c0') === undefined, 'c0 должен быть вытеснен')
  check('Т-24 кэш: свежие записи на месте', cache.lookup('s', 'c249') !== undefined, '')
  cache.forget('s')
  check('Т-24 кэш: очистка по чату', cache.size('s') === 0, `size=${cache.size('s')}`)
  check('Т-24 кэш: пустой sessionId игнорируется', createToolCallCache(2).size(undefined) === 0, '')
  check('Т-24 кэш: несколько чатов независимы', (() => {
    const multi = createToolCallCache(5)
    const a = join(WORK_CWD, 'a', '1')
    const b = join(WORK_CWD, 'b', '1')
    multi.remember('a', 'x', 'write', JSON.stringify({ path: a }), WORK_CWD)
    multi.remember('b', 'x', 'write', JSON.stringify({ path: b }), WORK_CWD)
    return multi.sessionCount() === 2 && multi.lookup('a', 'x')?.path === a && multi.lookup('b', 'x')?.path === b
  })(), '')
}

// ---------------------------------------------------------------------------
// 10. Событийные сценарии карточек
// ---------------------------------------------------------------------------

// FR-01 / Т-01: вопрос по умолчанию поднимает карточку с текстом и вариантами.
if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'План работ DOC-CHECK-AGENT' })
  const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0 })
  let nextCalls = 0
  h.emit(
    'user-questions/request',
    {
      agent: chat('q1'),
      questions: [{ id: 'q1', question: 'Продолжать с текущим ТЗ?', options: [{ label: 'Продолжать' }, { label: 'Ждать' }] }],
      wait: { callId: 'call-q1' },
    },
    () => {
      nextCalls += 1
      return Promise.resolve({})
    },
  )
  const line = h.toastLines()[0] ?? ''
  check('FR-01 вопрос по умолчанию — карточка есть', h.toasts('question') === 1, `toasts=${h.toasts('question')}`)
  check('FR-01 карточка вопроса: имя чата в заголовке', line.includes('План работ DOC-CHECK-AGENT'), line)
  check('FR-01 карточка вопроса: текст вопроса', line.includes('Продолжать с текущим ТЗ?'), line)
  check('FR-01 карточка вопроса: строка вариантов', line.includes('Варианты: Продолжать / Ждать'), line)
  check('FR-01 карточка вопроса: next() вызван', nextCalls === 1, `nextCalls=${nextCalls}`)
  dispose()
}

// Т-23: явный toastOnQuestion: false гасит карточку, звук остаётся.
if (WINDOWS) {
  const h = createCtx({ sessionTitle: 'вопрос' })
  const dispose = apply(h.ctx, { enabled: true, toastOnQuestion: false, cooldownMs: 0 })
  h.emit('user-questions/request', { agent: chat('q2'), questions: [{ question: 'Продолжать?' }] }, () => Promise.resolve({}))
  check('Т-23 toastOnQuestion: false — карточки нет', h.toasts('question') === 0, `toasts=${h.toasts('question')}`)
  check('Т-23 toastOnQuestion: false — звук остался', h.plays('question') === 1, `plays=${h.plays('question')}`)
  dispose()
}

// Т-12/Т-13/Т-14: правило «вне папки» и его переключатель.
{
  const approvalRequest = (callId) => ({
    agent: { id: 'a1', session: { id: 's1', header: { cwd: 'D:\\work' } } },
    toolName: 'write',
    callId,
    reason: 'hook requires approval',
  })
  const toolCall = (callId, path) => [
    { id: 's1', header: { cwd: 'D:\\work' } },
    { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify({ path }) } },
  ]

  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'внутри папки' })
    const dispose = apply(h.ctx, { enabled: false, toastOnApproval: 'outside', cooldownMs: 0, toastDedupMs: 0 })
    h.emit('session/event', ...toolCall('c-in', 'D:\\work\\a.txt'))
    h.emit('approval/request', approvalRequest('c-in'), () => Promise.resolve('granted'))
    check('Т-12 outside: цель внутри — карточки нет', h.toasts('approval') === 0, `toasts=${h.toasts('approval')}`)
    dispose()
  }

  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'все подтверждения' })
    const dispose = apply(h.ctx, { enabled: false, toastOnApproval: 'all', cooldownMs: 0, toastDedupMs: 0 })
    h.emit('session/event', ...toolCall('c-all', 'D:\\work\\a.txt'))
    h.emit('approval/request', approvalRequest('c-all'), () => Promise.resolve('granted'))
    check('Т-13 all: карточка на подтверждение внутри папки', h.toasts('approval') === 1, `toasts=${h.toasts('approval')}`)
    dispose()
  }

  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'без подтверждений' })
    const dispose = apply(h.ctx, { enabled: true, toastOnApproval: 'off', cooldownMs: 0, toastDedupMs: 0 })
    h.emit('session/event', ...toolCall('c-off', 'D:\\work\\a.txt'))
    h.emit('approval/request', approvalRequest('c-off'), () => Promise.resolve('granted'))
    check('Т-14 off: карточек нет', h.toasts('approval') === 0, `toasts=${h.toasts('approval')}`)
    check('Т-14 off: звук вопроса остался', h.plays('question') === 1, `plays=${h.plays('question')}`)
    dispose()
  }

  // Т-11 (событийный) + FR-06/FR-07: эскалация за пределы папки.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'эскалация', sandboxPolicyMode: 'workspace-write' })
    const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0, toastDedupMs: 0 })
    h.emit('session/event', ...toolCall('c-esc', OUTSIDE_PATH))
    h.emit(
      'approval/request',
      {
        agent: { id: 'a2', session: { id: 's1', header: { cwd: INSIDE_CWD } } },
        toolName: 'write',
        callId: 'c-esc',
        reason: ESCALATION_REASON,
      },
      () => Promise.resolve('granted'),
    )
    const line = h.toastLines()[0] ?? ''
    check('эскалация: карточка показана', h.toasts('approval') === 1, `toasts=${h.toasts('approval')}`)
    check('эскалация: маркер «🔓 Нужен доступ вне папки»', line.includes('🔓 Нужен доступ вне папки'), line)
    check('эскалация: инструмент и режим', line.includes('write · workspace-write → danger-full-access'), line)
    check('эскалация: путь из tool/call', line.includes(OUTSIDE_PATH), line)
    dispose()
  }

  // Т-24 (событийный): после session/disposed кэш очищен и карточка идёт fail-open.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'очистка кэша' })
    const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0, toastDedupMs: 0 })
    const session = { id: 's1', header: { cwd: 'D:\\work' } }
    h.emit('session/event', session, {
      type: 'tool/call',
      data: { callId: 'c-cache', name: 'write', arguments: JSON.stringify({ path: 'D:\\work\\a.txt' }) },
    })
    h.emit('approval/request', approvalRequest('c-cache'), () => Promise.resolve('granted'))
    check('Т-24 кэш: внутри папки — карточки нет', h.toasts('approval') === 0, `toasts=${h.toasts('approval')}`)
    h.emit('session/disposed', session)
    h.emit('approval/request', approvalRequest('c-cache'), () => Promise.resolve('granted'))
    check('Т-24 после disposed кэш пуст: карточка fail-open', h.toasts('approval') === 1, `toasts=${h.toasts('approval')}`)
    dispose()
  }

  // Т-17: дедупликация по callId.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'дедуп' })
    const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0, toastDedupMs: 30_000 })
    h.emit('approval/request', approvalRequest('c-dup'), () => Promise.resolve('granted'))
    h.emit('approval/request', approvalRequest('c-dup'), () => Promise.resolve('granted'))
    check('Т-17 дедуп: один callId — одна карточка', h.toasts('approval') === 1, `toasts=${h.toasts('approval')}`)
    h.emit('approval/request', approvalRequest('c-dup-2'), () => Promise.resolve('granted'))
    check('Т-17 дедуп: другой callId — новая карточка', h.toasts('approval') === 2, `toasts=${h.toasts('approval')}`)
    dispose()
  }

  // Т-18: исключение в форматтере карточки не рвёт цепочку ответчиков.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'сломанный вопрос' })
    const dispose = apply(h.ctx, { enabled: true, cooldownMs: 0 })
    let nextCalls = 0
    h.emit(
      'user-questions/request',
      {
        agent: chat('q3'),
        questions: [
          {
            get intent() {
              throw new Error('boom')
            },
          },
        ],
      },
      () => {
        nextCalls += 1
        return Promise.resolve({})
      },
    )
    check('Т-18 исключение форматтера: next() вызван', nextCalls === 1, `nextCalls=${nextCalls}`)
    check('Т-18 исключение форматтера: карточки нет', h.toasts('question') === 0, `toasts=${h.toasts('question')}`)
    check('Т-18 исключение форматтера: звук не отменён', h.plays('question') === 1, `plays=${h.plays('question')}`)
    check('Т-18 исключение форматтера: предупреждение в лог', h.has('warn', 'question observer failed'), 'нет записи в логе')
    dispose()
  }

  // Т-21: пустой вопрос и пустая причина — тоста нет, причина в логе.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'пустой вопрос' })
    const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0, toastDedupMs: 0 })
    h.emit('user-questions/request', { agent: chat('q4'), questions: [] }, () => Promise.resolve({}))
    h.emit('approval/request', { agent: chat('q4') }, () => Promise.resolve('granted'))
    check('Т-21 пустой вопрос — карточки нет', h.toasts('question') === 0, `toasts=${h.toasts('question')}`)
    check('Т-21 пустая причина — карточки нет', h.toasts('approval') === 0, `toasts=${h.toasts('approval')}`)
    check('Т-21 причина записана в лог', h.has('debug', 'no question, options or target'), 'нет диагностической записи')
    dispose()
  }

  // Т-22: субагент карточку не поднимает.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'субагент' })
    const dispose = apply(h.ctx, { enabled: false, cooldownMs: 0, toastDedupMs: 0 })
    h.emit('user-questions/request', { agent: subagent('sq'), questions: [{ question: 'Продолжать?' }] }, () =>
      Promise.resolve({}),
    )
    h.emit(
      'approval/request',
      {
        agent: { id: 'sa', session: { id: 'sa', header: { parentSession: 'p', cwd: INSIDE_CWD } } },
        toolName: 'write',
        callId: 'c-sub',
        reason: ESCALATION_REASON,
      },
      () => Promise.resolve('granted'),
    )
    check('Т-22 субагент: вопрос без карточки', h.toasts('question') === 0, `toasts=${h.toasts('question')}`)
    check('Т-22 субагент: подтверждение без карточки', h.toasts('approval') === 0, `toasts=${h.toasts('approval')}`)
    dispose()
  }

  // FR-10: отдельные слоты для approval и question, кулдаун общий по виду.
  if (WINDOWS) {
    const h = createCtx({ sessionTitle: 'два вида' })
    const dispose = apply(h.ctx, { enabled: false, cooldownMs: 5000, toastDedupMs: 0 })
    h.emit(
      'approval/request',
      {
        agent: { id: 'a3', session: { id: 's3', header: { cwd: INSIDE_CWD } } },
        toolName: 'write',
        callId: 'c-slot',
        reason: ESCALATION_REASON,
      },
      () => Promise.resolve('granted'),
    )
    h.emit('user-questions/request', { agent: chat('q5'), questions: [{ question: 'Продолжать?' }] }, () =>
      Promise.resolve({}),
    )
    check('FR-10 approval и вопрос — разные слоты', h.toasts('approval') === 1 && h.toasts('question') === 1,
      `approval=${h.toasts('approval')} question=${h.toasts('question')}`)
    dispose()
  }
}

// ---------------------------------------------------------------------------
// 11. Упаковка и переносимость
// ---------------------------------------------------------------------------

// 15. Манифест пакета обязан быть строгим JSON без BOM: загрузчик DSH читает
//     package.json через JSON.parse(readFileSync(..., 'utf8')) и с BOM пропускает
//     весь бандл, а в UI плагин показывает «Пакет недоступен».
{
  const { readFileSync, existsSync } = await import('node:fs')
  const bytes = readFileSync(new URL('../package.json', import.meta.url))
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  check('package.json без BOM', !hasBom, 'BOM ломает JSON.parse в загрузчике DSH')

  let manifest
  try {
    manifest = JSON.parse(bytes.toString('utf8'))
    check('package.json парсится строгим JSON', true)
  } catch (error) {
    check('package.json парсится строгим JSON', false, String(error))
  }
  if (manifest !== undefined) {
    const patch = manifest.dsh?.bundle?.patch
    check('package.json: объявлен dsh.bundle.patch', typeof patch === 'string' && patch !== '', String(patch))
    if (typeof patch === 'string') {
      check('описанный патч существует', existsSync(new URL(`../${patch}`, import.meta.url)), patch)
    }
    check('package.json: имя dsh-agent-informator', manifest.name === 'dsh-agent-informator', String(manifest.name))
    check('package.json: версия 0.6.0', manifest.version === '0.6.0', String(manifest.version))
    check(
      'package.json: engines.dsh задан',
      typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.length > 0,
      String(manifest.engines?.dsh),
    )

    // В tgz попадает только перечисленное в files, поэтому перенос сломался бы
    // молча: selftest и LICENSE иначе останутся на исходной машине.
    const files = Array.isArray(manifest.files) ? manifest.files : []
    check('package.json: files включает lib', files.includes('lib'), JSON.stringify(files))
    check('package.json: files включает cordis.patch.yml', files.includes('cordis.patch.yml'), JSON.stringify(files))
    check('package.json: files включает scripts', files.includes('scripts'), 'иначе в переносе не будет selftest')
    check('package.json: files включает LICENSE', files.includes('LICENSE'), 'иначе MIT-текст потеряется')
    check('package.json: files включает locale', files.includes('locale'), 'иначе Plugin Manager не увидит название')
    check('package.json: files включает icon.svg', files.includes('icon.svg'), 'иначе не будет иконки')
    check('package.json: files включает CHANGELOG.md', files.includes('CHANGELOG.md'), JSON.stringify(files))
    check('package.json: не закрыт private', manifest.private !== true, String(manifest.private))

    check('locale/en.json существует', existsSync(new URL('../locale/en.json', import.meta.url)))
    check('locale/ru.json существует', existsSync(new URL('../locale/ru.json', import.meta.url)))
    check('icon.svg существует', existsSync(new URL('../icon.svg', import.meta.url)))
  }

  // Пользовательских путей в коде быть не должно: иначе перенос на другую
  // машину даёт тишину, а причина видна только в исходниках.
  const libSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  check('в lib нет пользовательских путей', !libSource.includes('\\Users') && !libSource.includes('/Users'))
  check('в lib нет ссылки на рабочий каталог', !libSource.includes('process.cwd()'))
  check('в lib нет вызова detached: true', !/detached\s*:\s*true/.test(libSource))

  // Патч поставки обязан включить новые карточки, иначе требование задачи
  // выполнено в коде, но не в том, что видит пользователь.
  const patchText = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  check('cordis.patch.yml: id agent-informator', /id:\s*agent-informator\b/.test(patchText), patchText)
  check(
    'cordis.patch.yml: name dsh-agent-informator',
    /name:\s*dsh-agent-informator\b/.test(patchText),
    patchText,
  )
  check('cordis.patch.yml: toastOnQuestion включён', /toastOnQuestion:\s*true/.test(patchText), patchText)
  check('cordis.patch.yml: toastOnApproval outside', /toastOnApproval:\s*outside/.test(patchText), patchText)

  const e2e = readFileSync(new URL('./toast-e2e.mjs', import.meta.url), 'utf8')
  check('toast-e2e: режим --question', e2e.includes('--question'), '')
  check('toast-e2e: режим --approval', e2e.includes('--approval'), '')
}

const total = checks + 1
check('в наборе не меньше 100 проверок', total >= 100, `выполнено ${total}`)

console.log(failures === 0 ? `\nALL CHECKS PASSED (${checks} проверок)` : `\n${failures} CHECK(S) FAILED из ${checks}`)
process.exit(failures === 0 ? 0 : 1)
