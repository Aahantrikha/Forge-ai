import type {
  CancelPlanningResult,
  RenewExecutionApprovalResult,
  Task,
  TaskRetryResult,
  WorkflowStatus,
  WorkflowControlResult,
  WorkflowStartExecutionResult,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { createAssignmentLookup } from '../agents/profiles/assignment-service'
import type { TypedEventBus } from '../coordination/event-bus'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import type { CreatePlanCommand } from './create-plan-command'
import { effectiveMaxAttempts } from './dispatch-ledger'
import { ExecutionStartApprovals, type ExecutionBinding, type ExecutionStartGate } from './execution-start-gate'
import { displayText, type HumanConfirmation, type HumanConfirmationKind, type HumanConfirmationRequest } from './human-confirmation'
import type { PlanReviewService } from './plan-review-service'
import { TaskExecutionError, type PlanApprovalGate, type TaskExecutor, type WorktreeProvisioner } from './ports'
import { ExecutionScheduler } from './scheduler'

export const DISPATCH_DISABLED_NOTE =
  'Execution started: the workflow is executing and its ready set was computed, but agent dispatch is not wired yet ' +
  '(a later task). No task was dispatched, no worktree was created and no agent was started.'

export const DISPATCH_ENABLED_NOTE =
  'Execution started: ready tasks are dispatched to isolated worktrees within the concurrency limits; ' +
  'each attempt is verified independently before it counts as completed.'

/** Failure classes a human retry may NOT override: policy violations stay final. */
const NON_OVERRIDABLE_FAILURES = new Set(['security_violation', 'profile_violation'])

/** Gates handed to the scheduler factory (task W). */
export interface SchedulerGates {
  /** B+C fingerprint-bound plan approval (E1 PlanApprovalGate). */
  planApprovalGate: PlanApprovalGate
  /** B+C ExecutionStartGate: consulted before every claim (fail closed). */
  claimGate: ExecutionStartGate
}

const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['completed', 'cancelled'])
const RUNNING_STATUSES = new Set<WorkflowStatus>(['executing', 'paused'])
const MAX_LISTED_ASSIGNMENTS = 12

/**
 * Agent dispatch is wired by a later task. Until then the scheduler runs with
 * a global concurrency of 0 (decideDispatch never selects a task and the
 * ledger never claims one) and, as defense in depth, an executor and a
 * provisioner that refuse to run anything.
 */
const DISPATCH_DISABLED_EXECUTOR: TaskExecutor = {
  start: () => Promise.reject(new TaskExecutionError('profile_violation', 'Agent dispatch is not enabled.')),
}
const DISPATCH_DISABLED_PROVISIONER: WorktreeProvisioner = {
  provision: () => Promise.reject(new ForgeErrorImpl('PERMISSION_DENIED', 'Agent dispatch is not enabled.')),
  release: () => Promise.resolve(),
}

export interface WorkflowControlServiceOptions {
  database: ForgeDatabase
  repositories: Repositories
  events: TypedEventBus
  review: PlanReviewService
  createPlan: Pick<CreatePlanCommand, 'cancel' | 'isPlanning'>
  /** Main-owned native confirmation for start, renewal and running-workflow assignment changes. */
  confirmation: HumanConfirmation
  onError?: (error: unknown, context: string) => void
  /**
   * Task W: builds the REAL scheduler (createExecutionServices) once the gates
   * exist. Without it the zero-capacity, dispatch-disabled scheduler is used.
   */
  createScheduler?: (gates: SchedulerGates) => ExecutionScheduler
}

function boundedUserReason(reason: string | undefined, fallback: string): string {
  const value = (reason ?? '').trim()
  return value.length === 0 ? fallback : value.slice(0, 500)
}

/**
 * Workflow lifecycle commands. start-execution goes through E1's explicit
 * ExecutionScheduler.startExecution, which requires the PlanApprovalGate
 * (fingerprint-bound approval), and additionally requires every task to have
 * an active assignment. Dispatch is disabled (see above).
 */
export class WorkflowControlService {
  readonly scheduler: ExecutionScheduler
  /** ExecutionStartGate (plan fingerprint + exact active assignment set, human-confirmed). */
  readonly executionApprovals: ExecutionStartApprovals
  private readonly enabled: boolean

  constructor(private readonly options: WorkflowControlServiceOptions) {
    this.executionApprovals = new ExecutionStartApprovals({
      database: options.database,
      repositories: options.repositories,
      events: options.events,
      review: options.review,
    })
    this.enabled = Boolean(options.createScheduler)
    this.scheduler = options.createScheduler
      ? options.createScheduler({ planApprovalGate: options.review, claimGate: this.executionApprovals })
      : this.disabledScheduler()
  }

  private disabledScheduler(): ExecutionScheduler {
    const options = this.options
    return new ExecutionScheduler({
      database: options.database,
      repositories: options.repositories,
      assignments: createAssignmentLookup(options.repositories.taskAssignments),
      executor: DISPATCH_DISABLED_EXECUTOR,
      provisioner: DISPATCH_DISABLED_PROVISIONER,
      approvalGate: options.review,
      events: options.events,
      globalConcurrency: 0,
      autoTick: false,
      ownerId: `forge-main:dispatch-disabled:${globalThis.crypto.randomUUID()}`,
      ...(options.onError ? { onError: options.onError } : {}),
    })
  }

  /** True when the real dispatch pipeline is wired (task W). */
  get dispatchEnabled(): boolean {
    return this.enabled
  }

  private requireWorkflow(workflowId: string) {
    const workflow = this.options.repositories.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId })
    return workflow
  }

  private result(workflowId: string): WorkflowControlResult {
    return { workflow: this.requireWorkflow(workflowId), dispatchEnabled: this.enabled }
  }

  /** Throws unless the workflow may start (state + plan approval); returns tasks still unassigned. */
  private startBlockers(workflowId: string, titles: Map<string, string>): Array<{ taskId: string; title: string | null }> {
    const workflow = this.requireWorkflow(workflowId)
    if (workflow.status !== 'awaiting_approval') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}", expected "awaiting_approval".`, {
        workflowId,
        status: workflow.status,
      })
    }
    if (!this.options.review.isApproved(workflowId)) {
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'The current plan must be approved before execution starts.', { workflowId })
    }
    return this.options.repositories.tasks
      .listByWorkflow(workflowId)
      .filter((task) => !TERMINAL_TASK_STATUSES.has(task.status))
      .filter((task) => !this.options.repositories.taskAssignments.getActiveByTask(task.id))
      .map((task) => ({ taskId: task.id, title: titles.get(task.id) ?? null }))
  }

  private assertStartable(workflowId: string): void {
    if (this.startBlockers(workflowId, new Map()).length > 0) {
      throw new ForgeErrorImpl('CONFLICT', 'A task lost its assignment while confirming; review and start again.', { workflowId })
    }
  }

  /**
   * workflow:start-execution. Requires the fingerprint-bound plan approval and
   * an active assignment per task; then main shows a native confirmation of
   * the exact task -> profile@version set and, only on confirm, records an
   * `execution_start` approval bound to sha256(plan fingerprint + sorted
   * assignmentId:snapshotHash) before calling E1's startExecution.
   */
  async startExecution(workflowId: string, actor = 'user'): Promise<WorkflowStartExecutionResult> {
    const titles = this.planTitles(workflowId)
    const unassigned = this.startBlockers(workflowId, titles)
    if (unassigned.length > 0) {
      return { started: false, reason: 'unassigned_tasks', unassignedTasks: unassigned, dispatchEnabled: this.enabled }
    }

    // Main-owned confirmation of exactly what will be authorized: each task ->
    // profile name@version (+ actual file-tool and command capabilities).
    const shown = this.executionApprovals.currentBinding(workflowId)
    const confirmed = await this.options.confirmation.confirm(this.describeBinding('start_execution', shown, titles))
    // Re-validate after the dialog: nothing displayed may have changed.
    this.assertStartable(workflowId)
    const binding = this.executionApprovals.currentBinding(workflowId)
    if (!confirmed) return { started: false, reason: 'user_declined', dispatchEnabled: this.enabled }
    if (binding.hash !== shown.hash) {
      throw new ForgeErrorImpl('CONFLICT', 'The plan or its assignments changed while confirming; review them and start again.', { workflowId })
    }
    const approval = this.executionApprovals.record(binding, 'Execution start confirmed by user.')

    // E1's explicit start: re-checks the plan approval gate inside the state
    // machine, transitions awaiting_approval -> executing, computes the ready set.
    let tick
    try {
      tick = await this.scheduler.startExecution(workflowId, actor)
    } catch (error) {
      this.executionApprovals.revoke(workflowId, `Execution start failed (approval ${approval.id}).`)
      throw error
    }
    const tasks = this.options.repositories.tasks.listByWorkflow(workflowId)
    return {
      started: true,
      workflow: this.requireWorkflow(workflowId),
      readyTaskIds: tasks.filter((task) => task.status === 'ready').map((task) => task.id),
      blockedTaskIds: tasks.filter((task) => task.status === 'blocked').map((task) => task.id),
      dispatchedCount: tick.dispatched.length,
      dispatchEnabled: this.enabled,
      note: this.enabled ? DISPATCH_ENABLED_NOTE : DISPATCH_DISABLED_NOTE,
    }
  }

  private describeBinding(kind: HumanConfirmationKind, binding: ExecutionBinding, titles: Map<string, string>): HumanConfirmationRequest {
    const sorted = [...binding.assignments].sort((a, b) => (titles.get(a.taskId) ?? a.taskId).localeCompare(titles.get(b.taskId) ?? b.taskId))
    const many = sorted.length > MAX_LISTED_ASSIGNMENTS
    const lines = many
      ? this.profileCounts(sorted)
      : sorted.map((assignment) => {
          const profile = assignment.profileSnapshot.profile
          const canWriteWithFileTool = profile.toolPermissions.some((tool) => tool === 'write_file' || tool === 'edit_file')
          const flags = [profile.filesystem.readOnly ? 'read-only' : canWriteWithFileTool ? 'writes files' : 'no write/edit tools', ...(profile.toolPermissions.includes('run_command') ? ['run_command'] : [])]
          // Exact rendering: JSON.stringify escapes control characters and never truncates a title.
          return `• ${JSON.stringify(titles.get(assignment.taskId) ?? assignment.taskId)} -> ${JSON.stringify(profile.name)}@v${assignment.profileVersion} [${flags.join(', ')}]`
        })
    const verb = kind === 'start_execution' ? 'Start execution' : 'Confirm the assignment set'
    return {
      kind,
      title: verb,
      message: `${verb}: ${binding.assignments.length} task(s) will be authorized to run with these agent profiles.`,
      detail: [
        ...(many
          ? [`${sorted.length} task(s); task-by-task details are in the Plan Review screen. This dialog lists exact counts per profile:`, ...lines]
          : lines),
        '',
        `Plan fingerprint: ${binding.planFingerprint}`,
        `Assignment set hash: ${binding.hash}`,
        'Any later assignment change requires a new confirmation before further tasks can start.',
      ].join('\n'),
      confirmLabel: kind === 'start_execution' ? 'Start execution' : 'Confirm assignments',
    }
  }

  /** Exact counts per profile@version, used when a task list is too long to display safely. */
  private profileCounts(assignments: ExecutionBinding['assignments']): string[] {
    const counts = new Map<string, number>()
    for (const assignment of assignments) {
      const label = `${JSON.stringify(assignment.profileSnapshot.profile.name)}@v${assignment.profileVersion}`
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, count]) => `• ${count} task(s) -> ${label}`)
  }

  /**
   * Re-confirms the current plan + assignment set of a started workflow
   * (executing / paused / blocked). Until confirmed, ExecutionStartGate is
   * false and the dispatch wiring must not claim new tasks of this workflow.
   */
  async renewExecutionApproval(workflowId: string): Promise<RenewExecutionApprovalResult> {
    this.assertRenewable(workflowId)
    if (this.executionApprovals.isApproved(workflowId)) return { workflowId, executionApproved: true, reason: 'already_approved' }
    const titles = this.planTitles(workflowId)
    const shown = this.executionApprovals.currentBinding(workflowId)
    const confirmed = await this.options.confirmation.confirm(this.describeBinding('renew_execution', shown, titles))
    this.assertRenewable(workflowId)
    if (!confirmed) return { workflowId, executionApproved: false, reason: 'user_declined' }
    const binding = this.executionApprovals.currentBinding(workflowId)
    if (binding.hash !== shown.hash) {
      throw new ForgeErrorImpl('CONFLICT', 'Assignments changed while confirming; review them and confirm again.', { workflowId })
    }
    this.executionApprovals.record(binding, 'Assignment set re-confirmed by user.')
    // The pre-claim gate is open again: dispatch what is ready now (task W).
    if (this.enabled) {
      void this.scheduler.tick(workflowId).catch((error: unknown) => this.options.onError?.(error, 'renew-tick'))
    }
    return { workflowId, executionApproved: true }
  }

  private assertRenewable(workflowId: string): void {
    const workflow = this.requireWorkflow(workflowId)
    if (!RUNNING_STATUSES.has(workflow.status) && workflow.status !== 'blocked') {
      throw new ForgeErrorImpl('CONFLICT', `Only a started workflow can re-confirm its assignments (it is "${workflow.status}").`, {
        workflowId,
        status: workflow.status,
      })
    }
  }

  /**
   * Assignment changes (assign-manual, accept-suggestion, auto-assign, revoke)
   * of an executing or paused workflow need a native confirmation in main;
   * after the change the execution_start approval no longer matches (gate
   * false) and the human is asked to confirm the new set. Declining the first
   * dialog applies nothing (PERMISSION_DENIED, reason user_declined).
   * Before start (awaiting_approval) changes apply directly: start-execution
   * confirms the final set.
   */
  async guardAssignmentChange<T>(workflowId: string | null, description: string, apply: () => T): Promise<T> {
    const workflow = workflowId ? this.options.repositories.workflows.getById(workflowId) : null
    if (!workflow || !RUNNING_STATUSES.has(workflow.status)) return apply()
    const confirmed = await this.options.confirmation.confirm({
      kind: 'assignment_change',
      title: 'Change assignments of a running workflow',
      message: `Change task assignments while the workflow is ${workflow.status}?`,
      detail: [
        displayText(description, 600),
        '',
        'After the change, no new task of this workflow can start until you confirm the resulting assignment set.',
      ].join('\n'),
      confirmLabel: 'Change assignments',
    })
    if (!confirmed) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'The assignment change was not confirmed.', { workflowId: workflow.id, reason: 'user_declined' })
    }
    const result = apply()
    const after = this.options.repositories.workflows.getById(workflow.id)
    if (after && RUNNING_STATUSES.has(after.status) && !this.executionApprovals.isApproved(workflow.id)) {
      try {
        await this.renewExecutionApproval(workflow.id)
      } catch (error) {
        // The change is applied; the gate stays closed until a later renewal.
        this.options.onError?.(error, 'renew-execution-approval')
      }
    }
    return result
  }

  pause(workflowId: string, reason?: string, actor = 'user'): WorkflowControlResult {
    this.requireWorkflow(workflowId)
    this.scheduler.pauseWorkflow(workflowId, boundedUserReason(reason, 'Paused by user.'), actor)
    return this.result(workflowId)
  }

  /**
   * paused -> executing. Task W: the ExecutionStartGate is checked here too:
   * if the plan or the assignment set changed while paused, the human must
   * re-confirm (renew-execution-approval) before the workflow may resume.
   */
  async resume(workflowId: string, actor = 'user'): Promise<WorkflowControlResult> {
    const workflow = this.requireWorkflow(workflowId)
    if (workflow.status === 'paused' && !this.executionApprovals.isApproved(workflowId)) {
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'The plan or its assignments changed; confirm the current assignment set before resuming.', {
        workflowId,
        reason: 'execution_not_approved',
      })
    }
    await this.scheduler.resumeWorkflow(workflowId, actor)
    return this.result(workflowId)
  }

  /** Why a human retry of `taskId` is not allowed, or null. */
  private retryBlocker(taskId: string): { task: Task; problem: string | null; reason: string | null } {
    const task = this.options.repositories.tasks.getById(taskId)
    if (!task) throw new ForgeErrorImpl('NOT_FOUND', 'Task does not exist.', { taskId })
    const workflow = this.requireWorkflow(task.workflowId)
    if (task.status !== 'failed') return { task, problem: `Only a failed task can be retried (it is "${task.status}").`, reason: 'not_failed' }
    if (!['executing', 'blocked', 'paused'].includes(workflow.status) || workflow.cancelRequestedAt) {
      return { task, problem: `The workflow is "${workflow.status}"; tasks can only be retried while it runs.`, reason: 'workflow_not_running' }
    }
    const violation = this.options.repositories.dispatch.listByTask(task.id).find(
      (attempt) => attempt.failureClass && NON_OVERRIDABLE_FAILURES.has(attempt.failureClass)
    )
    if (violation) {
      return { task, problem: `Attempt ${violation.attempt} recorded ${violation.failureClass}. A policy violation cannot be retried.`, reason: 'policy_violation' }
    }
    const assignment = createAssignmentLookup(this.options.repositories.taskAssignments).getActiveAssignment(task.id)
    if (!assignment) return { task, problem: 'The task has no active assignment.', reason: 'unassigned' }
    const maxAttempts = effectiveMaxAttempts(task, assignment)
    if (task.attemptCount >= maxAttempts) {
      return { task, problem: `The task used all ${maxAttempts} attempt(s) its budget allows.`, reason: 'attempts_exhausted' }
    }
    return { task, problem: null, reason: null }
  }

  /**
   * forge:task:retry — explicit human retry (failed -> ready) of a task that
   * still has attempts left. Policy violations are never retried. Main shows
   * a native confirmation; nothing changes unless the human confirms.
   */
  async retryTask(taskId: string, actor = 'user'): Promise<TaskRetryResult> {
    const before = this.retryBlocker(taskId)
    if (before.problem) throw new ForgeErrorImpl('CONFLICT', before.problem, { taskId, reason: before.reason })
    const title = this.planTitles(before.task.workflowId).get(taskId) ?? before.task.objective
    const latest = this.options.repositories.dispatch.latestForTask(taskId)
    const confirmed = await this.options.confirmation.confirm({
      kind: 'retry_task',
      title: 'Retry task',
      message: `Retry the failed task "${displayText(title, 160)}"?`,
      detail: [
        `Attempts used: ${before.task.attemptCount}`,
        latest?.failureClass ? `Last failure: ${latest.failureClass}${latest.failureReason ? ` — ${displayText(latest.failureReason, 300)}` : ''}` : null,
        '',
        'A new agent instance runs the task again in a fresh worktree with the same assigned profile.',
      ]
        .filter((line): line is string => line !== null)
        .join('\n'),
      confirmLabel: 'Retry task',
    })
    const after = this.retryBlocker(taskId)
    if (!confirmed) return { retried: false, reason: 'user_declined', task: after.task }
    if (after.problem) throw new ForgeErrorImpl('CONFLICT', after.problem, { taskId, reason: after.reason })
    this.scheduler.tasks.transition(taskId, 'failed', 'ready', {
      reason: 'retry requested by user',
      actor,
      patch: { failureReason: null, resultSummary: null },
    })
    this.scheduler.workflows.recompute(after.task.workflowId)
    await this.scheduler.tick(after.task.workflowId)
    return { retried: true, task: this.options.repositories.tasks.getById(taskId)! }
  }

  /** Cancels any non-terminal workflow. A planning workflow has its planner run aborted. */
  async cancel(workflowId: string, reason?: string, actor = 'user'): Promise<WorkflowControlResult | CancelPlanningResult> {
    const workflow = this.requireWorkflow(workflowId)
    if (workflow.status === 'planning') return this.options.createPlan.cancel(workflowId)
    const why = boundedUserReason(reason, 'Cancelled by user.')
    this.cancelWithRevocation(workflowId, why, actor)
    return this.result(workflowId)
  }

  /**
   * workflow:reject-plan. Decision (documented): a rejected plan CANCELS the
   * workflow (status 'cancelled', failureReason "Plan rejected: <reason>"),
   * because rejection is a deliberate user decision, not a failure. Its tasks
   * are cancelled and any plan approval is revoked. Re-planning creates a new
   * workflow (and a new planner session).
   */
  reject(workflowId: string, reason: string, actor = 'user'): WorkflowControlResult {
    const workflow = this.requireWorkflow(workflowId)
    if (workflow.status !== 'awaiting_approval') {
      throw new ForgeErrorImpl('CONFLICT', `Only a plan awaiting approval can be rejected (workflow is "${workflow.status}").`, {
        workflowId,
        status: workflow.status,
      })
    }
    this.cancelWithRevocation(workflowId, `Plan rejected: ${boundedUserReason(reason, 'no reason given')}`, actor)
    return this.result(workflowId)
  }

  private cancelWithRevocation(workflowId: string, reason: string, actor: string): void {
    // Cancel (workflow + tasks, one transaction inside the scheduler), then
    // revoke plan approvals. A cancelled workflow can never start, so the
    // order is fail-safe either way.
    this.scheduler.cancelWorkflow(workflowId, reason, actor)
    this.options.review.revokeApprovals(workflowId, reason)
    this.executionApprovals.revoke(workflowId, reason)
  }

  private planTitles(workflowId: string): Map<string, string> {
    try {
      return new Map(this.options.review.loadCurrentPlan(workflowId).plan.tasks.map((task) => [task.id, task.title]))
    } catch {
      return new Map()
    }
  }

  async dispose(): Promise<void> {
    await this.scheduler.shutdown()
  }
}
