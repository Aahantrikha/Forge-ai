import {
  computeRetryBackoffMs,
  dispatchIdempotencyKey,
  isActiveDispatchState,
  isRetryableFailure,
  isTerminalWorkflowStatus,
  DEFAULT_BACKOFF_POLICY,
  type BackoffPolicy,
  type DispatchAttempt,
  type DispatchFailureClass,
  type Task,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { boundedReason, systemClock, type ActiveAssignment, type Clock } from './ports'
import { EventOutbox, TaskStateMachine } from './task-state-machine'
import { isDispatchAllowed } from './workflow-state-machine'

export const DEFAULT_LEASE_MS = 30_000

export interface DispatchLedgerOptions {
  database: ForgeDatabase
  repositories: Pick<Repositories, 'dispatch' | 'tasks' | 'workflows'>
  outbox?: EventOutbox
  clock?: Clock
  leaseMs?: number
  backoff?: BackoffPolicy
}

export interface ClaimInput {
  taskId: string
  /** Attempt number the caller decided on (task.attemptCount + 1 at decision time). */
  attempt: number
  assignment: ActiveAssignment
  leaseOwner: string
}

export interface ClaimResult {
  attempt: DispatchAttempt
  /** false => the idempotency key already existed; nothing was changed. */
  created: boolean
}

export type SettleState = 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'abandoned'

export interface SettleInput {
  attemptId: string
  state: SettleState
  failureClass?: DispatchFailureClass
  reason?: string
  summary?: string
}

export interface SettleResult {
  /** false => attempt was already terminal (e.g. cancelled first); nothing changed. */
  settled: boolean
  attempt: DispatchAttempt
  task: Task | null
  retryScheduled: boolean
  retryNotBefore: number | null
}

/** Effective attempt bound: min(task.maxAttempts, budgets.maxRetries + 1). */
export function effectiveMaxAttempts(task: Pick<Task, 'maxAttempts'>, assignment: ActiveAssignment): number {
  return Math.max(1, Math.min(task.maxAttempts, Math.max(0, assignment.budgets.maxRetries) + 1))
}

function isConstraintError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : ''
  return code.startsWith('SQLITE_CONSTRAINT')
}

const FAILURE_CLASS_FOR_STATE: Record<Exclude<SettleState, 'succeeded'>, DispatchFailureClass> = {
  failed: 'execution_failed',
  cancelled: 'cancelled',
  timed_out: 'timeout',
  abandoned: 'abandoned',
}

/**
 * Durable, idempotent dispatch ledger. All state changes are compare-and-set
 * and the attempt row, the task status and the retry decision are written in
 * one transaction.
 */
export class DispatchLedger {
  readonly outbox: EventOutbox
  readonly tasks: TaskStateMachine
  readonly leaseMs: number
  private readonly clock: Clock
  private readonly backoff: BackoffPolicy

  constructor(private readonly options: DispatchLedgerOptions) {
    this.outbox = options.outbox ?? new EventOutbox()
    this.clock = options.clock ?? systemClock
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
    this.backoff = options.backoff ?? DEFAULT_BACKOFF_POLICY
    this.tasks = new TaskStateMachine({ database: options.database, repositories: options.repositories, outbox: this.outbox })
  }

  private get repo() {
    return this.options.repositories.dispatch
  }

  /** IMMEDIATE write transaction so concurrent connections serialise on the claim. */
  private writeTx<T>(fn: () => T): T {
    const db = this.options.database.db
    if (db.inTransaction) return fn()
    try {
      const result = db.transaction(fn).immediate()
      this.outbox.flush()
      return result
    } catch (error) {
      this.outbox.discard()
      throw error
    }
  }

  /**
   * Atomically claims a task for one attempt and moves it to `running`.
   * Idempotent: a second claim of the same (task, attempt) key returns the
   * existing attempt with created=false and changes nothing.
   */
  claim(input: ClaimInput): ClaimResult {
    const key = dispatchIdempotencyKey(input.taskId, input.attempt)
    return this.writeTx(() => {
      const existing = this.repo.getByIdempotencyKey(key)
      if (existing) return { attempt: existing, created: false }

      const task = this.options.repositories.tasks.getById(input.taskId)
      if (!task) throw new ForgeErrorImpl('NOT_FOUND', 'Task not found.', { taskId: input.taskId })
      const workflow = this.options.repositories.workflows.getById(task.workflowId)
      if (!workflow || !isDispatchAllowed(workflow)) {
        throw new ForgeErrorImpl('CONFLICT', 'Workflow does not permit dispatch.', {
          taskId: task.id,
          workflowStatus: workflow?.status,
          cancelRequested: Boolean(workflow?.cancelRequestedAt),
          paused: Boolean(workflow?.pausedAt),
        })
      }
      if (task.status !== 'ready' && task.status !== 'assigned') {
        throw new ForgeErrorImpl('CONFLICT', `Task is "${task.status}", not dispatchable.`, { taskId: task.id })
      }
      if (input.attempt !== task.attemptCount + 1) {
        throw new ForgeErrorImpl('CONFLICT', 'Stale dispatch decision (attempt number mismatch).', {
          taskId: task.id,
          attempt: input.attempt,
          attemptCount: task.attemptCount,
        })
      }
      const maxAttempts = effectiveMaxAttempts(task, input.assignment)
      if (input.attempt > maxAttempts) {
        throw new ForgeErrorImpl('CONFLICT', 'Task has exhausted its attempts.', { taskId: task.id, maxAttempts })
      }

      const at = this.clock.now()
      let attempt: DispatchAttempt
      try {
        attempt = this.repo.insertClaimed({
          workflowId: task.workflowId,
          taskId: task.id,
          attempt: input.attempt,
          assignmentId: input.assignment.assignmentId,
          profileId: input.assignment.profileId,
          profileVersion: input.assignment.profileVersion,
          leaseOwner: input.leaseOwner,
          leaseExpiresAt: at + this.leaseMs,
          timeoutMs: input.assignment.budgets.timeoutMs,
          maxAttempts,
          at,
        })
      } catch (error) {
        if (!isConstraintError(error)) throw error
        const raced = this.repo.getByIdempotencyKey(key)
        if (raced) return { attempt: raced, created: false }
        throw new ForgeErrorImpl('CONFLICT', 'Task already has an active dispatch attempt.', { taskId: task.id })
      }

      this.tasks.transition(task.id, task.status, 'running', {
        reason: `dispatch attempt ${input.attempt}`,
        actor: input.leaseOwner,
        patch: { attemptCount: input.attempt, startedAt: at, failureReason: null },
      })
      return { attempt, created: true }
    })
  }

  markProvisioning(attemptId: string): DispatchAttempt | null {
    return this.repo.tryTransition(attemptId, 'claimed', 'provisioning', {}, this.clock.now())
  }

  /** Records the attempt's worktree on both the attempt and the task. */
  recordWorktree(attemptId: string, worktreeId: string, worktreePath: string): boolean {
    return this.writeTx(() => {
      const at = this.clock.now()
      const updated = this.repo.updateActive(attemptId, { worktreeId, worktreePath }, at)
      if (!updated) return false
      const attempt = this.repo.getById(attemptId)!
      this.options.repositories.tasks.update(attempt.taskId, { worktreeId })
      return true
    })
  }

  markRunning(attemptId: string, from: 'claimed' | 'provisioning'): DispatchAttempt | null {
    const at = this.clock.now()
    const attempt = this.repo.getById(attemptId)
    if (!attempt) return null
    return this.repo.tryTransition(attemptId, from, 'running', { startedAt: at, deadlineAt: at + attempt.timeoutMs }, at)
  }

  heartbeat(attemptId: string, leaseOwner: string): boolean {
    const at = this.clock.now()
    return this.repo.heartbeat(attemptId, leaseOwner, at + this.leaseMs, at)
  }

  /**
   * Terminal settle of an attempt + task transition + retry decision, in one
   * transaction. Retries only when the failure class is retryable, the
   * attempt bound is not reached, and the workflow/task is not cancelled.
   */
  settle(input: SettleInput): SettleResult {
    return this.writeTx(() => {
      const current = this.repo.getById(input.attemptId)
      if (!current) throw new ForgeErrorImpl('NOT_FOUND', 'Dispatch attempt not found.', { attemptId: input.attemptId })
      const unchanged: SettleResult = {
        settled: false,
        attempt: current,
        task: this.options.repositories.tasks.getById(current.taskId),
        retryScheduled: false,
        retryNotBefore: null,
      }
      if (!isActiveDispatchState(current.state)) return unchanged
      if (input.state === 'succeeded' && current.state !== 'running') {
        throw new ForgeErrorImpl('CONFLICT', 'Only a running attempt can succeed.', { attemptId: current.id })
      }

      const at = this.clock.now()
      const failureClass = input.state === 'succeeded' ? null : input.failureClass ?? FAILURE_CLASS_FOR_STATE[input.state]
      const reason = input.state === 'succeeded' ? null : boundedReason(input.reason, input.state)
      const attempt = this.repo.tryTransition(
        current.id,
        current.state,
        input.state,
        {
          failureClass,
          failureReason: reason,
          resultSummary: input.summary ? boundedReason(input.summary) : null,
          finishedAt: at,
          leaseExpiresAt: null,
        },
        at
      )
      if (!attempt) return unchanged

      let task = this.options.repositories.tasks.getById(attempt.taskId)
      let retryScheduled = false
      let retryNotBefore: number | null = null
      if (!task) return { settled: true, attempt, task, retryScheduled, retryNotBefore }

      if (input.state === 'succeeded') {
        if (task.status === 'running') {
          task = this.tasks.transition(task.id, 'running', 'review', {
            reason: 'attempt succeeded; awaiting verification',
            patch: { resultSummary: attempt.resultSummary },
          }).task
        }
      } else if (input.state === 'cancelled') {
        if (task.status !== 'completed' && task.status !== 'cancelled' && task.status !== 'failed') {
          task = this.tasks.transition(task.id, task.status, 'cancelled', { reason: reason ?? 'cancelled' }).task
        }
      } else if (task.status === 'running' || task.status === 'awaiting_approval') {
        task = this.tasks.transition(task.id, task.status, 'failed', {
          reason: `${input.state}: ${reason}`,
          patch: { failureReason: `${failureClass}: ${reason}` },
        }).task
        const workflow = this.options.repositories.workflows.getById(task.workflowId)
        const workflowCancelled = !workflow || Boolean(workflow.cancelRequestedAt) || isTerminalWorkflowStatus(workflow.status)
        if (
          failureClass &&
          isRetryableFailure(failureClass) &&
          attempt.attempt < attempt.maxAttempts &&
          !workflowCancelled
        ) {
          retryNotBefore = at + computeRetryBackoffMs(attempt.attempt, this.backoff)
          this.repo.setRetryNotBefore(attempt.id, retryNotBefore, at)
          task = this.tasks.transition(task.id, 'failed', 'ready', {
            reason: `retry ${attempt.attempt + 1}/${attempt.maxAttempts} after ${failureClass}`,
          }).task
          retryScheduled = true
        }
      }
      return { settled: true, attempt: this.repo.getById(attempt.id)!, task, retryScheduled, retryNotBefore }
    })
  }

  /** Cancels every active attempt of a task (ledger first, so late results are ignored). */
  cancelActiveForTask(taskId: string, reason: string): SettleResult[] {
    return this.writeTx(() => {
      const active = this.repo.activeForTask(taskId)
      return active ? [this.settle({ attemptId: active.id, state: 'cancelled', failureClass: 'cancelled', reason })] : []
    })
  }

  /** Lease expired (owner stopped heart-beating) => abandoned (retry-eligible or failed). */
  expireLeases(): SettleResult[] {
    return this.writeTx(() =>
      this.repo
        .listExpiredLeases(this.clock.now())
        .map((attempt) =>
          this.settle({ attemptId: attempt.id, state: 'abandoned', failureClass: 'abandoned', reason: 'lease expired' })
        )
    )
  }

  /** Running past the per-attempt deadline => timed_out. */
  expireOverdue(): SettleResult[] {
    return this.writeTx(() =>
      this.repo
        .listOverdue(this.clock.now())
        .map((attempt) =>
          this.settle({ attemptId: attempt.id, state: 'timed_out', failureClass: 'timeout', reason: 'attempt deadline exceeded' })
        )
    )
  }

  /** Earliest time the task may be dispatched again (backoff), or null. */
  retryNotBefore(taskId: string): number | null {
    return this.repo.latestForTask(taskId)?.retryNotBefore ?? null
  }
}
