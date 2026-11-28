import type {
  CancelPlanningResult,
  RenewExecutionApprovalResult,
  Task,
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
import { ExecutionStartApprovals, type ExecutionBinding } from './execution-start-gate'
import { displayText, type HumanConfirmation, type HumanConfirmationKind, type HumanConfirmationRequest } from './human-confirmation'
import type { PlanReviewService } from './plan-review-service'
import { TaskExecutionError, type TaskExecutor, type WorktreeProvisioner } from './ports'
import { ExecutionScheduler } from './scheduler'

export const DISPATCH_DISABLED_NOTE =
  'Execution started: the workflow is executing and its ready set was computed, but agent dispatch is not wired yet ' +
  '(a later task). No task was dispatched, no worktree was created and no agent was started.'

const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['completed', 'cancelled'])
const RUNNING_STATUSES = new Set<WorkflowStatus>(['executing', 'paused'])
const MAX_LISTED_ASSIGNMENTS = 40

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

  constructor(private readonly options: WorkflowControlServiceOptions) {
    this.executionApprovals = new ExecutionStartApprovals({
      database: options.database,
      repositories: options.repositories,
      events: options.events,
      review: options.review,
    })
    this.scheduler = new ExecutionScheduler({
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

  get dispatchEnabled(): false {
    return false
  }

  private requireWorkflow(workflowId: string) {
    const workflow = this.options.repositories.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId })
    return workflow
  }

  private result(workflowId: string): WorkflowControlResult {
    return { workflow: this.requireWorkflow(workflowId), dispatchEnabled: false }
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
      return { started: false, reason: 'unassigned_tasks', unassignedTasks: unassigned, dispatchEnabled: false }
    }

    // Main-owned confirmation of exactly what will be authorized: each task ->
    // profile name@version (+ read-only / run_command flags).
    const shown = this.executionApprovals.currentBinding(workflowId)
    const confirmed = await this.options.confirmation.confirm(this.describeBinding('start_execution', shown, titles))
    // Re-validate after the dialog: nothing displayed may have changed.
    this.assertStartable(workflowId)
    const binding = this.executionApprovals.currentBinding(workflowId)
    if (!confirmed) return { started: false, reason: 'user_declined', dispatchEnabled: false }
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
    if (tick.dispatched.length > 0) {
      // Unreachable with a zero-capacity scheduler; fail loudly if it ever happens.
      throw new ForgeErrorImpl('INTERNAL', 'Dispatch is disabled but an attempt was claimed.', { workflowId })
    }
    const tasks = this.options.repositories.tasks.listByWorkflow(workflowId)
    return {
      started: true,
      workflow: this.requireWorkflow(workflowId),
      readyTaskIds: tasks.filter((task) => task.status === 'ready').map((task) => task.id),
      blockedTaskIds: tasks.filter((task) => task.status === 'blocked').map((task) => task.id),
      dispatchedCount: 0,
      dispatchEnabled: false,
      note: DISPATCH_DISABLED_NOTE,
    }
  }

  private describeBinding(kind: HumanConfirmationKind, binding: ExecutionBinding, titles: Map<string, string>): HumanConfirmationRequest {
    const lines = [...binding.assignments]
      .sort((a, b) => (titles.get(a.taskId) ?? a.taskId).localeCompare(titles.get(b.taskId) ?? b.taskId))
      .slice(0, MAX_LISTED_ASSIGNMENTS)
      .map((assignment) => {
        const profile = assignment.profileSnapshot.profile
        const flags = [profile.filesystem.readOnly ? 'read-only' : 'writes files', ...(profile.toolPermissions.includes('run_command') ? ['run_command'] : [])]
        return `• ${displayText(titles.get(assignment.taskId) ?? assignment.taskId, 80)} -> ${displayText(profile.name, 60)}@v${assignment.profileVersion} [${flags.join(', ')}]`
      })
    const more = binding.assignments.length - lines.length
    const verb = kind === 'start_execution' ? 'Start execution' : 'Confirm the assignment set'
    return {
      kind,
      title: verb,
      message: `${verb}: ${binding.assignments.length} task(s) will be authorized to run with these agent profiles.`,
      detail: [
        ...lines,
        ...(more > 0 ? [`… and ${more} more`] : []),
        '',
        `Plan fingerprint: ${binding.planFingerprint.slice(0, 12)}`,
        'Any later assignment change requires a new confirmation before further tasks can start.',
      ].join('\n'),
      confirmLabel: kind === 'start_execution' ? 'Start execution' : 'Confirm assignments',
    }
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

  async resume(workflowId: string, actor = 'user'): Promise<WorkflowControlResult> {
    this.requireWorkflow(workflowId)
    await this.scheduler.resumeWorkflow(workflowId, actor)
    return this.result(workflowId)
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
