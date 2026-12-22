import { useEffect, useRef, useState } from 'react'
import { tokenFields } from '../prices.js'
import type { PhaseRunUsage, UsageResponse, UsageTotal } from '../usage.js'
import type { WorkResponse } from '../work.js'
import { usageAmount, usageLine, usagePlan } from '../mobile/protocol.js'

const number = new Intl.NumberFormat('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const tokens = (total: UsageTotal) => tokenFields.reduce((sum, field) => sum + total[field], 0)
const unknown = (total: UsageTotal) => total.unknownSteps ? ` (${total.unknownSteps} unknown)` : ''
const planMode = (total: UsageTotal) => usagePlan(tokens(total), total.planTokens, total.steps, total.planSteps)
const cost = (total: UsageTotal) => usageAmount(total.estimated, planMode(total))
const costLine = (total: UsageTotal) => usageLine(tokens(total), total.estimated, planMode(total))

export const costLabel = (total: UsageTotal) => {
  const mode = planMode(total)
  if (mode === 'only') return 'Plan'
  if (total.estimated === null) return `≈ ${compact.format(tokens(total))} tokens${unknown(total)}${mode === 'mixed' ? ' + plan' : ''}`
  return `≈ ${cost(total)}` + (mode === 'mixed' ? '' : ' estimated')
}

export function UsageHeader({ total }: { total: UsageTotal }) {
  return <p className="symphonai-usage-total">{costLine(total)}</p>
}

export function PhaseRunCost({ phaseRun }: { phaseRun: PhaseRunUsage }) {
  const cells = (total: UsageTotal) => <>
    {tokenFields.map(field => <td key={field}>{number.format(total[field])}</td>)}
    <td>{cost(total)}</td>
  </>
  return <details className="symphonai-phaseRun-cost">
    <summary>{costLine(phaseRun)}</summary>
    <div className="symphonai-cost-scroll" role="region" aria-label="Cost by role and model" tabIndex={0}>
      <table><thead><tr>{['Role', 'Model', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{phaseRun.byRoleModel.map(row => <tr key={JSON.stringify([row.role, row.provider, row.model])}>
          <th scope="row">{row.role[0]?.toUpperCase()}{row.role.slice(1)}</th><td>{row.model}</td>{cells(row)}
        </tr>)}</tbody>
        <tfoot><tr><th scope="row" colSpan={2}>Total</th>{cells(phaseRun)}</tr></tfoot>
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
