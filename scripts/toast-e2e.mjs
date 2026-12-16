/**
 * Живая проверка карточек: прогоняет плагин без DSH и показывает настоящий тост.
 *
 * Запуск (только Windows):
 *   node scripts/toast-e2e.mjs --turn
 *   node scripts/toast-e2e.mjs --question "Продолжать с текущим ТЗ?"
 *   node scripts/toast-e2e.mjs --approval "D:\Клиенты\ТЗ_v1.1.docx"
 *
 * Проверяется именно тот путь, что работает в приложении: настоящее событие
 * (`agent/status`, `user-questions/request` или `approval/request` с парой
 * `session/event` → `tool/call`), сборка строк, XML, скрипт и запуск
 * powershell.exe. Звук выключен, чтобы проверять только карточку.
 */

import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)

/** @param {string} name @returns {string | undefined} */
function flagValue(name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value !== undefined && !value.startsWith('--') ? value : ''
}

const tracePath = flagValue('--trace') || join(tmpdir(), 'dsh-agent-informator-toast-trace.log')
try {
  rmSync(tracePath)
} catch {
  /* прошлая трасса не нужна */
}
process.env.DSH_AGENT_INFORMATOR_TRACE = tracePath

const { apply } = await import('../lib/index.js')

const sessionTitle = flagValue('--title') || 'Проверка карточки dsh-agent-informator'
const cwd = process.cwd()
const agent = { id: 'e2e', session: { id: 'e2e', header: { cwd } } }

const handlers = new Map()
const logs = []
const ctx = {
  on(event, handler) {
    handlers.set(event, handler)
    return () => handlers.delete(event)
  },
  get(name) {
    if (name === 'sessionTitle') return { get: () => ({ title: sessionTitle }) }
    if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
    return undefined
  },
  logger: {
    info: (message) => logs.push(['info', message]),
    warn: (message) => logs.push(['warn', message]),
    debug: (message) => logs.push(['debug', message]),
  },
}

const dispose = apply(ctx, { enabled: false, cooldownMs: 0, toastDedupMs: 0, toastOnApproval: 'all' })

let mode = 'turn'
if (argv.includes('--question')) mode = 'question'
else if (argv.includes('--approval')) mode = 'approval'

if (mode === 'question') {
  const question = flagValue('--question') || 'Продолжать с текущим ТЗ или ждать правок заказчика?'
  const planReview = argv.includes('--plan')
  handlers.get('user-questions/request')?.(
    {
      agent,
      questions: [
        {
          id: 'e2e-q1',
          question,
          options: [{ label: 'Продолжать (рекоменд.)' }, { label: 'Ждать' }],
          ...(planReview ? { intent: { kind: 'plan-review' } } : {}),
        },
      ],
      wait: { callId: 'e2e-call-q' },
    },
    () => Promise.resolve({}),
  )
} else if (mode === 'approval') {
  const target = flagValue('--approval') || 'C:\\Clients\\ТЗ_v1.1.docx'
  const reason =
    flagValue('--reason') || 'escalate sandbox to danger-full-access: Нужно сохранить утверждённое ТЗ рядом с ТЗ'
  // Аргументов в approval/request нет — путь приходит из tool/call по callId.
  handlers.get('session/event')?.(
    agent.session,
    { type: 'tool/call', data: { callId: 'e2e-call-a', name: 'write', arguments: JSON.stringify({ path: target }) } },
  )
  handlers.get('approval/request')?.(
    { agent, toolName: 'write', callId: 'e2e-call-a', reason },
    () => Promise.resolve('granted'),
  )
} else {
  handlers.get('agent/status')?.({ agent, status: 'running' })
  handlers.get('agent/status')?.({ agent, status: 'idle' })
}

// Даём дочернему powershell.exe время создать карточку.
await new Promise((resolve) => setTimeout(resolve, 1500))
dispose()

logs.forEach(([level, message]) => console.log(`${level}: ${message}`))
console.log(`режим: ${mode}`)
console.log(`trace: ${tracePath}`)
console.log(readFileSync(tracePath, 'utf8').trim())
appendFileSync(tracePath, `done ${new Date().toISOString()}\n`)
