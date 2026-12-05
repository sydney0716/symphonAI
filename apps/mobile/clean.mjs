import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0')
const generated = new Set(['build', '.cxx', '.gradle'])
let freed = 0

function remove(directory) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  if (tracked.some(file => file === directory || file.startsWith(directory + '/'))) return
  try {
    execFileSync('git', ['check-ignore', '-q', '--', directory + '/'], { stdio: 'ignore' })
  } catch (error) {
    if (error.status === 1) return
    throw error
  }
  const kib = Number(execFileSync('du', ['-sk', directory], { encoding: 'utf8' }).trim().split(/\s+/)[0])
  rmSync(directory, { recursive: true })
  freed += kib
}

function cleanModules(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue
    const path = join(directory, entry.name)
    if (generated.has(entry.name)) remove(path)
    else cleanModules(path)
  }
}

remove('android')
remove('.expo')
cleanModules('modules')
console.log(`Freed ${freed.toLocaleString('en-US')} KiB.`)
