import { RoleSettingsView, type RolesForm } from './settings.js'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { useEffect } from 'react'
import { useWork } from './use-work.js'
import { agentName } from './presentation.js'
import { registerChat } from './chat.js'
import type { BoardSnapshot, Entry } from '../work.js'

import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

const ID = '@symphonai/board'
const KIND = 'symphonai-agents'

// Retaining a parent while viewing an agent keeps the authoritative catalog live.
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { symphonaiAgents: unknown }
}

type SessionProps = ScopeStandardProps<'session'>
export interface Actions {
  rolesForm: RolesForm
  openAgents(): void
  openAgent(address: SubagentAddress): void
  retainLeader(id: SessionId): () => void
}

function useAgents({ sessionId, useSession, useSessions, useSessionStatus }: SessionProps) {
  const address = useSession(state => state.subagent?.address)
  const summaries = useSessions(state => state.byId)
  const projections = useSessions(state => state.projectionsBySession)
  const statuses = useSessionStatus(value => value)
  const root = address?.parentSessionId
    ?? (summaries[sessionId]?.origin === 'subagent' ? summaries[sessionId]?.parentId : undefined)
    ?? sessionId
  const projection = projections[root]
  const agents = (projection?.values.subagentCatalog ?? [])
    .filter(entry => entry.mode === 'continuable')
    .map(entry => ({
      id: entry.id,
      label: entry.label ?? entry.id,
      running: statuses.get(entry.id)?.running === true,
    }))
  return { root, agents, projection, sessionId }
}

function AgentsAction(props: SessionProps & Actions) {
  const { root, agents } = useAgents(props)
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  const running = agents.filter(agent => agent.running).length
  return <button type="button" className="symphonai-agents-action" onClick={props.openAgents}
    aria-label={running > 0 ? `Agents, ${running} running` : 'Agents'}>
    Agents{running > 0 ? ` · ${running} running` : ''}
  </button>
}

function WorkEntry(props: { entry: Entry; waiting: boolean }) {
  const entry = props.entry
  return <section id={`symphonai-${entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id ?? entry.id}`}>
    {entry.deliveries?.length ? <p className="symphonai-message-size">{entry.deliveries.map((delivery, index) => <span key={index}>{index ? ' · ' : ''}{delivery.kind}: {Math.ceil(delivery.characters / 4)} ≈ tokens</span>)}</p> : <p className="symphonai-message-size">≈ tokens: not measured (older or undelivered work)</p>}
    <WorkEntryBody {...props} />
  </section>
}

function WorkEntryBody({ entry, waiting }: { entry: Entry; waiting: boolean }) {
  if (entry.planning) return <article className="symphonai-work-entry">
    <h3>{entry.plan_id ?? 'Planning request'}{entry.follows ? ` · Follow-up to ${entry.follows}` : ''}</h3>
    <h4>Goal</h4><p>{entry.planning.goal}</p>
    {entry.planning.context ? <><h4>Context</h4><p>{entry.planning.context}</p></> : null}
    {entry.error ? <p role="status">{entry.error}</p> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}</p>{note.error ? <p role="status">{note.error}</p> : null}</div>)}
    {entry.plan ? <section aria-label="Plan"><h4>Summary</h4><p>{entry.plan.summary}</p>
      {entry.plan.outcome ? <><h4>Outcome</h4><p>{entry.plan.outcome}</p></> : null}
      {entry.plan.verification ? <><h4>How it will be checked</h4><p>{entry.plan.verification}</p></> : null}
      {entry.plan.assumptions?.length ? <><h4>Assumptions</h4><ul>{entry.plan.assumptions.map((value,index)=><li key={index}>{value}</li>)}</ul></> : null}
      {entry.plan.shared ? <><h4>Shared ({entry.plan_id})</h4><p>{entry.plan.shared}</p></> : null}
      <p role="status">{entry.plan.decision?.state === 'approved' ? 'Approved' : entry.plan.decision?.state === 'cancelled' ? 'Cancelled' : entry.plan.decision?.state === 'revise' ? entry.plan.decision.note ? `Keep planning: ${entry.plan.decision.note}` : 'Keep planning' : 'Waiting for approval'}</p>
      <ol>{entry.plan.drafts.map((draft, index) => <li key={index}>
        <h4>{entry.plan_id}.{index + 1} · {draft.description}</h4>
        <p>{draft.sent_as ? `Sent as ${draft.sent_as}` : entry.plan!.decision?.state === 'cancelled' ? 'Cancelled' : entry.plan!.decision?.state === 'approved' ? 'Approved; not sent' : 'Waiting for approval'}</p>
        <p>Goal: {draft.goal}</p><p>Edit only: {draft.edit}</p>
        {draft.do_not_touch ? <p>Do not touch: {draft.do_not_touch}</p> : null}
        <p>{draft.after?.length ? `After: ${draft.after.map(number => `${entry.plan_id}.${number}`).join(', ')}` : 'Independent; may run alongside other ready drafts.'}</p>
        {draft.context ? <p>Context: {draft.context}</p> : null}{draft.contract ? <p>Contract: {draft.contract}</p> : null}
        <h4>Acceptance criteria</h4><ol>{draft.acceptance_criteria.map((criterion, number) => <li key={number}>{criterion}</li>)}</ol>
        <h4>Checks</h4>{draft.checks?.length ? <ol>{draft.checks.map((check, number) => <li key={number}>{check}</li>)}</ol> : <p>{draft.no_checks ?? 'No checks'}</p>}
        {draft.cwd ? <p>Directory: {draft.cwd}</p> : null}
      </li>)}</ol>
    </section> : entry.unformatted ? <><h4>Unformatted plan</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for plan' : 'No plan was submitted.'}</p>}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
  </article>
  if (entry.review) return <article className="symphonai-work-entry">
    <h3>{entry.review_id ?? 'Review'} · Round {entry.review.round} of 2</h3>
    <h4>Specs</h4><p>{entry.review.spec_ids.join(', ')}</p>
    {entry.review.context ? <><h4>Context</h4><p>{entry.review.context}</p></> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}</p>{note.error ? <p role="status">{note.error}</p> : null}</div>)}
    {entry.error ? <p role="status">{entry.error}</p> : null}
    {entry.cap_notice ? <p role="status">Review cap reached. Remaining must-fix findings go to the person.</p> : null}
    {entry.findings !== undefined ? entry.findings.length ? <ol>{[...entry.findings].sort((a, b) => Number(b.severity === 'must_fix') - Number(a.severity === 'must_fix')).map((finding, index) => <li key={index}>
      <h4>{finding.severity} · {finding.spec_id}</h4><p>{finding.finding}</p><p>{finding.evidence}</p>
    </li>)}</ol> : <p>No findings.</p> : entry.unformatted ? <><h4>Unformatted review</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for review' : 'No review was submitted.'}</p>}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
  </article>
  if (entry.question) return <article className="symphonai-work-entry">
    <h3>{entry.question_id ?? 'Question'}{entry.follows ? ` · Follow-up to ${entry.follows}` : ''}</h3>
    <h4>Question</h4><p>{entry.question.question}</p>
    {entry.question.context ? <><h4>Context</h4><p>{entry.question.context}</p></> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}</p>{note.error ? <p role="status">{note.error}</p> : null}</div>)}
    {entry.error ? <p role="status">{entry.error}</p> : null}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
    {entry.answer ? <section aria-label="Answer"><h4>Answer</h4><p>{entry.answer.answer}</p>
      {entry.answer.references?.length ? <><h4>References</h4><ul>{entry.answer.references.map((reference, index) => <li key={index}>{reference}</li>)}</ul></> : null}
    </section> : entry.unformatted ? <><h4>Unformatted answer</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for answer' : 'No answer was submitted.'}</p>}
  </article>
  const show = (field: string) => !entry.own_fields || entry.own_fields.includes(field)
  return <article className="symphonai-work-entry">
    <h3>{entry.stopped ? 'stopped · ' : ''}{entry.spec_id ? `${entry.spec_id} · ` : ''}{entry.spec?.description ?? 'Follow-up'}</h3>
    {entry.follows ? <p><a href={`#symphonai-${entry.follows}`}>Parent {entry.follows}</a></p> : null}
    {entry.request !== undefined && (!entry.follows || entry.request_changed) ? <><h4>Request</h4><blockquote><p>{entry.request}</p></blockquote></> : null}
    {entry.spec ? <>
      <h4>Goal</h4><p>{entry.spec.goal}</p>
      {show('edit') || show('do_not_touch') ? <><h4>Scope</h4>{'edit' in entry.spec ? <>{show('edit') ? <p>Edit only: {entry.spec.edit}</p> : null}{show('do_not_touch') && entry.spec.do_not_touch ? <p>Do not touch: {entry.spec.do_not_touch}</p> : null}</> : <p>{entry.spec.scope}</p>}</> : null}
      {show('context') && entry.spec.context ? <><h4>Context</h4><p>{entry.spec.context}</p></> : null}
      {show('contract') && entry.spec.contract ? <><h4>Contract</h4><p>{entry.spec.contract}</p></> : null}
      <h4>Acceptance criteria</h4>{Array.isArray(entry.spec.acceptance_criteria) ? <ol>{entry.spec.acceptance_criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ol> : <p>{entry.spec.acceptance_criteria}</p>}
      {'edit' in entry.spec ? entry.spec.checks?.length ? <><h4>Checks</h4><ol>{entry.spec.checks.map((check, index) => <li key={index}>{check}</li>)}</ol></> : entry.spec.no_checks ? <><h4>Checks</h4><p>{entry.spec.no_checks}</p></> : null
        : entry.spec.validation ? <><h4>Validation</h4><p>{entry.spec.validation}</p></> : null}
      {show('cwd') && entry.spec.cwd ? <p>Directory: {entry.spec.cwd}</p> : null}</> : <p>{entry.follow_up}</p>}
    {entry.notes?.length ? <section aria-label="Notes"><h4>Notes</h4>{entry.notes.map(note => <div key={note.id}><p>{note.text}</p>{note.error ? <p role="status">{note.error}</p> : null}</div>)}</section> : null}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
    {entry.error ? <p role="status">{entry.error}</p> : null}
    {entry.report ? <section aria-label="Report"><h3>Report</h3><h4>Outcome</h4><p>{entry.report.outcome ?? 'completed'}</p>
      {'criteria' in entry.report ? <>
        <h4>Acceptance criteria</h4><ol>{entry.report.criteria.map(item => <li key={item.number} value={item.number}><span aria-label={item.met ? 'Met' : 'Not met'}>{item.met ? '✓' : '✗'}</span> {item.evidence}</li>)}</ol>
        {entry.report.checks?.length ? <><h4>Checks</h4><ol>{entry.report.checks.map(item => <li key={item.number} value={item.number}>{'source' in item ? <details><summary>{item.passed ? '✓' : '✗'} Run by the system: {item.command}</summary><p>{item.timed_out ? 'Timeout' : item.aborted ? 'Cancelled' : `Exit code: ${item.exit_code ?? 'unavailable'}`}</p><pre>{item.output}</pre></details> : <><span aria-label={item.passed ? 'Passed' : 'Failed'}>{item.passed ? '✓' : '✗'}</span> Agent-claimed: {item.evidence}</>}</li>)}</ol></> : <p>{entry.spec && 'no_checks' in entry.spec && entry.spec.no_checks ? entry.spec.no_checks : 'No checks'}</p>}
      </> : null}
      <h4>Summary</h4><p>{entry.report.summary}</p>
      <h4>Changed files</h4>{entry.report.changed_files.length ? <ul>{entry.report.changed_files.map((file, index) => <li key={index}>{file}</li>)}</ul> : <p>None.</p>}
      {'validation' in entry.report ? <><h4>Validation</h4><p>{entry.report.validation}</p><h4>Acceptance criteria</h4><p>{entry.report.acceptance_criteria}</p></> : null}
      {entry.report.risks_and_notes ? <><h4>Risks and notes</h4><p>{entry.report.risks_and_notes}</p></> : null}
    </section> : entry.unformatted ? <section><h3>Unformatted report</h3><p>{entry.unformatted}</p></section>
      : <p role="status">{waiting && !entry.error ? 'Waiting for report' : 'No report was submitted.'}</p>}
  </article>
}

function QueueRows({ snapshot, target }: { snapshot?: BoardSnapshot; target?: string }) {
  const waiting = (snapshot?.queue ?? []).filter(item => item.state === 'queued').sort((a,b) => a.queued_at-b.queued_at)
  return <>{(snapshot?.queue ?? []).filter(item => item.state !== 'delivered' && item.target_agent === target).map(item => <section key={item.id}>
    <h3>{item.work_id} · {item.state}{item.state === 'queued' ? ` · ${waiting.findIndex(value => value.id === item.id)+1} in queue` : ''}</h3>
    <p>{item.reason}</p><WorkEntry entry={item.entry} waiting={false}/>
  </section>)}</>
}

function AgentsPanel(props: ScopeStandardProps<'session'> & Actions) {
  const { root, agents, projection, sessionId } = useAgents(props)
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  const { snapshot, unavailable } = useWork(root)
  const rows = [...agents.filter(agent => agent.id !== root), ...(snapshot?.agents.filter(saved => saved.role !== 'leader' && !agents.some(agent => agent.id === saved.id)).map(saved => ({ id: saved.id as SessionId, label: saved.label, running: false })) ?? [])]
  return <section className="symphonai-agents-panel" aria-label="Agents">
    <h2>Agents</h2>
    {snapshot ? <p className="symphonai-message-size">Conversation total: {Math.ceil([...snapshot.agents, { entries: (snapshot.queue ?? []).filter(item => item.state !== 'delivered').map(item => item.entry) }].reduce((total, agent) => total + agent.entries.reduce((total, entry) => total + (entry.deliveries?.reduce((total, item) => total + item.characters, 0) ?? 0), 0), 0) / 4)} ≈ tokens (measured deliveries only)</p> : null}
    <div className="symphonai-agents-leader">
      <strong>Leader</strong>
      <span>{sessionId === root ? 'Current conversation' : 'Leader conversation'}</span>
    </div>
    {snapshot?.agents.find(agent => agent.id === root)?.entries.filter(entry => entry.plan).map(entry => <WorkEntry key={entry.id} entry={entry} waiting={false}/>)}
    {projection?.state === 'error'
      ? <p role="status">Unable to load agents.</p>
      : projection === undefined || (projection.state === 'loading' && rows.length === 0)
        ? <p role="status">Loading agents…</p>
        : rows.length === 0 ? <p>No agents yet.</p> : null}
    {unavailable ? <p role="status">Work history is unavailable.</p> : snapshot?.error ? <p role="status">{snapshot.error}</p> : null}
    <ul>
      {rows.map(agent => <li key={agent.id}>
        <details>
          <summary className="symphonai-agents-row" aria-current={agent.id === sessionId ? 'page' : undefined}>
            <span className="symphonai-agents-label">{(() => { const saved = snapshot?.agents.find(value => value.id === agent.id); return saved ? `${agentName(saved, snapshot!.agents.indexOf(saved))} · ${(() => { const entry = saved.entries.findLast(entry => entry.spec || entry.question || entry.review || entry.planning); return entry?.planning?.goal ?? entry?.spec?.description ?? entry?.question?.question ?? (entry?.review ? `Review ${entry.review.spec_ids.join(', ')}` : '') })()}` : agent.label })()}</span>
            <span className="symphonai-agents-status">{agent.running ? '● Running' : '○ Idle'}</span>
          </summary>
          {snapshot?.agents.find(saved => saved.id === agent.id)?.role !== 'planner' ? <button type="button" onClick={() => props.openAgent({ parentSessionId: root, childSessionId: agent.id, mode: 'continuable' })}>Open conversation</button> : null}
          {snapshot?.agents.find(saved => saved.id === agent.id)?.entries.map((entry, index, entries) => <WorkEntry key={entry.id} entry={entry} waiting={agent.running && index === entries.length - 1} />)}
          <QueueRows snapshot={snapshot} target={agent.id}/>
          {snapshot === undefined && !unavailable ? <p>Loading work history…</p> : null}
        </details>
      </li>)}
    </ul>
    {snapshot?.queue?.some(item => item.state !== 'delivered' && !item.target_agent) ? <section><h3>Waiting</h3><QueueRows snapshot={snapshot}/></section> : null}
    {snapshot?.stop?.active ? <p role="status">stopped by you · {new Date(snapshot.stop.time).toLocaleString()}</p> : null}
    {snapshot?.loops?.map(loop => <section key={loop.id}><h3>{loop.id} · {loop.merged ? `Merged into ${loop.merged.into}${loop.merged.branch_deleted ? ' · branch removed' : ''}` : loop.state === 'kept' ? `Finished on ${loop.branch}` : `${loop.branch} · ${loop.state}`}{loop.resumed ? ' · resumed' : ''}</h3>{loop.unknown_worktrees?.map(path => <p key={path}>unknown worktree · {path}</p>)}{loop.decision ? <p>Decision: {loop.decision}</p> : null}{loop.final_checks?.map((check,index) => <p key={`check-${index}`}>{check.passed ? '✓' : '✗'} {check.command} · exit {check.exit_code ?? '—'}<br />{check.output}</p>)}{loop.reason ? <p>{loop.reason}</p> : null}{loop.warnings?.map((warning,index) => <p key={index}>{warning}</p>)}<ul>{snapshot.agents.flatMap(agent => agent.entries).filter(entry => entry.loop_id === loop.id).map(entry => <li key={entry.id}>{entry.spec_id ?? entry.review_id ?? 'Work'}{entry.stopped ? ' · stopped' : entry.continuing ? ' · continuing' : ''}{entry.worktree && !entry.worktree_removed ? ` · ${entry.worktree}` : ''}{entry.commit ? ` · commit ${entry.commit}` : ''}</li>)}</ul></section>)}
    <RoleSettingsView form={props.rolesForm} />
  </section>
}

const styles = `
.symphonai-agents-action{font:inherit;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:7px;padding:5px 9px;cursor:pointer;white-space:normal}
.symphonai-agents-panel{box-sizing:border-box;padding:16px;color:inherit;font:inherit;overflow:auto;min-width:0;height:100%}
.symphonai-role-settings{margin-top:24px;border-top:1px solid color-mix(in srgb,currentColor 15%,transparent);padding-top:12px}
.symphonai-role-settings fieldset{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0;min-width:0}
.symphonai-role-settings label{display:flex;align-items:center;gap:6px;min-width:0}
.symphonai-role-settings select{max-width:100%;min-width:0;font:inherit;color:inherit;background:var(--dsh-surface,Canvas)}
.symphonai-role-settings p{font-size:12px}
.symphonai-agents-panel h2{font-size:16px;line-height:1.4;margin:0 0 16px}
.symphonai-agents-leader{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;padding:12px 0;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent)}
.symphonai-agents-leader span,.symphonai-agents-status{font-size:12px;opacity:.75}
.symphonai-agents-panel ul{list-style:none;padding:0;margin:8px 0}
.symphonai-agents-panel li{margin:4px 0}
.symphonai-agents-row{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:8px;box-sizing:border-box;width:100%;padding:12px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.symphonai-agents-row:hover,.symphonai-agents-row[aria-current]{background:color-mix(in srgb,currentColor 8%,transparent)}
.symphonai-agents-label{overflow-wrap:anywhere;min-width:0;flex:1 1 110px}
.symphonai-agents-status{white-space:nowrap}
.symphonai-message-size{font-size:12px;opacity:.75;overflow-wrap:anywhere}
.symphonai-work-entry{padding:10px 0;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent);overflow-wrap:anywhere}
.symphonai-work-entry h3{font-size:14px;margin:12px 0 8px}
.symphonai-work-entry h4{font-size:13px;margin:10px 0 4px}
.symphonai-work-entry p{white-space:pre-wrap;font-size:13px;line-height:1.5;margin:4px 0}
.symphonai-work-entry ol{list-style:decimal;padding-left:22px}
.symphonai-work-entry ul{list-style:disc;padding-left:18px}
.symphonai-status-strip{box-sizing:border-box;flex:none;display:flex;align-items:center;gap:12px;width:calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));max-width:calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));margin:0 auto;padding:6px var(--dsh-composer-dock-inset);white-space:nowrap;overflow-x:auto;overflow-y:hidden}
.symphonai-status-strip button{flex-shrink:0;display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;padding:3px;cursor:pointer}
.symphonai-show-activity{margin-left:auto}
.symphonai-status-spinner{display:inline-flex;animation:symphonai-status-spin 1s linear infinite}
@keyframes symphonai-status-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.symphonai-status-spinner{animation:none}}
.symphonai-status-strip button:focus-visible,.symphonai-agents-action:focus-visible,.symphonai-agents-row:focus-visible{outline:2px solid currentColor;outline-offset:2px}
`

export const inject = ['uiConversation', 'slots', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'configForms']
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.symphonaiBoard = ''
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  })
  const actions: Actions = {
    rolesForm: ctx.configForms.get('symphonai-board'),
    openAgents: () => ctx.sidebarRight.openTab(KIND),
    openAgent: address => ctx.uiWorkspace.openSession(address),
    retainLeader: id => {
      const reference = (ctx.sessions as unknown as ISessions).retain(id, { source: 'symphonaiAgents' })
      return () => reference.release()
    },
  }
  registerChat(ctx, actions)
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID, kind: KIND, title: () => 'Agents',
    guide: [{ id: 'agents', order: 10, title: () => 'Agents', description: () => 'Leader and agents in this conversation' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID, inject: () => actions,
  }, AgentsPanel))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'subagent-catalog', priority: -10, order: 10,
    inject: () => actions,
  }, AgentsAction))
}
