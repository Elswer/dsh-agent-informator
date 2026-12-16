/**
 * Живой прогон карточек в обход DSH: собирает PowerShell-скрипты карточек
 * теми же функциями плагина, что и приложение, и кладёт их рядом.
 *
 * Запуск: node scripts/make-live-cards.mjs
 * Дальше скрипты запускаются в интерактивном сеансе пользователя
 * (обычный процесс: в песочнице инструментов WinRT-тосты недоступны).
 */

import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { buildApprovalCard, buildQuestionCard, buildToastScript, buildToastXml, findToastIcon, toastIconCandidates } =
  await import('../lib/index.js')

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const cwd = process.cwd()
const now = new Date()
// Иконка ищется там же, где её ищет плагин: рядом с исполняемым файлом и в
// каталоге установки. Пользовательских путей в коде нет.
const iconUri = findToastIcon(toastIconCandidates())

const question = buildQuestionCard({
  questions: [
    {
      id: 'live-q1',
      question: 'Продолжать с текущим ТЗ или ждать правок заказчика?',
      options: [{ label: 'Продолжать (рекоменд.)' }, { label: 'Ждать' }],
    },
  ],
  sessionTitle: 'План работ DOC-CHECK-AGENT',
  language: 'ru-RU',
  now,
})

const approval = buildApprovalCard({
  toolName: 'write',
  reason: 'escalate sandbox to danger-full-access: Нужно сохранить утверждённое ТЗ рядом с ТЗ',
  displayReason: {
    ru: 'Разрешить эту операцию с правами danger-full-access: Нужно сохранить утверждённое ТЗ рядом с ТЗ',
  },
  target: { text: 'C:\\Clients\\ТЗ_v1.1.docx', path: 'C:\\Clients\\ТЗ_v1.1.docx' },
  cwd,
  currentMode: 'workspace-write',
  sessionTitle: 'План работ DOC-CHECK-AGENT',
  language: 'ru-RU',
  now,
})

for (const [name, card] of [
  ['question', question],
  ['approval', approval],
]) {
  const xml = buildToastXml({ ...card, duration: 'long' })
  const script = buildToastScript({
    appId: 'DeepSeek Harness',
    displayName: 'DeepSeek Harness',
    iconUri,
    xml,
  })
  const target = join(root, `dist\\live-${name}.ps1`)
  writeFileSync(target, script, 'ascii')
  console.log(`${name}: ${target}`)
  console.log(`  ${card.title} | ${card.message} | ${card.detail} | ${card.detail2}`)
}
