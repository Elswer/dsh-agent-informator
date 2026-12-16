/**
 * Сборка переносимого архива плагина: dist/dsh-agent-informator-<version>.tgz
 *
 * Запуск: node scripts/pack.mjs
 *
 * В архив попадает ровно то, что перечислено в `files` в package.json:
 * lib, scripts, cordis.patch.yml, README.md, LICENSE. Зависимостей у плагина
 * нет, поэтому архив ставится на другую машину без сети:
 *
 *   dsh plugin --profile desktop add file:<путь>/dsh-agent-informator-0.6.0.tgz
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
  console.error(`package.json: странная версия ${String(manifest.version)}`)
  process.exit(1)
}

const dist = join(root, 'dist')
mkdirSync(dist, { recursive: true })
const cache = join(dist, '.npm-cache')

// npm на Windows — это npm.cmd, поэтому нужен shell. Команда собирается одной
// строкой: spawnSync с массивом args и shell: true выдаёт DEP0190.
//
// --cache внутри dist: без него npm пишет кеш в %LOCALAPPDATA%, и запуск под
// файловой песочницей падает с EPERM ещё до сборки архива.
const result = spawnSync(`npm pack --pack-destination "${dist}" --cache "${cache}"`, {
  cwd: root,
  stdio: 'inherit',
  shell: true,
})

try {
  rmSync(cache, { recursive: true, force: true })
} catch {
  /* кеш не мешает сборке: не смогли убрать — не страшно */
}

if (result.error !== undefined) {
  console.error(`не удалось запустить npm: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  console.error(`npm pack завершился с кодом ${String(result.status)}`)
  process.exit(result.status ?? 1)
}

const archive = join(dist, `dsh-agent-informator-${manifest.version}.tgz`)
let size
try {
  size = statSync(archive).size
} catch {
  console.error(`архив не найден: ${archive}`)
  process.exit(1)
}

console.log(`\nготово: ${archive}`)
console.log(`размер: ${(size / 1024).toFixed(1)} KiB`)
