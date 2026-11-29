// Structural service face for the pinned Harness shell API.
export interface CheckShell {
  sandboxMode?: string
  resolve(request: unknown): unknown
  execute(spec: unknown): Promise<{
    readOutput(): { delta: string }
    result(): Promise<{ exitCode: number | null; timedOut: boolean; aborted: boolean }>
  }>
}

export async function runCheck(shell: CheckShell, request: unknown, outputLimit: number) {
  const execution = await shell.execute(shell.resolve(request))
  const result = await execution.result().catch(() => undefined)
  let output = ''
  try { output = execution.readOutput().delta.slice(-outputLimit) }
  catch { /* Handle teardown may retire the reader. */ }
  return { result, output }
}
