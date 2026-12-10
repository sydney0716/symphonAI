import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { InlineWarning } from './inline-warning.js'
import type { Entry } from '../work.js'

type Check = { passed: boolean; command: string; exit_code: number | null; output: string; timed_out?: boolean; aborted?: boolean }

export function CheckRows({ checks }: { checks: Check[] }) {
  return <section><h4>Run by the system</h4><ul>{checks.map((check, index) => <li key={index}><details>
    <summary title={check.timed_out ? 'Timeout' : check.aborted ? 'Cancelled' : `Exit code ${check.exit_code ?? 'unavailable'}`}>
      <span aria-label={check.passed ? 'Passed' : 'Failed'}>{check.passed ? '✓' : '✗'}</span> {check.command}
    </summary>
    <CodeBlock code={check.output} showHeader={false} copyLabel="Copy" copiedLabel="Copied"/>
  </details></li>)}</ul></section>
}

export function DraftHeading({ id, draft, decision }: {
  id: string; draft: NonNullable<Entry['plan']>['drafts'][number]; decision?: NonNullable<Entry['plan']>['decision']
}) {
  return <h4 className="symphonai-work-columns">
    <strong>{id}</strong>
    <span>{draft.description}</span>
    <span>{draft.sent_as ? `Sent as ${draft.sent_as}` : decision?.state === 'cancelled' ? 'Cancelled'
      : decision?.state === 'approved' ? 'Approved, not sent' : 'Waiting for approval'}</span>
  </h4>
}

export function WorkEntry(props: { entry: Entry; waiting: boolean }) {
  const entry = props.entry
  return <section id={`symphonai-${entry.spec_id ?? entry.plan_id ?? entry.id}`}>
    <WorkEntryBody {...props} />
  </section>
}

function WorkEntryBody({ entry, waiting }: { entry: Entry; waiting: boolean }) {
  if (entry.planning) return <article className="symphonai-work-entry">
    <h3><strong>{entry.plan_id ?? 'Planning request'}</strong>{entry.follows ? ` Follow-up to ${entry.follows}` : ''}<InlineWarning message={entry.error}/></h3>
    <h4>Goal</h4><p>{entry.planning.goal}</p>
    {entry.planning.context ? <><h4>Context</h4><p>{entry.planning.context}</p></> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}<InlineWarning message={note.error}/></p></div>)}
    {entry.plan ? <section aria-label="Plan"><h4>Summary</h4><p>{entry.plan.summary}</p>
      {entry.plan.verification ? <><h4>How it will be checked</h4><p>{entry.plan.verification}</p></> : null}
      {entry.plan.assumptions?.length ? <><h4>Assumptions</h4><ul>{entry.plan.assumptions.map((value,index)=><li key={index}>{value}</li>)}</ul></> : null}
      <p role="status">{entry.plan.decision?.state === 'approved' ? 'Approved'
        : entry.plan.decision?.state === 'cancelled' ? 'Cancelled'
        : entry.plan.decision?.state === 'revise'
          ? 'Keep planning'
          : 'Waiting for approval'}</p>
      {entry.plan.decision?.note && <p>{entry.plan.decision.note}</p>}
      <ol>{entry.plan.drafts.map((draft, index) => <li key={index}>
        <DraftHeading id={`${entry.plan_id}.${index + 1}`} draft={draft} decision={entry.plan?.decision}/>
        <p>Goal: {draft.goal}</p><p>Edit only: {draft.edit}</p>
        {draft.do_not_touch ? <p>Do not touch: {draft.do_not_touch}</p> : null}
        {draft.context ? <p>Context: {draft.context}</p> : null}{draft.contract ? <p>Contract: {draft.contract}</p> : null}
        <h4>Acceptance criteria</h4><ol>{draft.acceptance_criteria.map((criterion, number) => <li key={number}>{criterion}</li>)}</ol>
        <h4>Checks</h4>{draft.checks?.length ? <ol>{draft.checks.map((check, number) => <li key={number}>{check}</li>)}</ol> : <p>{draft.no_checks ?? 'No checks'}</p>}
        {draft.cwd ? <p>Directory: {draft.cwd}</p> : null}
      </li>)}</ol>
    </section> : entry.unformatted ? <><h4>Unformatted plan</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for plan' : 'No plan was submitted.'}</p>}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
  </article>
  const show = (field: string) => !entry.own_fields || entry.own_fields.includes(field)
  return <article className="symphonai-work-entry">
    <h3 className="symphonai-split-line"><span>{entry.spec_id && <><strong>{entry.spec_id}</strong>{' '}</>}
      {entry.spec?.description ?? 'Work'}<InlineWarning message={entry.error}/></span>
      {entry.stopped && <span>Stopped</span>}</h3>
    {entry.follows ? <p><a href={`#symphonai-${entry.follows}`}>Parent {entry.follows}</a></p> : null}
    {entry.request !== undefined && (!entry.follows || entry.request_changed) ? <><h4>Request</h4><blockquote><p>{entry.request}</p></blockquote></> : null}
    {entry.spec ? <>
      <h4>Goal</h4><p>{entry.spec.goal}</p>
      {show('edit') || show('do_not_touch') ? <><h4>Scope</h4>{show('edit') ? <p>Edit only: {entry.spec.edit}</p> : null}{show('do_not_touch') && entry.spec.do_not_touch ? <p>Do not touch: {entry.spec.do_not_touch}</p> : null}</> : null}
      {show('context') && entry.spec.context ? <><h4>Context</h4><p>{entry.spec.context}</p></> : null}
      {show('contract') && entry.spec.contract ? <><h4>Contract</h4><p>{entry.spec.contract}</p></> : null}
      <h4>Acceptance criteria</h4><ol>{entry.spec.acceptance_criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ol>
      {entry.spec.checks?.length ? <><h4>Checks</h4><ol>{entry.spec.checks.map((check, index) => <li key={index}>{check}</li>)}</ol></> : entry.spec.no_checks ? <><h4>Checks</h4><p>{entry.spec.no_checks}</p></> : null}
      {show('cwd') && entry.spec.cwd ? <p>Directory: {entry.spec.cwd}</p> : null}</> : null}
    {entry.notes?.length ? <section aria-label="Notes"><h4>Notes</h4>{entry.notes.map(note => <div key={note.id}><p>{note.text}<InlineWarning message={note.error}/></p></div>)}</section> : null}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
    {entry.report ? <section aria-label="Report"><h3>Report</h3><h4>Outcome</h4><p>{entry.report.outcome}</p>
      <h4>Acceptance criteria</h4><ol>{entry.report.criteria.map(item => <li key={item.number} value={item.number}><span aria-label={item.met ? 'Met' : 'Not met'}>{item.met ? '✓' : '✗'}</span> {item.evidence}</li>)}</ol>
      {entry.report.checks.length ? <>
        <h4>Checks</h4>
        <CheckRows checks={entry.report.checks}/>
      </> : <p>{entry.spec?.no_checks ?? 'No checks'}</p>}
      <h4>Summary</h4><p>{entry.report.summary}</p>
      <h4>Changed files</h4>{entry.report.changed_files.length ? <ul>{entry.report.changed_files.map((file, index) => <li key={index}>{file}</li>)}</ul> : <p>None.</p>}
      {entry.report.risks_and_notes ? <><h4>Risks and notes</h4><p>{entry.report.risks_and_notes}</p></> : null}
    </section> : entry.unformatted ? <section><h3>Unformatted report</h3><p>{entry.unformatted}</p></section>
      : <p role="status">{waiting && !entry.error ? 'Waiting for report' : 'No report was submitted.'}</p>}
  </article>
}

