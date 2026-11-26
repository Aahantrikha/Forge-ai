import type { BackoffPolicy } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { liveSchedulerOwners } from './scheduler'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { DispatchLedger } from './dispatch-ledger'
import { systemClock, type Clock, type EventPublisher } from './ports'
import { EventOutbox, runInTransaction } from './task-state-machine'
import { WorkflowStateMachine } from './workflow-state-machine'

export interface RecoveryManagerOptions {
  database: ForgeDatabase
  repositories: Repositories
  events?: EventPublisher
  clock?: Clock
  backoff?: BackoffPolicy
  /**
   * Liveness of a lease owner. At boot no owner from a previous process is
   * alive, so the default treats every owner as dead.
   */
  isOwnerAlive?: (leaseOwner: string) => boolean
}

export interface RecoveryReport {
  abandonedAttempts: string[]
  retriedTasks: string[]
  failedTasks: string[]
  workflowsRecomputed: string[]
}

/** Recompute never needs plan approval; this gate refuses any start attempt. */
const DENY_START = { isApproved: () => false }

/**
 * Startup recovery. Marks every active attempt without a live owner as
 * `abandoned`; its task returns to `ready` (if retries remain and the
 * workflow is not cancelled) or stays `failed`; affected workflows are
 * recomputed. Nothing is executed here: re-execution only ever happens
 * through the scheduler. Running it twice is a no-op the second time.
 */
export class RecoveryManager {
  private readonly outbox: EventOutbox
  private readonly ledger: DispatchLedger
  private readonly workflows: WorkflowStateMachine
  private readonly clock: Clock

  constructor(private readonly options: RecoveryManagerOptions) {
    this.outbox = new EventOutbox(options.events)
    const clock = options.clock ?? systemClock
    this.clock = clock
    this.ledger = new DispatchLedger({
      database: options.database,
      repositories: options.repositories,
      outbox: this.outbox,
      clock,
      backoff: options.backoff,
    })
    this.workflows = new WorkflowStateMachine({
      database: options.database,
      repositories: options.repositories,
      approvalGate: DENY_START,
      outbox: this.outbox,
      clock,
    })
  }

  /**
   * Throws CONFLICT if an ExecutionScheduler registered in this process for
   * the same database file still holds an attempt with an UNEXPIRED lease:
   * recovery is boot-time only and would otherwise abandon live work (double
   * execution). A registered scheduler that holds no live lease (idle, or
   * dropped without shutdown and no longer heart-beating) does not block.
   */
  recover(): RecoveryReport {
    const live = new Set(liveSchedulerOwners(this.options.database))
    const now = this.clock.now()
    const liveWork = this.options.repositories.dispatch
      .listActive()
      .filter((attempt) => attempt.leaseOwner !== null && live.has(attempt.leaseOwner) && (attempt.leaseExpiresAt ?? 0) > now)
    if (liveWork.length > 0) {
      throw new ForgeErrorImpl('CONFLICT', 'Startup recovery refused: a scheduler in this process holds live leases.', {
        owners: [...new Set(liveWork.map((attempt) => attempt.leaseOwner))],
        attempts: liveWork.map((attempt) => attempt.id),
      })
    }
    const isAlive = this.options.isOwnerAlive ?? (() => false)
    return runInTransaction(this.options.database, this.outbox, () => {
      const report: RecoveryReport = { abandonedAttempts: [], retriedTasks: [], failedTasks: [], workflowsRecomputed: [] }
      const workflows = new Set<string>()
      for (const attempt of this.options.repositories.dispatch.listActive()) {
        if (attempt.leaseOwner && isAlive(attempt.leaseOwner)) continue
        const result = this.ledger.settle({
          attemptId: attempt.id,
          state: 'abandoned',
          failureClass: 'abandoned',
          reason: 'owner not alive at startup recovery',
        })
        if (!result.settled) continue
        report.abandonedAttempts.push(attempt.id)
        workflows.add(attempt.workflowId)
        if (result.retryScheduled) report.retriedTasks.push(attempt.taskId)
        else if (result.task?.status === 'failed') report.failedTasks.push(attempt.taskId)
      }
      for (const workflowId of [...workflows].sort()) {
        this.workflows.recompute(workflowId)
        report.workflowsRecomputed.push(workflowId)
      }
      return report
    })
  }
}
