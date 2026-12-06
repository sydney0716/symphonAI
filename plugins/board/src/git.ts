import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, appendFile, copyFile, lstat, mkdir, readFile, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
const execute = promisify(execFile),
  tails = new Map<string, Promise<unknown>>()
export async function gitOutput(cwd: string, ...args: string[]): Promise<string> {
  return (await execute('git', ['-C', cwd, ...args], { maxBuffer: 4 * 1024 * 1024 })).stdout
}
export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await gitOutput(cwd, ...args)).trim()
}
export async function exists(path: string) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
export async function serial<T>(repo: string, run: () => Promise<T>): Promise<T> {
  const old = tails.get(repo) ?? Promise.resolve()
  const next = old.catch(() => {}).then(run)
  tails.set(repo, next)
  try {
    return await next
  } finally {
    if (tails.get(repo) === next) tails.delete(repo)
  }
}
export async function repository(cwd: string): Promise<{ repo: string; base: string } | undefined> {
  try {
    const repo = await git(cwd, 'rev-parse', '--show-toplevel'),
      base = await git(repo, 'rev-parse', 'HEAD')
    return { repo, base }
  } catch {
    return undefined
  }
}
function wholeSlug(value: string, limit: number) {
  const words = value.split('-'),
    kept: string[] = []
  for (const word of words) {
    if ([...kept, word].join('-').length > limit) break
    kept.push(word)
  }
  return kept.join('-') || 'plan'
}
export function slug(summary: string) {
  return wholeSlug(
    summary
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, ''),
    40,
  )
}
export async function branchName(repo: string, summary: string) {
  const base = slug(summary)
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`,
      name = 'symphonai/' + wholeSlug(base, 40 - suffix.length) + suffix
    try {
      await git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + name)
    } catch {
      return name
    }
  }
}
export async function uniquePath(repo: string, name: string) {
  const base = join(repo, '.symphonai', 'worktrees', name)
  let path = base
  for (let n = 2; await exists(path); n++) path = `${base}-${n}`
  return path
}
async function ignore(repo: string, pattern: string) {
  const file = await git(repo, 'rev-parse', '--git-path', 'info/exclude'),
    path = isAbsolute(file) ? file : resolve(repo, file)
  let old = ''
  try {
    old = await readFile(path, 'utf8')
  } catch {}
  if (!old.split(/\r?\n/).includes(pattern)) {
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, (old && !old.endsWith('\n') ? '\n' : '') + pattern + '\n')
  }
}
export async function exclude(repo: string) {
  await ignore(repo, '.symphonai/')
}
async function ignored(repo: string, path: string) {
  try {
    await git(repo, 'check-ignore', '-q', '--', path)
    return true
  } catch {
    return false
  }
}
export async function prepare(repo: string, path: string, linkDependencies = true): Promise<string[]> {
  const warnings: string[] = []
  for (const name of ['node_modules', '.venv', 'venv']) {
    await ignore(repo, '/' + name)
    if (linkDependencies) {
      try {
        if ((await exists(join(repo, name))) && (await ignored(repo, name + '/')) && !(await exists(join(path, name))))
          await symlink(join(repo, name), join(path, name), 'dir')
      } catch {
        warnings.push(`Could not link ${name}.`)
      }
    }
  }
  if (await exists(join(repo, '.worktreeinclude')))
    try {
      const files = (await git(repo, 'ls-files', '--others', '--ignored', '--exclude-from=.worktreeinclude', '-z'))
        .split('\0')
        .filter(Boolean)
      for (const file of files) {
        if (file.startsWith('.symphonai/') || ['node_modules', '.venv', 'venv'].some(name => file === name || file.startsWith(name + '/')))
          continue
        try {
          if (!(await ignored(repo, file))) continue
          const source = resolve(repo, file),
            target = resolve(path, file)
          if (!source.startsWith(repo + '/') || !target.startsWith(path + '/') || (await lstat(source)).isDirectory()) continue
          await ignore(repo, '/' + file.replace(/[\\*?\[\]#!]/g, '\\$&'))
          await mkdir(dirname(target), { recursive: true })
          await copyFile(source, target)
        } catch {
          warnings.push(`Could not copy ${file}.`)
        }
      }
    } catch {
      warnings.push('Could not read .worktreeinclude patterns.')
    }
  return warnings
}
