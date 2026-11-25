import { randomUUID } from 'node:crypto'
import { readFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { sshArguments } from './remote-install.js'
import type { Computer } from './remote-connection.js'

export const localComputer: Computer = { id: 'local', label: 'This Mac', remote: false }
export interface Computers { hosts: Computer[]; defaultId: string; collapsed?: Record<string, boolean> }

export async function readComputers(file: string): Promise<Computers> {
  try {
    const { hosts, defaultId, collapsed } = JSON.parse(await readFile(file, 'utf8')) as Computers
    if (!Array.isArray(hosts)) throw new Error()
    for (const host of hosts) sshArguments(host.id)
    return { hosts: hosts.map(host => ({ id: host.id, label: typeof host.label === 'string' && host.label.trim() && host.label.length <= 80 ? host.label : host.id, remote: true,
        ...(typeof host.addedAt === 'string' && Number.isFinite(Date.parse(host.addedAt)) ? { addedAt: host.addedAt } : {}) })),
      defaultId: hosts.some(host => host.id === defaultId) ? defaultId : 'local',
      collapsed: Object.fromEntries(['local', ...hosts.map(host => host.id)].filter(id => collapsed?.[id] === true).map(id => [id, true])) }
  } catch { return { hosts: [], defaultId: 'local' } }
}

export async function saveComputers(file: string, data: Computers) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID()
  try {
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
    await rename(tmp, file)
  } finally { await rm(tmp, { force: true }) }
}

export async function sshAliases() {
  const text = await readFile(process.env.SYMPHONAI_SSH_CONFIG || join(homedir(), '.ssh', 'config'), 'utf8').catch(() => '')
  const hosts = new Set<string>()
  for (const line of text.split('\n')) {
    const entry = /^\s*Host\s+([^#]+)/i.exec(line)
    if (!entry) continue
    for (const name of entry[1].trim().split(/\s+/)) {
      try { sshArguments(name); hosts.add(name) } catch { /* Wildcards and negations are not selectable. */ }
    }
  }
  return [...hosts]
}
