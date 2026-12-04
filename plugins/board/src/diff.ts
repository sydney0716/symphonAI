import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { phaseRunFor, type BoardSnapshot } from './work.js'

const execute = promisify(execFile)
async function readGit(cwd: string, args: string[], noIndex = false) {
  try {
    return (await execute('git', ['--no-optional-locks', '--literal-pathspecs', '-C', cwd, ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout
  } catch (error) {
    const result = error as { code?: number; stdout?: string }
    if (noIndex && result.code === 1) return result.stdout ?? ''
    throw error
  }
}

export interface DiffFile {
  path: string
  status: string
  added: number
  removed: number
  binary: boolean
  patch?: string
  cut?: boolean
}
export interface DiffResult { source: string; note?: string; files: DiffFile[] }

const flags = ['--src-prefix=a/', '--dst-prefix=b/', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames']
const hash = (value: string) => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value)

export async function workDiff(snapshot: BoardSnapshot, item: string, directory?: string): Promise<DiffResult> {
  const entries = snapshot.agents.flatMap(agent => agent.entries)
  const entry = entries.find(value => value.id === item || value.spec_id === item)
  const phaseRun = entry ? phaseRunFor(snapshot, entry) : snapshot.phaseRuns?.find(value => value.id === item)
  const source = entry?.commit ? 'commit' : !entry && phaseRun ? 'phase' : 'current'
  const result: DiffResult = { source, files: [] }
  let patches: string[] = []
  if (source === 'commit' && entry?.commit && phaseRun && hash(entry.commit)) {
    patches = [await readGit(phaseRun.repo, ['show', ...flags, '--format=', '--patch', entry.commit, '--'])]
  } else if (source === 'phase' && phaseRun && hash(phaseRun.base)) {
    let tip: string
    try {
      tip = phaseRun.merged?.branch_deleted ? phaseRun.merged.commit : (await readGit(phaseRun.repo, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + phaseRun.branch])).trim()
    } catch (error) {
      if (!phaseRun.merged) throw error
      tip = phaseRun.merged.commit
    }
    if (!hash(tip)) throw new Error('Invalid phase commit.')
    patches = [await readGit(phaseRun.repo, ['diff', ...flags, phaseRun.base, tip, '--'])]
  } else if (source === 'current' && entry?.spec && directory) {
    const cwd = resolve(directory, entry.spec.cwd ?? '.')
    const paths = entry.report?.changed_files ?? []
    try { await readGit(cwd, ['rev-parse', '--show-toplevel']) }
    catch { return { ...result, note: 'This folder is not a git repository.' } }
    if (!paths.length) return { ...result, note: 'No files changed.' }
    result.note = 'Current changes in these files. They may include later work.'
    const safe = paths.filter(path => path && !isAbsolute(path) && !path.split('/').includes('..'))
    if (safe.length) {
      patches.push(await readGit(cwd, ['diff', ...flags, 'HEAD', '--', ...safe]))
      const untracked = await readGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...safe])
      const root = await realpath(cwd)
      for (const file of untracked.split('\0').filter(Boolean).slice(0,100)) {
        const path = resolve(cwd, file)
        const inside = relative(root, await realpath(path))
        if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside) || !(await lstat(path)).isFile()) continue
        patches.push(await readGit(cwd, ['diff', ...flags, '--no-index', '--', '/dev/null', file], true))
      }
    }
  } else {
    return { ...result, note: 'No files changed.' }
  }
  let remaining = 512 * 1024
  for (const raw of patches.flatMap(patch => patch.split(/(?=^diff --git )/mu)).filter(Boolean).slice(0,100)) {
    const lines = raw.split('\n')
    const header = lines.slice(0, lines.findIndex(line => line.startsWith('@@')) < 0 ? undefined : lines.findIndex(line => line.startsWith('@@')))
    const path = header.find(line => line.startsWith('rename to '))?.slice(10)
      ?? header.find(line => line.startsWith('+++ b/'))?.slice(6)
      ?? header.find(line => line.startsWith('--- a/'))?.slice(6)
      ?? lines[0].split(' b/').at(-1) ?? ''
    const status = header.some(line => line.startsWith('new file')) ? 'new' : header.some(line => line.startsWith('deleted file')) ? 'deleted' : header.some(line => line.startsWith('rename to ')) ? 'renamed' : 'changed'
    const body = lines.slice(header.length)
    const file: DiffFile = { path: path.replace(/\t$/u, ''), status, added: body.filter(line => line.startsWith('+')).length, removed: body.filter(line => line.startsWith('-')).length, binary: header.some(line => line.startsWith('Binary files ')) }
    const kept: string[] = []
    let size = 0
    for (const line of lines) {
      const bytes = Buffer.byteLength(line) + 1
      if (size + bytes > 64 * 1024) { file.cut = true; break }
      kept.push(line)
      size += bytes
    }
    if (size <= remaining) { file.patch = kept.join('\n'); remaining -= size }
    else remaining = 0
    result.files.push(file)
  }
  return result
}
