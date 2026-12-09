import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const installDir = '/usr/local/lib/symphonai-eval-isolation'
const launcher = join(installDir, 'run-arm')
const studyRoot = '/var/lib/symphonai-eval'
export const operatorView = join(studyRoot, 'view')
export const arms = ['claude-code', 'codex', 'symphonai-mixed', 'symphonai-deepseek']
const { LANG, LC_ALL, TZ } = process.env
const launchEnv = Object.fromEntries(Object.entries({ LANG, LC_ALL, TZ }).filter(([, value]) => value !== undefined))

function armPath(arm, path) {
  const name = relative(join(operatorView, arm), path)
  if (!name || name === '..' || name.startsWith('../')) throw new Error('Use a directory inside the selected arm’s evaluator view.')
  return join(studyRoot, arm, name)
}

const sudoArgs = (arm, args) => ['-n', '-u', 'eval-' + arm, '--', launcher, ...args]

export function armProcess(operation, home, workspace, args = []) {
  const [arm] = relative(operatorView, workspace).split('/')
  if (!arms.includes(arm)) throw new Error('Use the evaluator view of a supported arm.')
  return {
    program: '/usr/bin/sudo',
    args: sudoArgs(arm, [operation, armPath(arm, home), armPath(arm, workspace), ...args]),
    env: launchEnv,
  }
}

export async function checkIsolation(arm, repository, results) {
  if (process.platform !== 'linux') throw new Error('Start evaluation arms on Home after installing eval/run/isolation/setup.sh.')
  const mount = join(operatorView, arm)
  await exec('/usr/bin/findmnt', ['--mountpoint', mount])
    .catch(() => { throw new Error('The evaluator workspace view for ' + arm + ' is not mounted. Run the isolation setup on Home.') })
  const view = await stat(mount)
  if (view.uid !== process.getuid()) throw new Error('The evaluator workspace view belongs to another user.')
  const configured = await readFile(join(installDir, 'paths'), 'utf8')
  if (configured.split('\n')[4] !== repository) throw new Error('Install isolation from this evaluation checkout.')
  const [installed, expected] = await Promise.all([
    readFile(join(installDir, 'allowlist')),
    readFile(new URL('./allowlist', import.meta.url)),
  ])
  if (!installed.equals(expected)) throw new Error('Reinstall isolation to apply the current proxy allowlist.')
  const { address } = await lookup('registry.npmjs.org', { family: 4 })
  let output
  try {
    output = await exec('/usr/bin/sudo', sudoArgs(arm, ['check', arm, results, address]), { env: launchEnv, timeout: 85_000 })
  } catch (error) {
    throw new Error('Arm isolation preflight failed. ' + (error.stderr?.trim() || 'Check the installed launcher, firewall and proxy.'))
  }
  return { allowlistHash: createHash('sha256').update(installed).digest('hex'), check: JSON.parse(output.stdout) }
}
