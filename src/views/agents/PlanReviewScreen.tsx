import { useId, useEffect, useMemo, useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAction, useAsyncData } from '../../app/forge-events'
import { computeDependencyLevels } from '../../app/view-models/dependencies'
import { toUiError, type UiError } from '../../app/view-models/errors'
import { formatDuration, formatTimestamp, profileRef, shortHash } from '../../app/view-models/format'
import {
  assignmentState,
  createProfileVersionLoader,
  executionStartNotice,
  planActions,
  policyDraftForWorkflow,
  policyToForm,
  validatePolicyForm,
  validateReason,
  validateRevokeReason,
  type PolicyFormState,
} from '../../app/view-models/plan'
import type {
  AgentProfile,
  AgentProfileVersionSummary,
  AssignmentCandidate,
  AssignmentMode,
  AutoAssignResult,
  PlanReadModel,
  PlanTaskView,
} from '../../shared/domain'
import { Empty, ErrorBanner, KeyValue, Loading, ReasonForm, Section, StatusPill } from '../../components/agents/Common'

type Notice = ReturnType<typeof executionStartNotice> | null

export function PlanReviewScreen({ nav }: { nav: AgentNav }) {
  const { workflowId } = nav.selection
  const plan = useAsyncData(workflowId ? () => forgeClient.getPlan(workflowId) : null, workflowId ? `plan:${workflowId}` : null, [
    workflowId ? `plan:${workflowId}` : null,
  ])
  const profiles = useAsyncData(() => forgeClient.listProfiles(false), 'profiles', ['profiles'])
  const action = useAction()
  const [notice, setNotice] = useState<Notice>(null)
  const [rejecting, setRejecting] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [assignmentFocus, setAssignmentFocus] = useState<string | null>(null)
  const assignmentIdPrefix = useId()

  useEffect(() => {
    if (!assignmentFocus) return
    document.getElementById(`${assignmentIdPrefix}-${assignmentFocus}`)?.focus()
    setAssignmentFocus(null)
  }, [assignmentFocus, assignmentIdPrefix])

  if (!workflowId) return <Empty>Select a workflow on the Projects tab to review its plan.</Empty>
  if (plan.error && !plan.data) return <ErrorBanner error={plan.error} />
  if (!plan.data) return <Loading label="Loading plan…" />
  const model = plan.data
  const actions = planActions(model)
  const titleOf = new Map(model.tasks.map((task) => [task.id, task.title]))
  const ownership = new Map(model.assignments.map((item) => [item.taskId, item]))
  const unassigned = model.unassignedTaskIds
  const confirmLabel = model.dispatchEnabled === false ? 'Confirm execution readiness…' : 'Confirm and start execution…'
  const focusAssignment = (taskId: string) => {
    setExpanded(taskId)
    setAssignmentFocus(taskId)
  }

  const approve = () =>
    void action.run('approve', async () => {
      const result = await forgeClient.approvePlan(model.workflow.id, model.planFingerprint)
      setNotice(
        result.approved === true
          ? { tone: 'good', text: 'Plan approval recorded.' }
          : { tone: 'warn', text: 'Plan approval was declined.' }
      )
      plan.reload()
    })

  const reject = (reason: string) =>
    void action.run('reject', async () => {
      await forgeClient.rejectPlan(model.workflow.id, reason)
      setRejecting(false)
      setNotice({ tone: 'warn', text: 'Plan rejected; the workflow was cancelled.' })
      plan.reload()
    })

  const start = () =>
    void action.run('start', async () => {
      const result = await forgeClient.startExecution(model.workflow.id)
      setNotice(executionStartNotice(result))
      plan.reload()
    })

  const renew = () =>
    void action.run('renew', async () => {
      const result = await forgeClient.renewExecutionApproval(model.workflow.id)
      setNotice(
        result.executionApproved === true
          ? { tone: 'good', text: result.reason === 'already_approved' ? 'The assignment set was already confirmed.' : 'Assignment set re-confirmed.' }
          : { tone: 'warn', text: 'Re-confirmation was declined; new tasks will not start.' }
      )
      plan.reload()
    })

  return (
    <div className="ag-screen">
      <Section
        title="Plan"
        actions={
          <>
            {actions.canApprove ? (
              <button type="button" className="btn btn-primary btn-sm" disabled={!!action.busy} onClick={approve}>
                Approve plan…
              </button>
            ) : null}
            <button type="button" className="btn btn-sm" disabled={!actions.canReject || !!action.busy} onClick={() => setRejecting(true)}>
              Reject…
            </button>
            {model.workflow.status === 'awaiting_approval' && model.approved ? (
              <button type="button" className="btn btn-primary btn-sm" disabled={!actions.canStart || !!action.busy} onClick={start}>
                {confirmLabel}
              </button>
            ) : null}
            {actions.canRenew ? (
              <button type="button" className="btn btn-sm" disabled={!!action.busy} onClick={renew}>
                Renew execution approval…
              </button>
            ) : null}
          </>
        }
      >
        <p className="ag-goal">{model.goal}</p>
        <KeyValue
          items={[
            ['Workflow', model.dispatchEnabled === false && model.workflow.status === 'executing'
              ? <StatusPill key="s" status="execution confirmed" />
              : <StatusPill key="s" status={model.workflow.status} />],
            ['Plan fingerprint', <span key="f" className="ag-mono" title={model.planFingerprint}>{shortHash(model.planFingerprint)}</span>],
            ['Plan version', String(model.version)],
            [
              'Plan approval',
              model.approval ? (
                <span key="a">
                  <StatusPill status={model.approval.status} /> {model.approval.current ? 'current' : 'needs a new approval'}
                  {model.approval.decidedBy ? ` · by ${model.approval.decidedBy}` : ''} {model.approval.decidedAt ? `· ${formatTimestamp(model.approval.decidedAt)}` : ''}
                </span>
              ) : (
                'none'
              ),
            ],
            ['Execution approval', model.executionApproved ? 'confirmed for current assignments' : 'not confirmed'],
            ['Unassigned tasks', String(model.unassignedTaskIds.length)],
          ]}
        />
        <div className="ag-gate">{actions.gate}</div>
        {notice ? <div className={`ag-notice ag-tone-${notice.tone}`} role="status">{notice.text}</div> : null}
        {model.executionApproved ? (
          <div className="ag-actions">
            <button type="button" className="btn btn-sm" onClick={() => nav.go('board')}>Open Execution board</button>
          </div>
        ) : null}
        <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
        <ErrorBanner error={plan.error} />
        {rejecting ? (
          <ReasonForm
            label="Reject plan — reason (required)"
            submitLabel="Reject plan"
            maxLength={500}
            danger
            validate={(reason) => validateReason(reason)}
            busy={action.busy === 'reject'}
            onSubmit={reject}
            onCancel={() => setRejecting(false)}
          />
        ) : null}
        {actions.canEditAssignments && unassigned.length > 0 ? (
          <div className="ag-callout-warn">
            <div className="ag-strong">{unassigned.length} {unassigned.length === 1 ? 'unassigned task' : 'unassigned tasks'}</div>
            <ul className="ag-bullets">
              {unassigned.map((taskId) => (
                <li key={taskId}>
                  <button type="button" className="ag-link" onClick={() => focusAssignment(taskId)}>
                    Assign {titleOf.get(taskId) ?? taskId}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Section>

      <DependencyView plan={model} onSelect={setExpanded} />

      <Section title={`Tasks (${model.tasks.length})`}>
        <div className="ag-legend ag-small">
          <span className="ag-suggested">Suggested role</span> is the planner's advice only ·{' '}
          <span className="ag-assigned">profile@version</span> is the actual assignment that will run.
        </div>
        <table className="ag-table">
          <thead>
            <tr>
              <th>Task</th>
              <th>Type</th>
              <th>Priority</th>
              <th>Depends on</th>
              <th>Suggested (advisory)</th>
              <th>Assigned (actual)</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {[...model.tasks]
              .sort((a, b) => b.priority - a.priority || a.title.localeCompare(b.title))
              .map((task) => {
                const state = assignmentState(task.suggestedRole, ownership.get(task.id) ?? task.proposedOwnership)
                const open = expanded === task.id
                return (
                  <TaskRows
                    key={task.id}
                    task={task}
                    open={open}
                    onToggle={() => setExpanded(open ? null : task.id)}
                    depsLabel={task.dependencies.map((dep) => titleOf.get(dep) ?? dep).join(', ') || '—'}
                    state={state}
                    canEdit={actions.canEditAssignments}
                    assignmentId={`${assignmentIdPrefix}-${task.id}`}
                    profiles={profiles.data ?? []}
                    profilesError={profiles.error}
                    onChanged={() => plan.reload()}
                    onOpenTask={() => nav.selectTask(task.id, 'task')}
                  />
                )
              })}
          </tbody>
        </table>
      </Section>

      <PolicySection
        key={model.workflow.id}
        workflowId={model.workflow.id}
        profiles={profiles.data ?? []}
        canAssign={actions.canEditAssignments}
        titleOf={titleOf}
        onAssigned={() => plan.reload()}
      />
    </div>
  )
}

function DependencyView({ plan, onSelect }: { plan: PlanReadModel; onSelect: (taskId: string) => void }) {
  const levels = useMemo(() => computeDependencyLevels(plan.tasks.map((task) => ({ id: task.id, dependencies: task.dependencies }))), [plan.tasks])
  const titleOf = new Map(plan.tasks.map((task) => [task.id, task.title]))
  return (
    <Section title="Dependency order">
      {levels.levels.length === 0 ? <Empty>No tasks.</Empty> : null}
      <ol className="ag-levels">
        {levels.levels.map((level, index) => (
          <li key={index}>
            <span className="ag-level-label">Level {index + 1}</span>
            <span className="ag-level-items">
              {level.map((id) => (
                <button key={id} type="button" className="ag-chip" onClick={() => onSelect(id)}>
                  {titleOf.get(id) ?? id}
                </button>
              ))}
            </span>
          </li>
        ))}
      </ol>
      {levels.cyclic.length > 0 ? (
        <div className="ag-field-error">Dependency cycle: {levels.cyclic.map((id) => titleOf.get(id) ?? id).join(', ')}</div>
      ) : null}
      {levels.missing.length > 0 ? (
        <div className="ag-field-error">
          Unknown dependencies: {levels.missing.map((item) => `${titleOf.get(item.taskId) ?? item.taskId} → ${item.dependsOn}`).join('; ')}
        </div>
      ) : null}
    </Section>
  )
}

function TaskRows({
  task,
  open,
  onToggle,
  depsLabel,
  state,
  canEdit,
  assignmentId,
  profiles,
  profilesError,
  onChanged,
  onOpenTask,
}: {
  task: PlanTaskView
  open: boolean
  onToggle: () => void
  depsLabel: string
  state: ReturnType<typeof assignmentState>
  canEdit: boolean
  assignmentId: string
  profiles: AgentProfile[]
  profilesError: UiError | null
  onChanged: () => void
  onOpenTask: () => void
}) {
  const limits = task.executionLimits
  return (
    <>
      <tr className={open ? 'ag-selected' : undefined}>
        <td>
          <button type="button" className="ag-link ag-strong" onClick={onToggle} aria-expanded={open}>
            {open ? '▾' : '▸'} {task.title}
          </button>
        </td>
        <td>{task.taskType}</td>
        <td>{task.priority}</td>
        <td className="ag-small">{depsLabel}</td>
        <td>
          <span className="ag-suggested" title="Planner suggestion — not an assignment">
            {task.suggestedRole || '—'}
          </span>
        </td>
        <td>
          {state.kind === 'assigned' ? (
            <span className="ag-assigned" title={state.modeLabel ?? undefined}>
              {state.assignedLabel}
            </span>
          ) : (
            <span className="ag-unassigned">Unassigned</span>
          )}
          {state.roleMatches === false ? <div className="ag-small ag-warn-text">role differs from suggestion</div> : null}
          {state.modeLabel ? <div className="ag-small ag-muted">{state.modeLabel}</div> : null}
        </td>
        <td>
          <StatusPill status={task.status ?? 'pending'} />
        </td>
      </tr>
      {open ? (
        <tr className="ag-expanded">
          <td colSpan={7}>
            <div className="ag-task-detail">
              <div>
                <KeyValue
                  items={[
                    ['Objective', task.objective],
                    ['Description', task.description || '—'],
                    ['Expected output', task.expectedOutput || '—'],
                    ['File scope', task.scope.length ? task.scope.join(', ') : '—'],
                    [
                      'Limits',
                      `timeout ${formatDuration(limits.timeoutMs)} · tokens ${limits.tokenBudget} · retries ${limits.maxRetries} · recursion ${limits.maxRecursionDepth}`,
                    ],
                    [
                      'Proposed limits',
                      task.proposedExecutionLimits
                        ? Object.entries(task.proposedExecutionLimits)
                            .map(([key, value]) => `${key} ${String(value)}`)
                            .join(' · ')
                        : '—',
                    ],
                  ]}
                />
                <div className="ag-subhead">Acceptance criteria</div>
                <ul className="ag-bullets">
                  {task.acceptanceCriteria.map((criterion, index) => (
                    <li key={index}>{criterion}</li>
                  ))}
                </ul>
                <button type="button" className="btn btn-sm" onClick={onOpenTask}>
                  Open task detail
                </button>
              </div>
              <div id={assignmentId} tabIndex={-1} aria-label={`Assignment for ${task.title}`}>
                <AssignmentPanel task={task} assigned={state.kind === 'assigned'} canEdit={canEdit} profiles={profiles} profilesError={profilesError} onChanged={onChanged} />
              </div>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  )
}

function AssignmentPanel({
  task,
  assigned,
  canEdit,
  profiles,
  profilesError,
  onChanged,
}: {
  task: PlanTaskView
  assigned: boolean
  canEdit: boolean
  profiles: AgentProfile[]
  profilesError: UiError | null
  onChanged: () => void
}) {
  const action = useAction()
  const [candidates, setCandidates] = useState<AssignmentCandidate[] | null>(null)
  const [profileId, setProfileId] = useState('')
  const [versions, setVersions] = useState<AgentProfileVersionSummary[] | null>(null)
  const [version, setVersion] = useState('')
  const [rationale, setRationale] = useState('')
  const [revoking, setRevoking] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [versionLoader] = useState(() => createProfileVersionLoader(
    (id) => forgeClient.profileVersions(id),
    setVersions,
    (error) => action.setError(toUiError(error))
  ))
  useEffect(() => () => versionLoader.cancel(), [versionLoader])

  const suggest = () =>
    void action.run('suggest', async () => {
      setCandidates(await forgeClient.suggest(task.id, 5))
    })

  const pickProfile = (id: string) => {
    setProfileId(id)
    setVersion('')
    setVersions(null)
    action.setError(null)
    versionLoader.select(id)
  }

  const accept = (candidate: AssignmentCandidate) =>
    void action.run('accept', async () => {
      const result = await forgeClient.acceptSuggestion({ taskId: task.id, profileId: candidate.profileId, version: candidate.version })
      setMessage(`Assigned ${profileRef(result.profileSnapshot.profile.name, result.profileVersion)} (accepted suggestion).`)
      onChanged()
    })

  const assignManual = () =>
    void action.run('manual', async () => {
      const result = await forgeClient.assignManual({
        taskId: task.id,
        profileId,
        ...(version ? { version: Number(version) } : {}),
        ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
      })
      setMessage(`Assigned ${profileRef(result.profileSnapshot.profile.name, result.profileVersion)} (manual).`)
      onChanged()
    })

  const revoke = (reason: string) =>
    void action.run('revoke', async () => {
      await forgeClient.revokeAssignment(task.id, reason)
      setRevoking(false)
      setMessage('Assignment revoked.')
      onChanged()
    })

  return (
    <div className="ag-assign-panel">
      <div className="ag-subhead">Assignment</div>
      {!canEdit ? <div className="ag-muted ag-small">Assignments can be changed only while the plan awaits approval or the workflow runs.</div> : null}
      <p className="ag-muted ag-small">Changing assignments of a running workflow asks for confirmation in a native dialog.</p>
      <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
      <ErrorBanner error={profilesError} />
      {message ? <div className="ag-notice ag-tone-good">{message}</div> : null}
      <div className="ag-actions">
        <button type="button" className="btn btn-sm" onClick={suggest} disabled={!canEdit || action.busy === 'suggest'}>
          {action.busy === 'suggest' ? 'Ranking…' : 'Suggest profiles'}
        </button>
        {assigned ? (
          <button type="button" className="btn btn-sm" onClick={() => setRevoking(true)} disabled={!canEdit}>
            Revoke…
          </button>
        ) : null}
      </div>
      {revoking ? (
        <ReasonForm
          label="Revoke assignment — reason"
          submitLabel="Revoke"
          maxLength={500}
          danger
          validate={validateRevokeReason}
          busy={action.busy === 'revoke'}
          onSubmit={revoke}
          onCancel={() => setRevoking(false)}
        />
      ) : null}
      {candidates ? (
        candidates.length === 0 ? (
          <Empty>No active profile qualifies for this task.</Empty>
        ) : (
          <ul className="ag-candidates">
            {candidates.map((candidate) => (
              <li key={`${candidate.profileId}@${candidate.version}`}>
                <div className="ag-row">
                  <span className="ag-strong">{profileRef(candidate.name, candidate.version)}</span>
                  <span className="ag-muted ag-small">role {candidate.role}</span>
                  <span className="ag-pill ag-tone-info">score {candidate.score}</span>
                  <button type="button" className="btn btn-sm" onClick={() => accept(candidate)} disabled={!canEdit || !!action.busy}>
                    Accept
                  </button>
                </div>
                <ul className="ag-bullets ag-small">
                  {candidate.reasons.map((reason, index) => (
                    <li key={index}>{reason}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )
      ) : null}
      <div className="ag-subhead">Manual pick</div>
      <div className="ag-form-row">
        <select value={profileId} onChange={(event) => pickProfile(event.target.value)} disabled={!canEdit} aria-label="Profile">
          <option value="">Choose profile…</option>
          {profiles
            .filter((profile) => profile.status === 'active')
            .map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name} ({profile.role}) — current v{profile.version}
              </option>
            ))}
        </select>
        <select value={version} onChange={(event) => setVersion(event.target.value)} disabled={!canEdit || !versions} aria-label="Version">
          <option value="">Current version</option>
          {(versions ?? []).map((item) => (
            <option key={item.version} value={item.version}>
              v{item.version} · {formatTimestamp(item.createdAt)}
            </option>
          ))}
        </select>
      </div>
      <input
        type="text"
        className="ag-input"
        placeholder="Rationale (optional)"
        maxLength={2000}
        value={rationale}
        onChange={(event) => setRationale(event.target.value)}
        disabled={!canEdit}
      />
      <button type="button" className="btn btn-sm" onClick={assignManual} disabled={!canEdit || !profileId || !!action.busy}>
        Assign
      </button>
    </div>
  )
}

const MODES: AssignmentMode[] = ['manual', 'assisted', 'automatic']

function PolicySection({
  workflowId,
  profiles,
  canAssign,
  titleOf,
  onAssigned,
}: {
  workflowId: string
  profiles: AgentProfile[]
  canAssign: boolean
  titleOf: Map<string, string>
  onAssigned: () => void
}) {
  const policy = useAsyncData(() => forgeClient.getPolicy(workflowId), `policy:${workflowId}`, [`policy:${workflowId}`, 'policy:global'])
  const action = useAction()
  const [draft, setDraft] = useState<{ workflowId: string; form: PolicyFormState } | null>(null)
  const form = policyDraftForWorkflow(workflowId, draft)
  const setForm = (next: PolicyFormState | null) => setDraft(next ? { workflowId, form: next } : null)
  const [formError, setFormError] = useState<string | null>(null)
  const [result, setResult] = useState<AutoAssignResult | null>(null)
  const current = form ?? (policy.data ? policyToForm(policy.data) : null)

  const save = () => {
    if (!current) return
    const validated = validatePolicyForm(current)
    setFormError(validated.error)
    if (!validated.policy) return
    const next = validated.policy
    void action.run('save-policy', async () => {
      await forgeClient.setPolicy(workflowId, next)
      setForm(null)
      policy.reload()
    })
  }

  const autoAssign = () =>
    void action.run('auto', async () => {
      setResult(await forgeClient.autoAssign(workflowId))
      onAssigned()
    })

  return (
    <Section
      title="Assignment policy & auto-assign"
      actions={
        <button type="button" className="btn btn-sm" onClick={autoAssign} disabled={!canAssign || !!action.busy}>
          Auto-assign with stored policy
        </button>
      }
    >
      <ErrorBanner error={policy.error} />
      <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
      {!current ? (
        <Loading />
      ) : (
        <div className="ag-form">
          <div className="ag-form-row">
            <label className="ag-field">
              <span>Mode</span>
              <select value={current.mode} onChange={(event) => setForm({ ...current, mode: event.target.value as AssignmentMode })}>
                {MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </select>
            </label>
            <label className="ag-check">
              <input type="checkbox" checked={current.requireRoleMatch} onChange={(event) => setForm({ ...current, requireRoleMatch: event.target.checked })} />
              Require role match
            </label>
            <label className="ag-field">
              <span>Max auto-assignments per profile</span>
              <input
                type="number"
                min={1}
                className="ag-input"
                value={current.maxAutoAssignmentsPerProfile}
                onChange={(event) => setForm({ ...current, maxAutoAssignmentsPerProfile: event.target.value })}
              />
            </label>
          </div>
          <div className="ag-subhead">Allowed profiles (automatic assignment only; empty allows none)</div>
          <div className="ag-checks">
            {profiles.map((profile) => (
              <label key={profile.id} className="ag-check">
                <input
                  type="checkbox"
                  checked={current.allowedProfileIds.includes(profile.id)}
                  onChange={(event) =>
                    setForm({
                      ...current,
                      allowedProfileIds: event.target.checked
                        ? [...current.allowedProfileIds, profile.id]
                        : current.allowedProfileIds.filter((id) => id !== profile.id),
                    })
                  }
                />
                {profile.name} <span className="ag-muted">({profile.role})</span>
              </label>
            ))}
          </div>
          {formError ? <div className="ag-field-error">{formError}</div> : null}
          <div className="ag-actions">
            <button type="button" className="btn btn-sm" onClick={save} disabled={!form || action.busy === 'save-policy'}>
              Save policy
            </button>
            {form ? (
              <button type="button" className="btn btn-sm" onClick={() => setForm(null)}>
                Discard changes
              </button>
            ) : null}
          </div>
        </div>
      )}
      {result ? (
        <div className="ag-notice ag-tone-info">
          Auto-assign: {result.assigned.length} assigned, {result.skipped.length} already assigned, {result.unassigned.length} left unassigned.
          {result.unassigned.length > 0 ? (
            <ul className="ag-bullets ag-small">
              {result.unassigned.map((item) => (
                <li key={item.taskId}>
                  <span title={item.taskId}>{titleOf.get(item.taskId) ?? item.taskId}</span>: {item.reasons.join('; ')}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Section>
  )
}
