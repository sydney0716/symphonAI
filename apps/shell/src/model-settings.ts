import { lstat, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const modelRows = new Set(['llm-pi-ai', 'agent-default-model', 'ui-settings-account', 'symphonai-board'])
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }

export type PatchRow = { id?: string; insert?: PatchRow[]; [key: string]: unknown }
class YamlExpression { constructor(readonly text: string) {} }
export function patchCodec(anchor: string) {
  // Use the YAML parser already shipped with the pinned CLI.
  const require = createRequire(anchor)
  const yaml = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))('js-yaml') as {
    Type: new (tag: string, options: object) => object
    JSON_SCHEMA: { extend(types: object[]): object }
    load(text: string, options: object): unknown
    dump(value: unknown, options: object): string
  }
  const schema = yaml.JSON_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: (value: string) => new YamlExpression(value),
    instanceOf: YamlExpression, represent: (value: YamlExpression) => value.text,
  })])
  return {
    parse(text: string): PatchRow[] {
      const rows = yaml.load(text, { schema })
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error('Expected a patch list.')
      }
      return rows
    },
    dump: (rows: PatchRow[]) => yaml.dump(rows, { schema, lineWidth: -1 }),
  }
}

function containsCredential(value: unknown, key = '', seen = new Set<object>()): boolean {
  if (value instanceof YamlExpression) return true
  const field = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  if (typeof value === 'string') {
    if (/(?:env|ref)$/.test(field) && /(?:key|token|secret|credential|password)/.test(field)) {
      return !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
    }
    if (/^(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ[A-Za-z0-9_-]+\.)|^(?:Bearer|Basic)\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(value)) return true
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      const url = URL.parse(value)
      if (url && (url.username || url.password || [...url.searchParams.keys()].some(name =>
        /key|token|secret|password|credential|signature/i.test(name)))) return true
    }
  }
  if (value == null || value === '') return false
  if (/(?:apikey|authorization|credential(?:s|value)?|cookie|password|passwd|secret|token|privatekey)$/.test(field)) return true
  if (typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  return Object.entries(value).some(([name, child]) => containsCredential(child, name, seen))
}

export function selectModelRows(rows: PatchRow[]) {
    const copied: PatchRow[] = []
    const ids = new Set<string>()
    const select = (row: PatchRow) => {
      if (!row?.id || !modelRows.has(row.id)) return false
      if (containsCredential(row)) throw new Error(`Desktop model settings import stopped at ${row.id}. Use a credential reference in Desktop Settings.`)
      ids.add(row.id)
      return true
    }
    for (const row of rows) {
      if (Array.isArray(row.insert)) {
        const insert = row.insert.filter(select)
        if (insert.length) copied.push({ id: row.id, insert })
      } else if (select(row)) copied.push(row)
    }
    return { copied, ids }
}
export async function exportedModelRows(file: string, anchor: string) {
  const info = await lstat(file).catch(missing)
  if (!info) return []
  if (!info.isFile()) throw new Error('Expected a regular profile patch.')
  const codec = patchCodec(anchor)
  let rows: PatchRow[]
  try { rows = codec.parse(await readFile(file, 'utf8')) }
  catch { throw new Error('Cannot read the local profile model settings.') }
  return selectModelRows(rows).copied
}
