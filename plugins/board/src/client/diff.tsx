import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { InlineWarning } from './inline-warning.js'
import { useState } from 'react'
import { LoadingStatus, Skeleton } from './skeleton.js'
import type { DiffResult } from '../diff.js'

export function Changes({ session, item }: { session: string; item: string }) {
  const [result, setResult] = useState<DiffResult>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function load() {
    setLoading(true)
    setError('')
    try {
      const url = new URL('symphonai/diff', document.baseURI)
      url.search = new URLSearchParams({ session, item }).toString()
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) {
        const body = await response.text()
        let reason = body || response.statusText
        try { reason = JSON.parse(body).message ?? reason } catch { /* Plain text rejection. */ }
        throw new Error(reason)
      }
      setResult(await response.json())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }
  return <details onToggle={event => {
    if (event.currentTarget.open && !result && !loading) void load()
  }}>
    <summary>Changes<InlineWarning message={error ? `Changes could not be loaded. ${error}` : undefined}/></summary>
    <LoadingStatus active={loading}>Loading changes</LoadingStatus>
    {loading && <div aria-busy="true">
      <div className="symphonai-skeleton-control"><Skeleton width="60%"/></div>
      <div className="symphonai-skeleton-control"><Skeleton width="45%"/></div>
    </div>}
    {result?.note && <p>{result.note}</p>}
    {result?.files.map((file, index) => {
      const counts = [file.added ? '+' + file.added : '', file.removed ? '−' + file.removed : ''].filter(Boolean).join(' ')
      const stats = file.binary ? 'binary' : [file.status === 'changed' ? '' : file.status, counts].filter(Boolean).join(', ')
      const lines = file.patch?.split('\n') ?? []
      return <details key={index} open={lines.length > 0 && lines.length <= 300}>
        <summary>{file.path}{stats && ' (' + stats + ')'}</summary>
        {file.patch && <CodeBlock code={file.patch} lang="diff" lineNumbers showHeader={false}
          copyLabel="Copy" copiedLabel="Copied"/>}
        {file.cut && <p>Diff cut here.</p>}
      </details>
    })}
  </details>
}
