import { constants, createWriteStream } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

const absent = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }
const exists = (error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error }
const migrated = '.migrated-from-dsh'
const extrasMigrated = '.migrated-attachments-and-workspace'
const owned = '.symphonai-home'
export const defaultHomeName = '.symphonai-app'
export const migrationNotice = `Enter your API keys in Settings. SymphonAI keeps its own data in ~/${defaultHomeName}.`
export const pendingNotice = '.migration-notice-pending'
export class HomeMigrationError extends Error {}

export async function inspectHome(home: string, legacy: string | undefined, log: (line: string) => void) {
  const destination = await lstat(home).catch(absent)
  if (legacy && destination && (!destination.isDirectory() || !(await lstat(join(home, owned)).catch(absent))?.isFile())) {
    const message = `~/${defaultHomeName} exists but was not made by SymphonAI. Move it away, or set DSH_HOME.`
    log(message)
    throw new HomeMigrationError(message)
  }
  return destination
}

async function copyRegularFile(from: string, to: string) {
  const file = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) throw new Error('Expected a regular data file.')
    await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(to, { flags: 'wx', mode: 0o600 }))
  } finally { await file.close() }
}

async function copyTree(from: string, to: string): Promise<number> {
  const source = await lstat(from).catch(absent)
  if (!source) return 0
  if (!source.isDirectory()) throw new Error('Expected a data directory.')
  await mkdir(to, { mode: 0o700 })
  let files = 0
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || /^(?:credentials?|api[-_]?keys?|secrets?|session\.lock)(?:[._-]|$)/i.test(entry.name)) continue
    const input = join(from, entry.name)
    const output = join(to, entry.name)
    if (entry.isDirectory()) files += await copyTree(input, output)
    else if (entry.isFile()) {
      await copyRegularFile(input, output)
      files++
    }
  }
  return files
}

async function stageExtras(legacy: string, staging: string, attachmentsMissing: boolean, workspaceMissing: boolean) {
  const attachments = join(legacy, 'attachments')
  const storages = join(legacy, 'storages')
  const workspace = join(storages, 'workspace.json')
  const hasAttachments = attachmentsMissing && (await lstat(attachments).catch(absent))?.isDirectory()
  const hasWorkspace = workspaceMissing && (await lstat(storages).catch(absent))?.isDirectory()
    && (await lstat(workspace).catch(absent))?.isFile()
  const files = hasAttachments ? await copyTree(attachments, join(staging, 'attachments')) : 0
  if (hasWorkspace) {
    await mkdir(join(staging, 'storages'), { mode: 0o700 })
    await copyRegularFile(workspace, join(staging, 'storages', 'workspace.json'))
  }
  return { hasAttachments, files, hasWorkspace }
}

async function backfill(home: string, legacy: string, log: (line: string) => void) {
  const storages = join(home, 'storages')
  const attachments = join(home, 'attachments')
  const workspace = join(storages, 'workspace.json')
  const storage = await lstat(storages).catch(absent)
  const workspaceMissing = !storage || (storage.isDirectory() && !await lstat(workspace).catch(absent))
  const staging = await mkdtemp(join(home, '.symphonai-migration-'))
  try {
    const staged = await stageExtras(legacy, staging, !await lstat(attachments).catch(absent), workspaceMissing)
    let images = 0
    let workspaces = 0
    if (staged.hasAttachments && await mkdir(attachments, { mode: 0o700 }).then(() => true, error => { exists(error); return false })) {
      // Reserve the name exclusively before renaming over our empty directory.
      try { await rename(join(staging, 'attachments'), attachments) }
      catch (error) { await rmdir(attachments).catch(() => {}); throw error }
      images = staged.files
    }
    if (staged.hasWorkspace) {
      await mkdir(storages, { mode: 0o700 }).catch(exists)
      // Publish a complete file without replacing an existing workspace list.
      if ((await lstat(storages)).isDirectory()) {
        await link(join(staging, 'storages', 'workspace.json'), workspace).then(() => { workspaces = 1 }, exists)
      }
    }
    await writeFile(join(home, extrasMigrated), '', { mode: 0o600, flag: 'wx' }).catch(exists)
    log(`Migrated legacy attachments and workspace (attachment files ${images}, workspace files ${workspaces}).`)
  } finally { await rm(staging, { recursive: true, force: true }) }
}

export async function prepareHome(home: string, legacy: string | undefined,
  copyModels: (staging: string, legacy: string) => Promise<number>, log: (line: string) => void) {
  let staging: string | undefined
  try {
    const destination = await inspectHome(home, legacy, log)
    if (!legacy) { if (!destination) await mkdir(home, { mode: 0o700, recursive: true }); return }
    if (destination && (!(await lstat(join(home, migrated)).catch(absent))?.isFile()
        || await lstat(join(home, extrasMigrated)).catch(absent))) return
    const source = await lstat(legacy).catch(absent)
    if (destination && !source) return
    if (source && !source.isDirectory()) throw new Error('Expected the legacy home to be a directory.')
    if (destination) { await backfill(home, legacy, log); return }
    staging = await mkdtemp(join(dirname(home), '.symphonai-migration-'))
    await writeFile(join(staging, owned), '', { mode: 0o600, flag: 'wx' })
    if (!source) {
      if (await lstat(home).catch(absent)) throw new Error('The destination was created during setup.')
      await rename(staging, home)
      staging = undefined
      return
    }
    const sessions = await copyTree(join(legacy, 'sessions'), join(staging, 'sessions'))
    const work = await copyTree(join(legacy, 'symphonai'), join(staging, 'symphonai'))
    const extras = await stageExtras(legacy, staging, true, true)
    const models = await copyModels(staging, legacy)
    for (const name of [migrated, extrasMigrated, pendingNotice]) {
      await writeFile(join(staging, name), '', { mode: 0o600, flag: 'wx' })
    }
    if (await lstat(home).catch(absent)) throw new Error('The destination was created during migration.')
    await rename(staging, home)
    staging = undefined
    log(`Migrated legacy data (session files ${sessions}, SymphonAI files ${work}, attachment files ${extras.files}, workspace files ${Number(Boolean(extras.hasWorkspace))}, model rows ${models}).`)
  } catch (error) {
    if (error instanceof HomeMigrationError) throw error
    throw new HomeMigrationError('Could not prepare SymphonAI’s data. Check the legacy data and folder permissions, then restart.', { cause: error })
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}
