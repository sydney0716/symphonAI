import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const upstreamUrl = 'https://github.com/DuarteSantos8/openGym.git'
const revision = '97f0c91925106f505838e22e7cdc9ce49a323deb'
const reverts = ['f05e0257558c44c0e8a0e61adeac7d586bd10164', 'ca7c25d06a1eb99f59f7fa741d110fa0e7b434c4']
const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--out' || !args[1])) {
  throw new Error('Usage: node eval/tasks/repo/build.mjs [--out <directory>]')
}
const out = args.length ? resolve(args[1]) : join(here, 'snapshots')

const gitEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'SymphonAI evaluation',
  GIT_AUTHOR_EMAIL: 'evaluation@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'SymphonAI evaluation',
  GIT_COMMITTER_EMAIL: 'evaluation@example.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

function git(cwd, ...command) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.filemode=true', ...command], {
    cwd, encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'inherit'],
  }).trim()
}

if (!process.env.FIT3_SOURCE) throw new Error('Set FIT3_SOURCE to the root of a Fit3 source tree.')
const fit3Source = realpathSync(process.env.FIT3_SOURCE)
const fit3 = readFileSync(join(here, 'fit3.sha256'), 'utf8').trim().split('\n').map(line => {
  const [digest, path] = line.split('  ')
  const source = join(fit3Source, path)
  if (realpathSync(source) !== source) throw new Error('Fit3 SDK file resolves through a symlink: ' + path)
  const bytes = readFileSync(source)
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('Fit3 SDK file differs from the pinned copy: ' + path)
  }
  return { path, bytes }
})

function snapshot(upstream, directory) {
  cpSync(upstream, directory, {
    recursive: true, verbatimSymlinks: true, filter: path => path !== join(upstream, '.git'),
  })
  const claude = join(directory, 'CLAUDE.md')
  const instructions = readFileSync(claude, 'utf8').trimEnd()
  writeFileSync(join(directory, 'AGENTS.md'), [
    'These instructions apply to every coding agent.', '', instructions, '',
    '## Fit3', '', 'For work under `fit3/`, read `fit3/sdk/README.md`.', '',
  ].join('\n'))
  writeFileSync(claude, 'See [AGENTS.md](AGENTS.md).\n')
  for (const { path, bytes } of fit3) {
    const target = join(directory, 'fit3', path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, bytes)
  }
  git(directory, 'init', '--quiet', '--template=', '--initial-branch=main', '--object-format=sha1')
  git(directory, 'add', '--force', '--all')
  const tree = git(directory, 'write-tree')
  const hash = git(directory, 'commit-tree', tree, '-m', 'OpenGym evaluation snapshot')
  git(directory, 'update-ref', 'refs/heads/main', hash)
  return hash
}

mkdirSync(dirname(out), { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), 'opengym-source-'))
const staging = mkdtempSync(join(dirname(out), '.opengym-snapshots-'))
try {
  const upstream = join(scratch, 'upstream')
  git(scratch, 'clone', '--quiet', '--no-checkout', '--single-branch', '--filter=blob:none', upstreamUrl, upstream)
  git(upstream, 'sparse-checkout', 'set', '--no-cone', '/*', '!/catalogue/media/')
  git(upstream, 'checkout', '--quiet', '--detach', revision)
  if (existsSync(join(upstream, 'catalogue/media'))) throw new Error('The excluded catalogue media is present.')
  const first = snapshot(upstream, join(staging, 'chain-1'))
  git(upstream, 'revert', '--no-commit', ...reverts)
  const second = snapshot(upstream, join(staging, 'chain-2'))
  const hashes = [['chain-1', first], ['chain-2', second]]
  if (existsSync(out)) {
    for (const [chain, hash] of hashes) {
      const directory = join(out, chain)
      if (!existsSync(join(directory, '.git')) || git(directory, 'rev-parse', 'HEAD') !== hash ||
          git(directory, 'status', '--porcelain') || git(directory, 'remote')) {
        throw new Error('Choose a new output directory to preserve the existing snapshots.')
      }
    }
  } else {
    renameSync(staging, out)
  }
  for (const [chain, hash] of hashes) console.log(`${chain} ${hash}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
}
