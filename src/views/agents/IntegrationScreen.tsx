import { useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAction, useAsyncData } from '../../app/forge-events'
import { formatTimestamp, shortHash } from '../../app/view-models/format'
import { mergeActions, mergeExecutionNotice } from '../../app/view-models/merge'
import { validateReason } from '../../app/view-models/plan'
import { Empty, ErrorBanner, KeyValue, Loading, ReasonForm, Section, StatusPill } from '../../components/agents/Common'
import { DiffViewer } from '../../components/agents/DiffViewer'
import { ChecksTable } from './TaskDetailScreen'

export function IntegrationScreen({ nav }: { nav: AgentNav }) {
  const { workflowId } = nav.selection
  const integration = useAsyncData(workflowId ? () => forgeClient.getIntegration(workflowId) : null, workflowId ? `int:${workflowId}` : null, [
    workflowId ? `integration:${workflowId}` : null,
  ])
  const merge = useAsyncData(workflowId ? () => forgeClient.getMerge(workflowId) : null, workflowId ? `merge:${workflowId}` : null, [
    workflowId ? `merge:${workflowId}` : null,
  ])
  const diff = useAsyncData(
    workflowId && integration.data ? () => forgeClient.getIntegrationDiff(workflowId) : null,
    workflowId && integration.data ? `intdiff:${workflowId}:${integration.data.headCommit ?? ''}` : null,
    [workflowId ? `integration:${workflowId}` : null]
  )
  const workflow = useAsyncData(workflowId ? () => forgeClient.getWorkflow(workflowId) : null, workflowId ? `wf:${workflowId}` : null, [
    workflowId ? `workflow:${workflowId}` : null,
  ])
  const action = useAction()
  const [rejecting, setRejecting] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'good' | 'warn' | 'info'; text: string } | null>(null)

  if (!workflowId) return <Empty>Select a workflow on the Projects tab.</Empty>
  const titleOf = new Map((workflow.data?.tasks ?? []).map((task) => [task.id, task.title ?? task.objective]))
  const name = (id: string) => titleOf.get(id) ?? id
  const run = integration.data
  const proposal = merge.data
  const actions = mergeActions(run ?? null, proposal ?? null)

  const reload = () => {
    integration.reload()
    merge.reload()
  }
  const approve = () =>
    void action.run('approve', async () => {
      const result = await forgeClient.approveMerge(workflowId)
      setNotice(result.approved === true
        ? { tone: 'info', text: 'Merge approval recorded. Select Execute merge to proceed.' }
        : { tone: 'warn', text: result.reason === 'unrecognized_response' ? 'Merge approval could not be confirmed.' : 'Merge approval was declined.' })
      reload()
    })
  const execute = () =>
    void action.run('execute', async () => {
      setNotice(null)
      try {
        setNotice(mergeExecutionNotice(await forgeClient.executeMerge(workflowId)))
      } finally {
        reload()
      }
    })
  const reject = (reason: string) =>
    void action.run('reject', async () => {
      await forgeClient.rejectMerge(workflowId, reason)
      setRejecting(false)
      setNotice({ tone: 'info', text: 'Merge approval rejected.' })
      reload()
    })

  return (
    <div className="ag-screen">
      <Section title="Integration">
        <ErrorBanner error={integration.error} />
        {integration.loading && !run && !integration.error ? <Loading /> : null}
        {!integration.loading && !integration.error && !run ? <Empty>No integration run yet. Integration starts after all tasks are verified.</Empty> : null}
        {run ? (
          <>
            <KeyValue
              items={[
                ['Status', run.status === 'merged' && !actions.confirmedMerged
                  ? <StatusPill key="s" status="merge outcome unconfirmed" tone="warn" />
                  : <StatusPill key="s" status={run.status} />],
                ['Branch', run.branch ?? '—'],
                ['Base', <span key="b" className="ag-mono">{shortHash(run.baseCommit)}</span>],
                ['Head', <span key="h" className="ag-mono">{shortHash(run.headCommit)}</span>],
                ['Diff hash', <span key="d" className="ag-mono">{shortHash(run.diffHash)}</span>],
                ['Merge order', run.mergeOrder.map(name).join(' → ') || '—'],
                ['Failure', run.failureReason ?? '—'],
              ]}
            />
            <div className="ag-subhead">File overlaps between tasks</div>
            {run.overlaps.length === 0 ? (
              <div className="ag-muted ag-small">None.</div>
            ) : (
              <ul className="ag-bullets">
                {run.overlaps.map((overlap, index) => (
                  <li key={index}>
                    <span className="ag-strong">{overlap.taskIds.map(name).join(' ↔ ')}</span>: <span className="ag-mono ag-small">{overlap.files.join(', ')}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="ag-subhead">Conflicts</div>
            {run.conflicts.length === 0 ? (
              <div className="ag-muted ag-small">None.</div>
            ) : (
              <ul className="ag-bullets">
                {run.conflicts.map((conflict, index) => (
                  <li key={index} className="ag-field-error">
                    <span className="ag-strong">{conflict.taskIds.map(name).join(', ')}</span>: <span className="ag-mono ag-small">{conflict.files.join(', ') || '(files not reported)'}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </Section>

      {run ? (
        <Section title="Integrated verification">
          {run.verification ? (
            <>
              <div className="ag-row">
                <StatusPill status={run.verification.status} />
                {run.verification.failureClass ? (
                  <span className="ag-small ag-field-error">
                    [{run.verification.failureClass}] {run.verification.failureReason ?? ''}
                  </span>
                ) : null}
              </div>
              <ChecksTable checks={run.verification.checks} />
            </>
          ) : (
            <Empty>No verification of the integrated tree yet.</Empty>
          )}
        </Section>
      ) : null}

      <Section
        title="Merge"
        actions={
          <>
            <button type="button" className="btn btn-primary btn-sm" onClick={approve} disabled={!actions.canApprove || !!action.busy}>
              {actions.approveIsReapprove ? 'Re-approve merge…' : 'Approve merge…'}
            </button>
            <button type="button" className="btn btn-sm" onClick={execute} disabled={!actions.canExecute || merge.loading || !!merge.error || !!action.busy}>
              Execute merge
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setRejecting(true)} disabled={!actions.canReject || !!action.busy}>
              Reject…
            </button>
          </>
        }
      >
        <ErrorBanner error={merge.error} />
        <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
        <div className={`ag-notice ag-tone-${actions.tone === 'bad' ? 'bad' : actions.tone === 'good' ? 'good' : actions.tone === 'warn' ? 'warn' : 'info'}`}>
          <span className="ag-strong">{actions.label}.</span> {actions.explanation}
        </div>
        {notice ? <div className={`ag-notice ag-tone-${notice.tone}`} role="status">{notice.text}</div> : null}
        {proposal ? (
          <KeyValue
            items={[
              ['Approval status', proposal.status === 'merged' || proposal.status === 'consumed'
                ? <StatusPill key="s" status="used" tone="neutral" />
                : <StatusPill key="s" status={proposal.status} />],
              ['Target branch', proposal.targetBranch ?? '—'],
              ['Source', proposal.sourceRef ?? '—'],
              ['Source head', <span key="sh" className="ag-mono">{shortHash(proposal.sourceHeadSha)}</span>],
              ['Target head', <span key="th" className="ag-mono">{shortHash(proposal.targetHeadSha)}</span>],
              ['Diff hash', <span key="dh" className="ag-mono">{shortHash(proposal.diffHash)}</span>],
              ['Decided', proposal.decidedBy ? `${proposal.decidedBy} · ${formatTimestamp(proposal.decidedAt)}` : '—'],
              ['Merge commit', <span key="mc" className="ag-mono">{shortHash(actions.confirmedMerged ? proposal.mergeCommitSha : null)}</span>],
              ['Stale reason', proposal.staleReason ?? '—'],
            ]}
          />
        ) : null}
        <p className="ag-muted ag-small">Approve opens a native confirmation in Forge's main process bound to the exact source/target revisions and diff hash.</p>
        {rejecting ? (
          <ReasonForm
            label="Reject merge — reason"
            submitLabel="Reject merge"
            maxLength={500}
            danger
            validate={(reason) => validateReason(reason)}
            busy={action.busy === 'reject'}
            onSubmit={reject}
            onCancel={() => setRejecting(false)}
          />
        ) : null}
      </Section>

      {run ? (
        <Section title="Integrated diff">
          <ErrorBanner error={diff.error} />
          {diff.loading && !diff.data ? <Loading label="Loading diff…" /> : null}
          {diff.data ? <DiffViewer diff={diff.data.diff} truncated={diff.data.truncated} diffHash={diff.data.diffHash} /> : null}
        </Section>
      ) : null}
    </div>
  )
}
