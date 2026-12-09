import type { ForgeEvent, Task, TaskStatus } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories, TaskTransitionOptions, TaskTransitionResult } from '../persistence/repositories'
import { systemClock, type Clock, type EventPublisher } from './ports'

/**
 * Collects audit events written inside a transaction and publishes them to
 * in-process listeners only after the outermost transaction committed
 * (invariant: persisted before observable). On rollback, discard().
 */
export class EventOutbox {
  private pending: ForgeEvent[] = []

  constructor(private readonly publisher?: EventPublisher) {}

  defer(event: ForgeEvent): void {
    this.pending.push(event)
  }

  flush(): void {
    const events = this.pending
    this.pending = []
    if (!this.publisher) return
    for (const event of events) {
      try {
        this.publisher.dispatch(event)
      } catch {
        // A consumer failure must not affect the state machine.
      }
    }
  }

  discard(): void {
    this.pending = []
  }
}

/** Runs `fn` in a transaction; flushes the outbox on commit, discards it on rollback. */
export function runInTransaction<T>(database: ForgeDatabase, outbox: EventOutbox, fn: () => T): T {
  if (database.db.inTransaction) return fn()
  try {
    const result = database.transaction(fn)
    outbox.flush()
    return result
  } catch (error) {
    outbox.discard()
    throw error
  }
}

export interface TaskStateMachineOptions {
  database: ForgeDatabase
  repositories: Pick<Repositories, 'tasks'>
  outbox?: EventOutbox
  clock?: Clock
}

/** Validated, compare-and-set task transitions with an audit trail. */
export class TaskStateMachine {
  readonly outbox: EventOutbox
  private readonly clock: Clock

  constructor(private readonly options: TaskStateMachineOptions) {
    this.outbox = options.outbox ?? new EventOutbox()
    this.clock = options.clock ?? systemClock
  }

  get(taskId: string): Task {
    const task = this.options.repositories.tasks.getById(taskId)
    if (!task) throw new ForgeErrorImpl('NOT_FOUND', 'Task not found.', { taskId })
    return task
  }

  /** Guarded CAS transition; throws CONFLICT on illegal edge or lost race. */
  transition(taskId: string, from: TaskStatus, to: TaskStatus, options: TaskTransitionOptions = {}): TaskTransitionResult {
    return runInTransaction(this.options.database, this.outbox, () => {
      const result = this.options.repositories.tasks.transitionStatus(taskId, from, to, options)
      this.outbox.defer(result.event)
      return result
    })
  }

  /** Reads the current status and transitions from it (still compare-and-set). */
  transitionFromCurrent(taskId: string, to: TaskStatus, options: TaskTransitionOptions = {}): TaskTransitionResult {
    return this.transition(taskId, this.get(taskId).status, to, options)
  }

  /**
   * Verification passed: review -> completed. Only an explicit verification
   * step may call this; an executor's success alone never completes a task.
   */
  completeReview(taskId: string, options: { reason?: string; actor?: string; at?: number } = {}): TaskTransitionResult {
    return this.transition(taskId, 'review', 'completed', {
      reason: options.reason ?? 'verification passed',
      actor: options.actor,
      patch: { completedAt: options.at ?? this.clock.now() },
    })
  }

  /** Verification failed: review -> failed (final unless explicitly retried). */
  rejectReview(taskId: string, reason: string, actor?: string): TaskTransitionResult {
    return this.transition(taskId, 'review', 'failed', { reason, actor, patch: { failureReason: reason, resultSummary: null } })
  }
}
