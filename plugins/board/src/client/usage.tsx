import { useEffect, useRef, useState } from 'react'
import { tokenFields } from '../prices.js'
import type { LoopUsage, UsageResponse, UsageTotal } from '../usage.js'
import type { WorkResponse } from '../work.js'

const number = new Intl.NumberFormat('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const tokens = (total: UsageTotal) => tokenFields.reduce((sum, field) => sum + total[field], 0)
const priceDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const unknown = (total: UsageTotal) => total.unknownSteps ? ` (${total.unknownSteps} unknown)` : ''

export const costLabel = (total: UsageTotal) => total.estimated === null
  ? `≈ ${compact.format(tokens(total))} tokens${unknown(total)}`
  : `≈ ${dollars.format(total.estimated)} estimated`

export function UsageHeader({ total }: { total: UsageTotal }) {
  return <p className="symphonai-usage-total" title={total.estimated === null && total.unknownSteps === 0
    ? 'Model price overrides are configured in cordis.patch.yml.' : undefined}>
    <span>Conversation total</span>
    <span>{number.format(tokens(total))} tokens{unknown(total)}</span>
    <span>{total.estimated === null ? 'Estimated cost unavailable' : costLabel(total)}</span>
  </p>
}

export function LoopCost({ loop }: { loop: LoopUsage }) {
  const cells = (total: UsageTotal) => <>
    {tokenFields.map(field => <td key={field}>{number.format(total[field])}</td>)}
    <td>{number.format(total.steps)}{unknown(total)}</td>
    <td>{total.estimated === null ? 'Price unknown' : `${dollars.format(total.estimated)} estimated`}</td>
    <td>{total.estimated === null ? '—' : total.priceSources.map(source => source.kind === 'built-in'
      ? `Built-in, as of ${priceDate.format(new Date(source.as_of))}` : source.kind === 'override' ? 'Override' : 'Catalog').join(', ') || '—'}</td>
  </>
  return <section aria-label="Cost">
    <h4>Cost</h4>
    <table><thead><tr>{['Role', 'Model', 'Input', 'Output', 'Cache read', 'Cache write', 'Steps', 'Estimated USD', 'Price source'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{loop.byRoleModel.map(row => <tr key={JSON.stringify([row.role, row.provider, row.model])}>
          <th scope="row">{row.role[0]?.toUpperCase()}{row.role.slice(1)}</th><td>{row.provider} / {row.model}</td>{cells(row)}
        </tr>)}</tbody>
        <tfoot><tr><th scope="row" colSpan={2}>Total</th>{cells(loop)}</tr></tfoot>
    </table>
  </section>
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
