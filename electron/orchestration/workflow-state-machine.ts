import {
  isTerminalWorkflowStatus,
  type DispatchAttempt,
  type Task,
  type Workflow,
  type WorkflowStatus,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type {
  Repositories,
  WorkflowTransitionOptions,
  WorkflowTransitionResult,
} from '../persistence/repositories'
import { systemClock, type Clock, type PlanApprovalGate } from './ports'
import { computeDoomed, isDependencyBlocked } from './ready-set'
import { EventOutbox, runInTransaction } from './task-state-machine'

export interface WorkflowStateMachineOptions {
  database: ForgeDatabase
  /** `dispatch` (optional) lets recompute honour attempt bounds snapshotted at claim time. */
  repositories: Pick<Repositories, 'workflows' | 'tasks'> & Partial<Pick<Repositories, 'dispatch'>>
  approvalGate: PlanApprovalGate
  outbox?: EventOutbox
  clock?: Clock
}

/** Task statuses that represent forward progress regardless of dependencies. */
const ACTIVE_STATUSES = new Set<Task['status']>(['ready', 'assigned', 'running', 'awaiting_approval', 'review'])

/**
 * True if some task can still make progress: an active task that is not a
 * ready/assigned task with exhausted attempts, or a pending /
 * dependency-blocked task none of whose (transitive) dependencies is
 * permanently broken (failed, cancelled, missing or exhausted).
 */
export function canMakeProgress(tasks: readonly Task[], isExhausted: (task: Task) => boolean = () => false): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const exhausted = (task: Task) => (task.status === 'ready' || task.status === 'assigned') && isExhausted(task)
  const doomed = computeDoomed(tasks, { isExhausted: (ref) => exhausted(byId.get(ref.id)!) })
  return tasks.some(
    (task) =>
      (ACTIVE_STATUSES.has(task.status) && !exhausted(task)) ||
      ((task.status === 'pending' || isDependencyBlocked(task)) && !doomed.has(task.id))
  )
}

/**
 * Attempt exhaustion as the scheduler sees it: the task's own bound, or the
 * effective bound snapshotted on its latest dispatch attempt
 * (min(task.maxAttempts, budgets.maxRetries + 1)).
 */
export function attemptsExhausted(task: Task, latestAttempt: DispatchAttempt | null): boolean {
  if (task.attemptCount >= task.maxAttempts) return true
  return latestAttempt !== null && latestAttempt.attempt >= latestAttempt.maxAttempts && task.attemptCount >= latestAttempt.attempt
}

/** Workflow states in which new dispatch is permitted. */
export function isDispatchAllowed(workflow: Workflow): boolean {
  return workflow.status === 'executing' && !workflow.cancelRequestedAt && !workflow.pausedAt
}

/**
 * Validated, compare-and-set workflow transitions with an audit trail.
 * `awaiting_approval -> executing` is reachable ONLY via startExecution, which
 * requires PlanApprovalGate.isApproved. Plan approval alone never starts work.
 */
export class WorkflowStateMachine {
  readonly outbox: EventOutbox
  private readonly clock: Clock

  constructor(private readonly options: WorkflowStateMachineOptions) {
    this.outbox = options.outbox ?? new EventOutbox()
    this.clock = options.clock ?? systemClock
  }

  get(workflowId: string): Workflow {
    const workflow = this.options.repositories.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
    return workflow
  }

  transition(
    workflowId: string,
    from: WorkflowStatus,
    to: WorkflowStatus,
    options: WorkflowTransitionOptions = {}
  ): WorkflowTransitionResult {
    if (from === 'awaiting_approval' && to === 'executing') {
      throw new ForgeErrorImpl('CONFLICT', 'Execution can only be started through startExecution.', { workflowId })
    }
    return this.write(workflowId, from, to, options)
  }

  private write(
    workflowId: string,
    from: WorkflowStatus,
    to: WorkflowStatus,
    options: WorkflowTransitionOptions
  ): WorkflowTransitionResult {
    return runInTransaction(this.options.database, this.outbox, () => {
      const result = this.options.repositories.workflows.transitionStatus(workflowId, from, to, options)
      this.outbox.defer(result.event)
      return result
    })
  }

  /**
   * Explicit start: awaiting_approval -> executing, only when the plan is
   * approved. Throws APPROVAL_REQUIRED if not approved, CONFLICT if the
   * workflow is not awaiting approval. Does not dispatch anything itself.
   */
  startExecution(workflowId: string, actor = 'user'): WorkflowTransitionResult {
    const workflow = this.get(workflowId)
    if (workflow.status !== 'awaiting_approval') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}", expected "awaiting_approval".`, {
        workflowId,
        actual: workflow.status,
      })
    }
    if (workflow.cancelRequestedAt) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow cancellation was requested.', { workflowId })
    }
    if (!this.options.approvalGate.isApproved(workflowId)) {
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'The workflow plan must be approved before execution starts.', {
        workflowId,
      })
    }
    return this.write(workflowId, 'awaiting_approval', 'executing', {
      actor,
      reason: 'execution started',
      patch: { startedAt: this.clock.now(), pausedAt: null, pauseReason: null },
    })
  }

  /** No new dispatch while paused; running attempts are allowed to finish. */
  pause(workflowId: string, reason: string, actor = 'user'): WorkflowTransitionResult {
    const workflow = this.get(workflowId)
    return this.transition(workflowId, workflow.status, 'paused', {
      actor,
      reason,
      patch: { pausedAt: this.clock.now(), pauseReason: reason },
    })
  }

  resume(workflowId: string, actor = 'user'): WorkflowTransitionResult {
    return this.transition(workflowId, 'paused', 'executing', {
      actor,
      reason: 'resumed',
      patch: { pausedAt: null, pauseReason: null },
    })
  }

  /** Marks cancel requested and moves a non-terminal workflow to cancelled. */
  cancel(workflowId: string, reason: string, actor = 'user'): WorkflowTransitionResult {
    const workflow = this.get(workflowId)
    if (isTerminalWorkflowStatus(workflow.status)) {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is already "${workflow.status}".`, { workflowId })
    }
    const at = this.clock.now()
    return this.write(workflowId, workflow.status, 'cancelled', {
      actor,
      reason,
      patch: { cancelRequestedAt: workflow.cancelRequestedAt ?? at, failureReason: reason, completedAt: at },
    })
  }

  /**
   * Recomputes an executing/blocked workflow from its tasks:
   * all completed -> integration_review; any progress possible -> executing;
   * otherwise (no task can EVER progress, including transitively blocked
   * chains) -> blocked with a reason. `blocked` is chosen over `failed`
   * because it is recoverable: an explicit human retry (failed -> ready) of a
   * task that still has attempts left makes progress possible again and the
   * next recompute returns to executing. A ready task whose attempts are
   * exhausted is NOT progress (it can never be dispatched). Paused /
   * terminal / pre-execution workflows are untouched.
   */
  recompute(workflowId: string): WorkflowTransitionResult[] {
    return runInTransaction(this.options.database, this.outbox, () => {
      const records: WorkflowTransitionResult[] = []
      const workflow = this.get(workflowId)
      if (workflow.status !== 'executing' && workflow.status !== 'blocked') return records
      const tasks = this.options.repositories.tasks.listByWorkflow(workflowId)
      if (tasks.length === 0) return records

      const allCompleted = tasks.every((task) => task.status === 'completed')
      const dispatch = this.options.repositories.dispatch
      const progress = canMakeProgress(tasks, (task) => attemptsExhausted(task, dispatch?.latestForTask(task.id) ?? null))
      let status: WorkflowStatus = workflow.status

      if (allCompleted || progress) {
        if (status === 'blocked') {
          records.push(this.write(workflowId, 'blocked', 'executing', { reason: 'progress possible', patch: { failureReason: null } }))
          status = 'executing'
        }
        if (allCompleted) {
          records.push(this.write(workflowId, 'executing', 'integration_review', { reason: 'all tasks completed' }))
        }
      } else if (status === 'executing') {
        const stuck = tasks
          .filter((task) => task.status !== 'completed')
          .map((task) => `${task.id}:${task.status}`)
          .sort()
        const reason = `no runnable tasks (${stuck.join(', ')})`.slice(0, 2_000)
        records.push(this.write(workflowId, 'executing', 'blocked', { reason, patch: { failureReason: reason } }))
      }
      return records
    })
  }
}
