import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const absent = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }
const owned = '.symphonai-home'
export const defaultHomeName = '.symphonai-app'
export class HomeOwnershipError extends Error {}

export async function prepareHome(home: string, requireMarker: boolean | undefined, log: (line: string) => void) {
  const destination = await lstat(home).catch(absent)
  if (requireMarker && destination && (!destination.isDirectory() || !(await lstat(join(home, owned)).catch(absent))?.isFile())) {
    const message = `~/${defaultHomeName} exists but was not made by SymphonAI. Move it away, or set DSH_HOME.`
    log(message)
    throw new HomeOwnershipError(message)
  }
  if (destination) return
  await mkdir(home, { mode: 0o700, recursive: !requireMarker })
  if (requireMarker) await writeFile(join(home, owned), '', { mode: 0o600, flag: 'wx' })
}
