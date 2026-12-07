import { appendFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'

type Outcome =
  | { outcome: 'completed' | 'aborted' }
  | { outcome: 'error'; errorCode: string }

export const name = 'symphonai-eval-ledger'
export const inject = ['llm', 'sessions']

export function apply(ctx: Context) {
  const file = process.env.SYMPHONAI_USAGE_LEDGER
  if (!file) return
  const logger = ctx.logger(name)
  let pending = Promise.resolve()

  // Recheck the llm/stream hook and its chunk protocol on every Harness upgrade.
  ctx.on('llm/stream', async function* (options, next) {
    const startedAt = new Date().toISOString()
    const start = performance.now()
    const { provider, model, reasoningEffort, sessionId, signal } = options
    const purpose = options.purpose ?? (isAgentLoopRequest(options) ? 'agent-loop' : 'unspecified')
    const agentPreset = sessionId === undefined ? undefined : ctx.sessions.get(sessionId)?.header.agentPreset
    let usage: TokenUsage | undefined
    let outcome: Outcome = { outcome: 'aborted' }
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage') {
          const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens } = chunk.usage
          usage = { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens }
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error') {
            outcome = { outcome: 'error', errorCode: chunk.reason.failure.code }
          } else {
            outcome = { outcome: chunk.reason.kind === 'aborted' ? 'aborted' : 'completed' }
          }
        }
        yield chunk
      }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      outcome = signal?.aborted
        ? { outcome: 'aborted' }
        : { outcome: 'error', errorCode: typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(code) ? code : 'UNKNOWN' }
      throw error
    } finally {
      const line = JSON.stringify({
        startedAt, durationMs: performance.now() - start, provider, model, reasoningEffort,
        purpose, sessionId, agentPreset, usage, ...outcome,
      }) + '\n'
      pending = pending.then(async () => {
        try {
          await appendFile(file, line, { mode: 0o600 })
        } catch {
          logger.warn('Could not append an evaluation usage record.')
        }
      })
      await pending
    }
  }, { global: true, prepend: true })
}
