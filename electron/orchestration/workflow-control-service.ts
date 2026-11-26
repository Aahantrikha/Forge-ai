import type {
  CancelPlanningResult,
  Task,
  WorkflowControlResult,
  WorkflowStartExecutionResult,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { createAssignmentLookup } from '../agents/profiles/assignment-service'
import type { TypedEventBus } from '../coordination/event-bus'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import type { CreatePlanCommand } from './create-plan-command'
import type { PlanReviewService } from './plan-review-service'
import { TaskExecutionError, type TaskExecutor, type WorktreeProvisioner } from './ports'
import { ExecutionScheduler } from './scheduler'

export const DISPATCH_DISABLED_NOTE =
  'Execution started: the workflow is executing and its ready set was computed, but agent dispatch is not wired yet ' +
  '(a later task). No task was dispatched, no worktree was created and no agent was started.'

const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['completed', 'cancelled'])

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

  constructor(private readonly options: WorkflowControlServiceOptions) {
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

  async startExecution(workflowId: string, actor = 'user'): Promise<WorkflowStartExecutionResult> {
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
    const titles = this.planTitles(workflowId)
    const unassigned = this.options.repositories.tasks
      .listByWorkflow(workflowId)
      .filter((task) => !TERMINAL_TASK_STATUSES.has(task.status))
      .filter((task) => !this.options.repositories.taskAssignments.getActiveByTask(task.id))
      .map((task) => ({ taskId: task.id, title: titles.get(task.id) ?? null }))
    if (unassigned.length > 0) {
      return { started: false, reason: 'unassigned_tasks', unassignedTasks: unassigned, dispatchEnabled: false }
    }

    // E1's explicit start: re-checks the approval gate inside the state machine,
    // transitions awaiting_approval -> executing, then computes the ready set.
    const tick = await this.scheduler.startExecution(workflowId, actor)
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
