import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir, userInfo } from 'node:os'
import { delimiter } from 'node:path'

const allowed = /^(PATH|HOME|USER|LOGNAME|TMPDIR|TEMP|SHELL|LANG|LC_[A-Z_]+|TERM|NVM_DIR|PNPM_HOME)$/u

export function launchEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.keys(source).filter(name => allowed.test(name) && typeof source[name] === 'string')
    .map(name => [name, source[name]]))
}

export function loginEnvironment(node: string, warn: () => void, signal?: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const current = launchEnvironment()
  if (signal?.aborted) return Promise.resolve(current)
  const marker = `symphonai-${randomUUID()}`
  const probe = `const env = Object.fromEntries(Object.keys(process.env).filter(key => ${allowed}.test(key)).map(key => [key, process.env[key]])); process.stdout.write('\\n${marker}\\n' + JSON.stringify(env) + '\\n${marker}\\n')`
  const frame = `\n${marker}\n`
  const fallback = () => {
    warn()
    return { ...current, PATH: [current.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(delimiter) }
  }

  return new Promise(resolve => {
    let command = current.SHELL
    if (!command) {
      try { command = userInfo().shell ?? '/bin/zsh' } catch { command = '/bin/zsh' }
    }
    const shell = spawn(command, ['-ilc', 'exec /usr/bin/env -u NODE_OPTIONS "$SYMPHONAI_LOGIN_NODE" -e "$SYMPHONAI_LOGIN_PROBE"'], {
      cwd: homedir(), detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...current, SYMPHONAI_LOGIN_NODE: node, SYMPHONAI_LOGIN_PROBE: probe },
    })
    let output = ''
    let finished = false
    const finish = (environment?: NodeJS.ProcessEnv) => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      if (!environment || signal) {
        if (shell.pid) { try { process.kill(-shell.pid, 'SIGKILL') } catch { /* Already exited. */ } }
        shell.stdout.destroy()
      }
      resolve(environment ?? (signal?.aborted ? current : fallback()))
    }
    const abort = () => finish()
    const timeout = setTimeout(finish, 10_000)
    signal?.addEventListener('abort', abort, { once: true })
    shell.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk
      if (output.length > 131_072) finish()
    })
    shell.once('error', () => finish())
    shell.once('close', code => {
      if (finished) return
      const end = output.lastIndexOf(frame)
      const start = output.lastIndexOf(frame, end - 1)
      if (code === 0 && start >= 0 && end > start) {
        try {
          const login = launchEnvironment(JSON.parse(output.slice(start + frame.length, end)))
          if (login.PATH) return finish({ ...current, ...login })
        } catch { /* Login output did not contain a usable environment. */ }
      }
      finish()
    })
  })
}
