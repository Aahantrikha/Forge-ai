import {
  computeRetryBackoffMs,
  dispatchIdempotencyKey,
  isActiveDispatchState,
  hasPolicyViolation,
  isRetryableFailure,
  isTerminalWorkflowStatus,
  DEFAULT_BACKOFF_POLICY,
  type BackoffPolicy,
  type DispatchAttempt,
  type DispatchFailureClass,
  type Task,
  type TaskStatus,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { findOwnershipConflict, type OwnershipClaim } from './conflict-detector'
import { boundedReason, systemClock, type ActiveAssignment, type Clock } from './ports'
import { EventOutbox, TaskStateMachine } from './task-state-machine'
import { isDispatchAllowed } from './workflow-state-machine'

export const DEFAULT_LEASE_MS = 30_000
export const DEFAULT_GLOBAL_CONCURRENCY = 4

type LedgerRepositories = Pick<Repositories, 'dispatch' | 'tasks' | 'workflows'>

export interface DispatchLedgerOptions {
  database: ForgeDatabase
  repositories: LedgerRepositories
  outbox?: EventOutbox
  clock?: Clock
  leaseMs?: number
  backoff?: BackoffPolicy
  /** Global cap re-checked inside every claim transaction (default 4). */
  globalConcurrency?: number
}

export interface ActiveSlot extends OwnershipClaim {
  profileId: string
}

/** Task statuses that keep file ownership even without a concurrency slot. */
export const OWNERSHIP_HOLDING_STATUSES: readonly TaskStatus[] = ['awaiting_approval', 'review']

export interface Occupancy {
  /** Attempts holding a concurrency slot (all projects; ownership only for `projectId`). */
  active: ActiveSlot[]
  /** Same-project tasks that hold file ownership without a slot (review / awaiting_approval). */
  holders: OwnershipClaim[]
}

/** Current slot and ownership occupancy, as seen by the caller's connection. */
export function loadOccupancy(repositories: LedgerRepositories, projectId: string): Occupancy {
  const projectOf = new Map<string, string | null>()
  const sameProject = (workflowId: string): boolean => {
    if (!projectOf.has(workflowId)) projectOf.set(workflowId, repositories.workflows.getById(workflowId)?.projectId ?? null)
    return projectOf.get(workflowId) === projectId
  }
  const active: ActiveSlot[] = []
  for (const attempt of repositories.dispatch.listActive()) {
    const task = repositories.tasks.getById(attempt.taskId)
    const owns = task && sameProject(attempt.workflowId)
    active.push({
      taskId: attempt.taskId,
      profileId: attempt.profileId,
      taskType: owns ? task.taskType : undefined,
      fileOwnership: owns ? task.fileOwnership : [],
    })
  }
  const activeIds = new Set(active.map((slot) => slot.taskId))
  const holders: OwnershipClaim[] = []
  for (const workflow of repositories.workflows.listByProject(projectId)) {
    for (const task of repositories.tasks.listByWorkflow(workflow.id)) {
      if (activeIds.has(task.id) || !OWNERSHIP_HOLDING_STATUSES.includes(task.status)) continue
      holders.push({ taskId: task.id, taskType: task.taskType, fileOwnership: task.fileOwnership })
    }
  }
  return { active, holders }
}

export interface ClaimInput {
  taskId: string
  /** Attempt number the caller decided on (task.attemptCount + 1 at decision time). */
  attempt: number
  assignment: ActiveAssignment
  leaseOwner: string
}

export interface CapacityRejection {
  reason: 'capacity'
  detail: 'global_cap' | 'profile_cap' | 'file_conflict'
  message: string
}

export interface ClaimResult {
  /** null only when the claim was rejected for capacity. */
  attempt: DispatchAttempt | null
  /** false => the idempotency key already existed (nothing changed) or the claim was rejected. */
  created: boolean
  rejection?: CapacityRejection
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

export interface RevokeResult {
  /** The attempt was still active and has now been settled with the non-retryable class. */
  settledActive: boolean
  /** A scheduled retry was revoked (task ready -> failed). */
  revokedRetry: boolean
  /** A newer attempt that was already running was failed (caller should abort it locally). */
  failedNewerAttemptId: string | null
  /** A task already in review (a later attempt succeeded) was failed (review -> failed). */
  failedReview?: boolean
}

/** Effective attempt bound: min(task.maxAttempts, budgets.maxRetries + 1). */
export function effectiveMaxAttempts(task: Pick<Task, 'maxAttempts'>, assignment: Pick<ActiveAssignment, 'budgets'>): number {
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
  readonly globalConcurrency: number
  private readonly clock: Clock
  private readonly backoff: BackoffPolicy

  constructor(private readonly options: DispatchLedgerOptions) {
    this.outbox = options.outbox ?? new EventOutbox()
    this.clock = options.clock ?? systemClock
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
    this.backoff = options.backoff ?? DEFAULT_BACKOFF_POLICY
    this.globalConcurrency = options.globalConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY
    this.tasks = new TaskStateMachine({
      database: options.database,
      repositories: options.repositories,
      outbox: this.outbox,
      clock: this.clock,
    })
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
   * existing attempt with created=false and changes nothing. Global cap,
   * per-profile cap and file-ownership exclusivity are re-checked inside the
   * same IMMEDIATE transaction (so they also hold across connections /
   * processes); a violation returns a `capacity` rejection, not an error.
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
      const violation = this.repo.listByTask(task.id).find(hasPolicyViolation)
      if (violation) throw new ForgeErrorImpl('CONFLICT', 'A prior task attempt reported a policy violation.', { taskId: task.id, attemptId: violation.id })
      const maxAttempts = effectiveMaxAttempts(task, input.assignment)
      if (input.attempt > maxAttempts) {
        throw new ForgeErrorImpl('CONFLICT', 'Task has exhausted its attempts.', { taskId: task.id, maxAttempts })
      }

      const rejection = this.checkCapacity(task, workflow.projectId, input.assignment)
      if (rejection) return { attempt: null, created: false, rejection }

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
          // Covers claim + provisioning; reset to a fresh budget once running.
          deadlineAt: at + input.assignment.budgets.timeoutMs,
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

  private checkCapacity(task: Task, projectId: string, assignment: ActiveAssignment): CapacityRejection | null {
    const occupancy = loadOccupancy(this.options.repositories, projectId)
    if (occupancy.active.length >= this.globalConcurrency) {
      return { reason: 'capacity', detail: 'global_cap', message: `global concurrency ${this.globalConcurrency} reached` }
    }
    const sameProfile = occupancy.active.filter((slot) => slot.profileId === assignment.profileId).length
    if (sameProfile >= assignment.maxConcurrentInstances) {
      return { reason: 'capacity', detail: 'profile_cap', message: `profile ${assignment.profileId} at ${sameProfile}` }
    }
    const conflict = findOwnershipConflict(
      { taskId: task.id, taskType: task.taskType, fileOwnership: task.fileOwnership },
      [...occupancy.active, ...occupancy.holders]
    )
    if (conflict) {
      return {
        reason: 'capacity',
        detail: 'file_conflict',
        message: `${conflict.pattern} overlaps ${conflict.otherPattern} (${conflict.otherTaskId})`,
      }
    }
    return null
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

  /** Starts execution with a fresh deadline of budgets.timeoutMs. */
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
          task = this.tasks.transition(task.id, task.status, 'cancelled', {
            reason: reason ?? 'cancelled',
            patch: { resultSummary: null },
          }).task
        }
      } else if (task.status === 'running' || task.status === 'awaiting_approval') {
        task = this.tasks.transition(task.id, task.status, 'failed', {
          reason: `${input.state}: ${reason}`,
          patch: { failureReason: `${failureClass}: ${reason}`, resultSummary: null },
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

  /**
   * A non-retryable failure (security / profile violation, contract
   * violation, …) surfaced for `attemptId`, possibly AFTER it settled as
   * timed_out / abandoned with a retry scheduled. Fail closed:
   * - still active => settle failed with the non-retryable class;
   * - terminal => reclassify it, then stop the task: fail a newer active
   *   attempt; otherwise ready -> failed (regardless of attemptCount) or
   *   invalidate review or completion with the classified reason.
   */
  revokeRetry(attemptId: string, failureClass: DispatchFailureClass, reason: string): RevokeResult {
    if (isRetryableFailure(failureClass)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'revokeRetry requires a non-retryable failure class.', { failureClass })
    }
    return this.writeTx(() => {
      const result: RevokeResult = { settledActive: false, revokedRetry: false, failedNewerAttemptId: null }
      const attempt = this.repo.getById(attemptId)
      if (!attempt) throw new ForgeErrorImpl('NOT_FOUND', 'Dispatch attempt not found.', { attemptId })
      const safeReason = boundedReason(reason, failureClass)
      if (isActiveDispatchState(attempt.state)) {
        result.settledActive = this.settle({ attemptId, state: 'failed', failureClass, reason: safeReason }).settled
        return result
      }
      if (attempt.state === 'succeeded' || attempt.state === 'cancelled') return result
      this.repo.reclassifyTerminal(attemptId, failureClass, safeReason, this.clock.now())

      const task = this.options.repositories.tasks.getById(attempt.taskId)
      if (!task) return result
      const classified = `attempt ${attempt.attempt} reported ${failureClass}: ${safeReason}`
      // A non-retryable class reported for ANY older attempt stops the task,
      // whatever happened to later attempts in the meantime.
      const newer = this.repo.activeForTask(task.id)
      if (newer && newer.attempt > attempt.attempt) {
        this.settle({ attemptId: newer.id, state: 'failed', failureClass, reason: classified })
        result.failedNewerAttemptId = newer.id
        return result
      }
      if (task.status === 'ready') {
        // queued retry (any attemptCount: later attempts may already have failed and re-queued)
        this.tasks.transition(task.id, 'ready', 'failed', {
          reason: `retry revoked: ${failureClass}`,
          patch: { failureReason: `${failureClass}: ${classified}`, resultSummary: null },
        })
        result.revokedRetry = true
      } else if (task.status === 'completed') {
        const failureReason = boundedReason(classified, failureClass)
        this.tasks.transition(task.id, 'completed', 'failed', {
          reason: failureReason,
          patch: { failureReason, resultSummary: null },
        })
        const workflow = this.options.repositories.workflows.getById(task.workflowId)
        if (workflow && !isTerminalWorkflowStatus(workflow.status)) {
          const transition = this.options.repositories.workflows.transitionStatus(workflow.id, workflow.status, 'failed', {
            reason: failureReason,
            patch: { failureReason, completedAt: this.clock.now() },
          })
          this.outbox.defer(transition.event)
        }
      } else if (task.status === 'review') {
        // a later attempt "succeeded", but an earlier one violated policy: never accept it
        this.tasks.transition(task.id, 'review', 'failed', {
          reason: `review rejected: ${failureClass}`,
          patch: { failureReason: `${failureClass}: ${classified}`, resultSummary: null },
        })
        result.failedReview = true
      }
      return result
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

  /** Any active attempt (claimed / provisioning / running) past its deadline => timed_out. */
  expireOverdue(): SettleResult[] {
    return this.writeTx(() =>
      this.repo
        .listOverdue(this.clock.now())
        .map((attempt) =>
          this.settle({
            attemptId: attempt.id,
            state: 'timed_out',
            failureClass: 'timeout',
            reason: `attempt deadline exceeded while ${attempt.state}`,
          })
        )
    )
  }

  /** Earliest time the task may be dispatched again (backoff), or null. */
  retryNotBefore(taskId: string): number | null {
    return this.repo.latestForTask(taskId)?.retryNotBefore ?? null
  }
}
