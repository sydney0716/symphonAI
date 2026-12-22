import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { validateSessionId } from './store.js'

export const CODEX_PROVIDER = 'codex-cli'
export const AGY_PROVIDER = 'agy-cli'
export type CliProviderId = typeof CODEX_PROVIDER | typeof AGY_PROVIDER
export const isCliProvider = (provider?: string): provider is CliProviderId =>
  provider === CODEX_PROVIDER || provider === AGY_PROVIDER

export const tokensSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
})
export type CliTokens = z.infer<typeof tokensSchema>

export const cliUsageRecordSchema = tokensSchema.extend({
  sessionId: z.string().min(1),
  provider: z.enum([CODEX_PROVIDER, AGY_PROVIDER]),
  model: z.string().min(1),
  time: z.number(),
})
export type CliUsageRecord = z.infer<typeof cliUsageRecordSchema>

function usageFile(sessionId: string): string {
  return dshHomePath('symphonai', 'cli-usage', `${validateSessionId(sessionId)}.jsonl`)
}

export async function appendCliUsage(sessionId: string, record: CliUsageRecord): Promise<void> {
  const target = usageFile(sessionId)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await appendFile(target, JSON.stringify(record) + '\n', { mode: 0o600 })
}

export async function readCliUsage(sessionId: string): Promise<CliUsageRecord[]> {
  try {
    const raw = await readFile(usageFile(sessionId), 'utf8')
    const records: CliUsageRecord[] = []
    for (const line of raw.split(/\r?\n/u)) {
      if (!line.trim()) continue
      try {
        const parsed = cliUsageRecordSchema.safeParse(JSON.parse(line))
        if (parsed.success) records.push(parsed.data)
      } catch { /* Ignore incomplete trailing lines. */ }
    }
    return records.sort((a, b) => a.time - b.time)
  } catch {
    return []
  }
}
