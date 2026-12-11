import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const targets = ['lib', 'WAProto', 'scripts', 'engine-requirements.js']
const files = []

const walk = (path) => {
  const st = statSync(path)
  if (st.isDirectory()) {
    for (const entry of readdirSync(path)) walk(join(path, entry))
    return
  }
  if (path.endsWith('.js') || path.endsWith('.mjs')) files.push(path)
}

for (const target of targets) walk(join(root, target))

let failed = 0
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (res.status !== 0) {
    failed++
    console.error(`SYNTAX ERROR: ${relative(root, file)}`)
    if (res.stderr) console.error(res.stderr.trim())
  }
}

if (failed) {
  console.error(`Syntax check failed (${failed}/${files.length} files)`)
  process.exit(1)
}

console.log(`Syntax check passed (${files.length} files)`)
