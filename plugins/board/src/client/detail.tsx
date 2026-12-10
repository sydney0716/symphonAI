import { InlineWarning } from './inline-warning.js'
import { PhaseRunCost } from './usage.js'
import type { PhaseRunUsage } from '../usage.js'
import { Fragment, type ReactNode } from 'react'
import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { specMessage } from '../messages.js'
import { isLegacyPlan } from '../plans.js'
import type { Spec } from '../work.js'
import { WorkEntry } from './entry.js'
import { cardWarning, workStateColor } from './presentation.js'
import type { Card } from './lanes.js'

function Collapsed({ title, children }: { title: string; children: ReactNode }) {
  return children ? <details><summary>{title}</summary><p>{children}</p></details> : null
}

function SpecFields({ spec }: { spec: Spec }) {
  return <>
    <h4>Goal</h4><p>{spec.goal}</p>
    <h4>Scope</h4>
    {'edit' in spec ? <>
      <p>Edit only: {spec.edit}</p>
      {spec.do_not_touch && <p>Do not touch: {spec.do_not_touch}</p>}
    </> : <p>{spec.scope}</p>}
    <h4>Acceptance criteria</h4>
    {Array.isArray(spec.acceptance_criteria) ? <ol>{spec.acceptance_criteria.map((value, index) => <li key={index}>{value}</li>)}</ol> : <p>{spec.acceptance_criteria}</p>}
    {'edit' in spec && (spec.checks?.length || spec.no_checks) ? <>
      <h4>Checks</h4>
      {spec.checks?.length ? <ol>{spec.checks.map((check, index) => <li key={index}>{check}</li>)}</ol> : <p>{spec.no_checks}</p>}
    </> : null}
  </>
}

export function CardDetail({ card, cards, open, back, conversation, actions, phaseRunUsage, overviewFor }: {
  card: Card; phaseRunUsage?: PhaseRunUsage; cards: Card[]; session: string; open(id: string): void; back(): void; conversation?(id: string): void; actions?: ReactNode
  overviewFor(id: string): Card['overview']
}) {
  const { entry, phaseRun, queue } = card
  if (entry?.review) return null
  if (entry?.spec) {
    const report = queue ? undefined : entry.report
    const results = report && 'criteria' in report ? new Map(report.criteria.map(item => [item.number, item.met])) : undefined
    const state = overviewFor(card.id) ?? 'Planned'
    const { id, name, followUp, sections } = specMessage(entry, cards.flatMap(item => item.entry ? [item.entry] : []))
    const label = `${id} ${name} (${state})`
    return <article className="symphonai-work-entry" id={`symphonai-${card.id}`}>
      <button onClick={back}>← Back</button>
      <h3 title={label} style={{ color: workStateColor(state) }}><strong>{id}</strong> {name}{followUp && <><br/>{followUp}</>}</h3>
      {sections.map(({ title, body }) => <Fragment key={title}>
        <h4>{title}</h4>
        {Array.isArray(body) ? <ol>{body.map((criterion, index) => {
          const met = results ? results.get(index + 1) : report && index === 0 ? report.outcome === 'completed' : undefined
          return <li key={index} style={{ whiteSpace: 'pre-wrap' }}>{criterion}{met !== undefined &&
            <>{'\u00a0'}<span role="img" aria-label={met ? 'Met' : 'Unmet'}>{met ? '✓' : '✗'}</span></>}</li>
        })}</ol> : <p>{body}</p>}
      </Fragment>)}
      {report && <><h4>Summary</h4><p>{report.summary}</p></>}
    </article>
  }
  const link = (id: string, title: ReactNode = id) => cards.some(card => card.id === id && !card.entry?.review)
    ? <a href={`#symphonai-${id}`} onClick={event => { event.preventDefault(); open(id) }}>{title}</a>
    : <span>{title}</span>
  const plan = entry?.plan
  const legacyPlan = plan && isLegacyPlan(plan)
  if (phaseRun) {
    const title = card.title
    const label = `${title} (${card.state})`
    const specs = cards.filter(item => item.entry?.spec && item.entry.batch_id === phaseRun.batch_id)
    specs.sort((a,b) => Number(a.entry?.draft_id?.split('.')[1] ?? Infinity) - Number(b.entry?.draft_id?.split('.')[1] ?? Infinity))
    return <article className="symphonai-work-entry" id={`symphonai-${card.id}`}>
      <button onClick={back}>← Back</button>
      <h3 title={label} aria-label={label} style={{ color: workStateColor(card.state) }}>{title}</h3>
      {!!specs.length && <><h4>Specs</h4><ul>{specs.map(item => {
        const state = overviewFor(item.id) ?? 'Planned'
        const label = `${item.id} ${item.title} (${state})`
        return <li key={item.id}><a href={`#symphonai-${item.id}`} title={label} aria-label={label}
          style={{ color: workStateColor(state) }} onClick={event => { event.preventDefault(); open(item.id) }}>
          <strong>{item.id}</strong> {item.title}
        </a></li>
      })}</ul></>}
      {!phaseRun.merged && (phaseRun.state === 'kept' && !phaseRun.left ? actions : <div className="symphonai-decisions">
        <button type="button" disabled>Merge</button><button type="button" disabled>Leave on branch</button>
      </div>)}
      {phaseRunUsage && <PhaseRunCost phaseRun={phaseRunUsage}/>}
    </article>
  }
  return <article className="symphonai-work-entry" id={`symphonai-${card.id}`}>
    <button onClick={back}>← Back</button>
    <h3 className="symphonai-split-line"><span><strong>{card.id}</strong> {card.title}<InlineWarning message={cardWarning(card)}/></span>
      <span style={{ color: workStateColor(card.state) }} title={[card.status, queue && queue.state !== 'blocked' && queue.reason].filter(Boolean).join('\n')}>{card.state}</span>
    </h3>
    {card.owner && conversation && <button onClick={() => conversation(card.owner!)}>Open conversation</button>}
    {actions}
    {entry?.follows && <p>Parent {link(entry.follows)}</p>}
    {entry?.question && <>
      <p>{entry.question.question}</p>
      <Collapsed title="Context">{entry.question.context}</Collapsed>
      {entry.answer && <><h4>Answer</h4><p>{entry.answer.answer}</p>{entry.answer.references?.map((ref,index) => <p key={index}>{ref}</p>)}</>}
    </>}
    {plan && <>
      {plan.outcome && <p>{plan.outcome}</p>}
      {plan.verification && <p><strong>How it will be checked:</strong> {plan.verification}</p>}
      {!legacyPlan && plan.setup && <><h4>Setup</h4><CodeBlock code={plan.setup} showHeader={false} copyLabel="Copy" copiedLabel="Copied"/></>}
      {!!plan.assumptions?.length && <p><strong>Assumptions:</strong> {plan.assumptions.join('; ')}</p>}
      {plan.decision && <><p>{plan.decision.state === 'revise' ? 'Keep planning' : plan.decision.state === 'approved' ? 'Approved' : 'Cancelled'}</p>
        {plan.decision.note && <p>{plan.decision.note}</p>}</>}
      {legacyPlan && <h4>Steps</h4>}
      {plan.drafts.map((draft,index) => <section key={index}>
        <h4 className="symphonai-work-columns">
          <strong>{entry.plan_id}.{index + 1}</strong>
          <span>{draft.description}</span>
          {legacyPlan && <span>{draft.after?.length ? 'After ' + draft.after.map(number => `${entry.plan_id}.${number}`).join(', ') : 'Independent'}</span>}
        </h4>
        {draft.sent_as && <p>{link(draft.sent_as, 'Open ' + draft.sent_as)}</p>}
        {legacyPlan ? <details><summary>{draft.description}</summary><SpecFields spec={draft}/><p>{draft.context}</p><p>{draft.contract}</p>{draft.cwd && <p>{draft.cwd}</p>}</details> : <>
          <SpecFields spec={draft}/>
          {draft.checks?.length && draft.no_checks ? <p>{draft.no_checks}</p> : null}
          {draft.context && <><h4>Context</h4><p>{draft.context}</p></>}
          {draft.contract && <><h4>Contract</h4><p>{draft.contract}</p></>}
          {draft.cwd && <><h4>Directory</h4><p>{draft.cwd}</p></>}
        </>}
      </section>)}
    </>}
    {entry && !entry.question && !entry.plan && <WorkEntry entry={entry} waiting={card.lane === 'Running'}/>}
  </article>
}
