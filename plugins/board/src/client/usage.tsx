import { useEffect, useRef, useState } from 'react'
import { tokenFields } from '../prices.js'
import type { LoopUsage, UsageResponse, UsageTotal } from '../usage.js'
import type { WorkResponse } from '../work.js'

const number = new Intl.NumberFormat('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const tokens = (total: UsageTotal) => tokenFields.reduce((sum, field) => sum + total[field], 0)
const unknown = (total: UsageTotal) => total.unknownSteps ? ` (${total.unknownSteps} unknown)` : ''
const cost = (total: UsageTotal) => total.estimated === null ? 'Price unknown' : dollars.format(total.estimated)
const costLine = (total: UsageTotal) => `Cost: ${number.format(tokens(total))} tks, ${cost(total)}`

export const costLabel = (total: UsageTotal) => total.estimated === null
  ? `≈ ${compact.format(tokens(total))} tokens${unknown(total)}`
  : `≈ ${dollars.format(total.estimated)} estimated`

export function UsageHeader({ total }: { total: UsageTotal }) {
  return <p className="symphonai-usage-total">{costLine(total)}</p>
}

export function LoopCost({ loop }: { loop: LoopUsage }) {
  const cells = (total: UsageTotal) => <>
    {tokenFields.map(field => <td key={field}>{number.format(total[field])}</td>)}
    <td>{cost(total)}</td>
  </>
  return <details className="symphonai-loop-cost">
    <summary>{costLine(loop)}</summary>
    <div className="symphonai-cost-scroll" role="region" aria-label="Cost by role and model" tabIndex={0}>
      <table><thead><tr>{['Role', 'Model', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{loop.byRoleModel.map(row => <tr key={JSON.stringify([row.role, row.provider, row.model])}>
          <th scope="row">{row.role[0]?.toUpperCase()}{row.role.slice(1)}</th><td>{row.model}</td>{cells(row)}
        </tr>)}</tbody>
        <tfoot><tr><th scope="row" colSpan={2}>Total</th>{cells(loop)}</tr></tfoot>
      </table>
    </div>
  </details>
}

export function useUsage(session: string, snapshot?: WorkResponse): UsageResponse | undefined {
  const [state, setState] = useState<{ session: string; usage: UsageResponse }>()
  const request = useRef<{ session: string; started?: number; controller?: AbortController }>({ session })
  useEffect(() => {
    const current: typeof request.current = { session, started: request.current.session === session ? request.current.started : undefined }
    request.current = current
    return () => current.controller?.abort()
  }, [session])
  useEffect(() => {
    const current = request.current
    if (!snapshot || current.controller || (current.started !== undefined && Date.now() - current.started < 10000)) return
    const controller = new AbortController()
    current.controller = controller
    current.started = Date.now()
    const url = new URL('symphonai/usage', document.baseURI)
    url.searchParams.set('session', session)
    void fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() as Promise<UsageResponse> : undefined)
      .then(usage => { if (usage && !controller.signal.aborted) setState({ session, usage }) })
      .catch(() => {})
      .finally(() => { current.controller = undefined })
  }, [session, snapshot])
  return state?.session === session ? state.usage : undefined
}
