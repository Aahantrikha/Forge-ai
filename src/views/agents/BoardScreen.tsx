import { useEffect, useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAction, useActivityFeed, useAsyncData } from '../../app/forge-events'
import { clip, elapsedMs, formatDuration, profileRef, shortId } from '../../app/view-models/format'
import { dispatchStatus } from '../../app/view-models/plan'
import { BOARD_LANES, LANE_LABELS, groupTasksByLane, isRetryable } from '../../app/view-models/lanes'
import type { WorkflowTaskView } from '../../shared/domain'
import { Empty, ErrorBanner, Loading, NotAvailable, ReasonForm, Section, StatusPill } from '../../components/agents/Common'

const ACTIVE_STATUSES = ['running', 'assigned']
const TERMINAL_WORKFLOW = ['completed', 'failed', 'cancelled']

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const handle = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(handle)
  }, [active])
  return now
}

export function BoardScreen({ nav }: { nav: AgentNav }) {
  const { workflowId } = nav.selection
  const detail = useAsyncData(workflowId ? () => forgeClient.getWorkflow(workflowId) : null, workflowId ? `wf:${workflowId}` : null, [
    workflowId ? `workflow:${workflowId}` : null,
  ])
  const capability = useAsyncData(
    workflowId && detail.data?.planFingerprint ? () => forgeClient.getPlan(workflowId).then((plan) => plan.dispatchEnabled) : null,
    workflowId && detail.data?.planFingerprint ? `dispatch:${workflowId}` : null,
  )
  const assignments = useAsyncData(workflowId ? () => forgeClient.listAssignments(workflowId, true) : null, workflowId ? `asg:${workflowId}` : null, [
    workflowId ? `plan:${workflowId}` : null,
    workflowId ? `workflow:${workflowId}` : null,
  ])
  const agents = useAsyncData(workflowId ? () => forgeClient.listAgents(workflowId) : null, workflowId ? `agents:${workflowId}` : null, [
    workflowId ? `agents:${workflowId}` : null,
  ])
  const feed = useActivityFeed()
  const action = useAction()
  const [cancelling, setCancelling] = useState(false)
  const tasks = detail.data?.tasks ?? []
  const now = useNow(tasks.some((task) => ACTIVE_STATUSES.includes(task.status)))
  const retryAvailable = forgeClient.isAvailable('forge:task:retry')

  if (!workflowId) return <Empty>Select a workflow on the Projects tab to monitor its execution.</Empty>
  if (detail.error && !detail.data) return <ErrorBanner error={detail.error} />
  if (!detail.data) return <Loading label="Loading workflow…" />

  const workflow = detail.data.workflow
  const dispatch = dispatchStatus(capability.data ?? undefined, capability.loading)
  const lanes = groupTasksByLane(tasks)
  const assignmentByTask = new Map((assignments.data ?? []).map((item) => [item.taskId, item]))
  const agentById = new Map((agents.data ?? []).map((agent) => [agent.id, agent]))
  const workflowFeed = feed.filter((entry) => entry.workflowId === workflowId)
  const titleOf = new Map(tasks.map((task) => [task.id, task.title ?? task.objective]))

  const pause = () => void action.run('pause', () => forgeClient.pauseWorkflow(workflowId).then(() => detail.reload()))
  const resume = () => void action.run('resume', () => forgeClient.resumeWorkflow(workflowId).then(() => detail.reload()))
  const cancel = (reason: string) =>
    void action.run('cancel', async () => {
      await forgeClient.cancelWorkflow(workflowId, reason || undefined)
      setCancelling(false)
      detail.reload()
    })
  const retry = (taskId: string) => void action.run(`retry:${taskId}`, () => forgeClient.retryTask(taskId).then(() => detail.reload()))

  return (
    <div className="ag-screen">
      <Section
        title="Execution"
        actions={
          <>
            <button type="button" className="btn btn-sm" onClick={pause} disabled={workflow.status !== 'executing' || !!action.busy}>
              Pause
            </button>
            <button type="button" className="btn btn-sm" onClick={resume} disabled={workflow.status !== 'paused' || !!action.busy}>
              Resume
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setCancelling(true)} disabled={TERMINAL_WORKFLOW.includes(workflow.status) || !!action.busy}>
              Cancel…
            </button>
            <button type="button" className="btn btn-sm" onClick={() => nav.go('integration')}>
              Integration
            </button>
          </>
        }
      >
        <div className="ag-row">
          <StatusPill status={capability.data === false && workflow.status === 'executing' ? 'execution confirmed' : workflow.status} />
          <span title={workflow.objective}>{clip(workflow.objective, 160)}</span>
        </div>
        <div className={`ag-notice ag-tone-${dispatch.tone}`}>
          <span role="status">
            {dispatch.text}
            {capability.data === false ? '. Running tasks requires a build with agent dispatch.' : null}
          </span>
          {capability.data === false ? (
            <div className="ag-actions">
              <button type="button" className="ag-link" onClick={() => nav.go('plan')}>Review plan and assignments</button>
            </div>
          ) : null}
        </div>
        {workflow.pauseReason && workflow.status === 'paused' ? <div className="ag-muted ag-small">Paused: {workflow.pauseReason}</div> : null}
        {workflow.failureReason ? <div className="ag-field-error">{workflow.failureReason}</div> : null}
        <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
        <ErrorBanner error={assignments.error} />
        <ErrorBanner error={agents.error} />
        {cancelling ? (
          <ReasonForm
            label="Cancel workflow — reason (optional)"
            submitLabel="Cancel workflow"
            maxLength={500}
            danger
            validate={(reason) => (reason.trim().length > 500 ? 'At most 500 characters.' : null)}
            busy={action.busy === 'cancel'}
            onSubmit={cancel}
            onCancel={() => setCancelling(false)}
          />
        ) : null}
        {!retryAvailable ? <NotAvailable what="Retrying a failed task (forge:task:retry)." /> : null}
      </Section>

      <div className="ag-board">
        {BOARD_LANES.map((lane) => (
          <div key={lane} className={`ag-lane ag-lane-${lane}`}>
            <div className="ag-lane-head">
              {LANE_LABELS[lane]} <span className="ag-muted">{lanes[lane].length}</span>
            </div>
            {lanes[lane].map((task: WorkflowTaskView) => {
              const assignment = assignmentByTask.get(task.id)
              const agent = task.assignedAgentId ? agentById.get(task.assignedAgentId) : undefined
              return (
                <div key={task.id} className="ag-card">
                  <button type="button" className="ag-link ag-strong ag-card-title" onClick={() => nav.selectTask(task.id, 'task')} title={task.objective}>
                    {clip(task.title ?? task.objective, 80)}
                  </button>
                  {task.status === 'assigned' ? <StatusPill status="assigned" /> : null}
                  <div className="ag-small">
                    {assignment ? (
                      <span className="ag-assigned">{profileRef(assignment.profileSnapshot.profile.name, assignment.profileVersion)}</span>
                    ) : (
                      <span className="ag-unassigned">Unassigned</span>
                    )}
                  </div>
                  <div className="ag-small ag-muted">
                    attempt {task.attemptCount}/{task.maxAttempts}
                    {task.assignedAgentId ? ` · agent ${shortId(task.assignedAgentId)}` : ''}
                  </div>
                  {agent ? <div className="ag-small ag-muted ag-mono">{agent.modelConfig.modelId}</div> : null}
                  {task.startedAt ? <div className="ag-small ag-muted">elapsed {formatDuration(elapsedMs(task.startedAt, task.completedAt, now))}</div> : null}
                  {task.failureReason ? <div className="ag-small ag-field-error">{clip(task.failureReason, 140)}</div> : null}
                  {isRetryable(task.status) && assignment && task.attemptCount < task.maxAttempts && retryAvailable ? (
                    <button type="button" className="btn btn-sm" onClick={() => retry(task.id)} disabled={!!action.busy}>
                      Retry
                    </button>
                  ) : null}
                </div>
              )
            })}
          </div>
        ))}
      </div>

      <Section title="Live agent activity">
        {workflowFeed.length === 0 ? (
          <Empty>No agent activity received for this workflow since the workspace opened.</Empty>
        ) : (
          <ul className="ag-feed">
            {workflowFeed.slice(0, 100).map((entry) => (
              <li key={entry.id}>
                <span className="ag-mono ag-small">{new Date(entry.at).toLocaleTimeString()}</span>
                <span className="ag-pill ag-tone-neutral">{entry.kind}</span>
                {entry.taskId ? <span className="ag-small ag-muted">{clip(titleOf.get(entry.taskId) ?? entry.taskId, 40)}</span> : null}
                {entry.agentId ? <span className="ag-small ag-mono ag-muted">{shortId(entry.agentId)}</span> : null}
                <span>{entry.text}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}
