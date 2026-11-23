import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

// Electron's Node-mode flag belongs to the wrapper, not the project command.
delete process.env.ELECTRON_RUN_AS_NODE

let command: ChildProcess | undefined
let stopping = false

function membersRemain() {
  return new Promise<boolean>(resolve => {
    const inspect = execFile('/bin/ps', ['-axo', 'pid=,pgid=,stat='], { timeout: 1000 }, (error, stdout) => {
      resolve(!!error || stdout.split('\n').some(line => {
        const [pid, group, state] = line.trim().split(/\s+/)
        return Number(group) === process.pid && Number(pid) !== process.pid && Number(pid) !== inspect.pid && !state?.startsWith('Z')
      }))
    })
  })
}

async function stop() {
  if (stopping) return
  stopping = true
  if (!command) { process.exit(0) }
  process.kill(-process.pid, 'SIGTERM')
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (command.exitCode !== null || command.signalCode !== null) {
      if (!await membersRemain()) { process.exit(0) }
    }
    await delay(200)
  }
  process.kill(-process.pid, 'SIGKILL')
}

// The host's IPC pipe closes on both graceful shutdown and unexpected death.
process.on('disconnect', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
process.on('message', (message: { command?: string; cwd?: string }) => {
  if (command || stopping || typeof message?.command !== 'string' || typeof message.cwd !== 'string') return
  command = spawn('/bin/sh', ['-c', message.command], { cwd: message.cwd, stdio: 'inherit' })
  command.on('error', error => { console.error(error.message); process.exit(1) })
  command.once('exit', code => {
    process.exitCode = code ?? 1
    void stop()
  })
})
