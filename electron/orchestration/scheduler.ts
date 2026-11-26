import type { BackoffPolicy, DispatchAttempt, Task, TaskStatus, TaskType } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { findOwnershipConflict, type OwnershipClaim } from './conflict-detector'
import { DispatchLedger, effectiveMaxAttempts, type SettleResult } from './dispatch-ledger'
import {
  classifyExecutorError,
  systemClock,
  type ActiveAssignment,
  type AssignmentLookup,
  type Clock,
  type EventPublisher,
  type PlanApprovalGate,
  type TaskExecutionResult,
  type TaskExecutor,
  type WorktreeProvisioner,
} from './ports'
import { computeReadySet, DEPENDENCY_BLOCK_PREFIX } from './ready-set'
import { EventOutbox, runInTransaction, TaskStateMachine } from './task-state-machine'
import { isDispatchAllowed, WorkflowStateMachine } from './workflow-state-machine'

export const DEFAULT_GLOBAL_CONCURRENCY = 4

// ---------------------------------------------------------------------------
// Pure decision function
// ---------------------------------------------------------------------------

export interface SchedulingCandidate {
  id: string
  taskType?: TaskType
  fileOwnership: readonly string[]
  attemptCount: number
  maxAttempts: number
}

export interface ActiveSlot extends OwnershipClaim {
  profileId: string
}

export type SkipReason =
  | 'already_active'
  | 'no_assignment'
  | 'invalid_assignment'
  | 'attempts_exhausted'
  | 'backoff'
  | 'global_cap'
  | 'profile_cap'
  | 'file_conflict'

export interface SchedulingInput {
  /** Dispatch candidates in deterministic order (see computeReadySet). */
  candidates: readonly SchedulingCandidate[]
  /** Attempts currently holding a concurrency slot (all workflows). */
  active: readonly ActiveSlot[]
  /** Additional ownership holders that do not hold a slot (e.g. tasks in review). */
  ownershipHolders?: readonly OwnershipClaim[]
  getAssignment(taskId: string): ActiveAssignment | null
  globalConcurrency: number
  now: number
  retryNotBefore?(taskId: string): number | null
}

export interface DispatchDecision {
  taskId: string
  attempt: number
  assignment: ActiveAssignment
}

export interface SchedulingSkip {
  taskId: string
  reason: SkipReason
  detail?: string
}

export interface SchedulingResult {
  dispatch: DispatchDecision[]
  skipped: SchedulingSkip[]
}

function validAssignment(assignment: ActiveAssignment): boolean {
  const { maxConcurrentInstances, budgets } = assignment
  return (
    typeof assignment.assignmentId === 'string' &&
    assignment.assignmentId.length > 0 &&
    typeof assignment.profileId === 'string' &&
    assignment.profileId.length > 0 &&
    Number.isInteger(maxConcurrentInstances) &&
    maxConcurrentInstances >= 1 &&
    Number.isInteger(budgets?.timeoutMs) &&
    budgets.timeoutMs > 0 &&
    Number.isInteger(budgets.maxRetries) &&
    budgets.maxRetries >= 0
  )
}

/**
 * Pure: which ready tasks may start now. Never assigns; a task without an
 * active assignment is never dispatchable. Honours the global cap, the
 * per-profile maxConcurrentInstances, retry backoff, the attempt bound and
 * file-ownership conflicts with running/held tasks and with tasks accepted
 * earlier in the same decision.
 */
export function decideDispatch(input: SchedulingInput): SchedulingResult {
  const dispatch: DispatchDecision[] = []
  const skipped: SchedulingSkip[] = []
  const activeIds = new Set(input.active.map((slot) => slot.taskId))
  const perProfile = new Map<string, number>()
  for (const slot of input.active) perProfile.set(slot.profileId, (perProfile.get(slot.profileId) ?? 0) + 1)
  let running = input.active.length
  const held: OwnershipClaim[] = [...input.active, ...(input.ownershipHolders ?? [])]
  const cap = Math.max(0, Math.floor(input.globalConcurrency))

  for (const candidate of input.candidates) {
    if (activeIds.has(candidate.id)) {
      skipped.push({ taskId: candidate.id, reason: 'already_active' })
      continue
    }
    const assignment = input.getAssignment(candidate.id)
    if (!assignment) {
      skipped.push({ taskId: candidate.id, reason: 'no_assignment' })
      continue
    }
    if (!validAssignment(assignment)) {
      skipped.push({ taskId: candidate.id, reason: 'invalid_assignment' })
      continue
    }
    const attempt = candidate.attemptCount + 1
    const maxAttempts = effectiveMaxAttempts(candidate, assignment)
    if (attempt > maxAttempts) {
      skipped.push({ taskId: candidate.id, reason: 'attempts_exhausted', detail: `${candidate.attemptCount}/${maxAttempts}` })
      continue
    }
    const notBefore = input.retryNotBefore?.(candidate.id) ?? null
    if (notBefore !== null && notBefore > input.now) {
      skipped.push({ taskId: candidate.id, reason: 'backoff', detail: String(notBefore) })
      continue
    }
    if (running >= cap) {
      skipped.push({ taskId: candidate.id, reason: 'global_cap' })
      continue
    }
    const profileCount = perProfile.get(assignment.profileId) ?? 0
    if (profileCount >= assignment.maxConcurrentInstances) {
      skipped.push({ taskId: candidate.id, reason: 'profile_cap', detail: assignment.profileId })
      continue
    }
    const claim: OwnershipClaim = { taskId: candidate.id, taskType: candidate.taskType, fileOwnership: candidate.fileOwnership }
    const conflict = findOwnershipConflict(claim, held)
    if (conflict) {
      skipped.push({
        taskId: candidate.id,
        reason: 'file_conflict',
        detail: `${conflict.pattern} overlaps ${conflict.otherPattern} (${conflict.otherTaskId})`,
      })
      continue
    }
    dispatch.push({ taskId: candidate.id, attempt, assignment })
    running += 1
    perProfile.set(assignment.profileId, profileCount + 1)
    held.push(claim)
  }
  return { dispatch, skipped }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Task statuses that keep file ownership even without a concurrency slot. */
const OWNERSHIP_HOLDING_STATUSES: readonly TaskStatus[] = ['awaiting_approval', 'review']

export interface ExecutionSchedulerOptions {
  database: ForgeDatabase
  repositories: Repositories
  assignments: AssignmentLookup
  executor: TaskExecutor
  provisioner: WorktreeProvisioner
  approvalGate: PlanApprovalGate
  events?: EventPublisher
  clock?: Clock
  /** Lease owner identity of this process instance. */
  ownerId?: string
  globalConcurrency?: number
  leaseMs?: number
  backoff?: BackoffPolicy
  /** Re-tick automatically after attempts settle / backoff expires (default true). */
  autoTick?: boolean
  /** Called with non-fatal background errors (release failures, tick errors). */
  onError?: (error: unknown, context: string) => void
}

export interface TickResult {
  dispatched: DispatchAttempt[]
  skipped: SchedulingSkip[]
  promoted: string[]
  blocked: string[]
}

type AbortCause = 'cancel' | 'timeout' | 'lease' | 'shutdown'

interface InFlight {
  attemptId: string
  workflowId: string
  taskId: string
  controller: AbortController
  cause: AbortCause | null
  promise: Promise<void>
}

const EMPTY_TICK: TickResult = { dispatched: [], skipped: [], promoted: [], blocked: [] }

/**
 * Thin service around decideDispatch. Drives claim -> provision -> execute ->
 * settle for each dispatched attempt. It never assigns tasks and never runs
 * anything unless the workflow was explicitly started (status executing).
 */
export class ExecutionScheduler {
  readonly outbox: EventOutbox
  readonly ledger: DispatchLedger
  readonly tasks: TaskStateMachine
  readonly workflows: WorkflowStateMachine
  readonly ownerId: string
  private readonly clock: Clock
  private readonly globalConcurrency: number
  private readonly autoTick: boolean
  private readonly inFlight = new Map<string, InFlight>()
  private readonly wakeups = new Map<string, ReturnType<typeof setTimeout>>()
  private monitor: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(private readonly options: ExecutionSchedulerOptions) {
    this.clock = options.clock ?? systemClock
    this.outbox = new EventOutbox(options.events)
    this.ownerId = options.ownerId ?? `scheduler:${globalThis.crypto.randomUUID()}`
    this.globalConcurrency = options.globalConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY
    this.autoTick = options.autoTick ?? true
    this.ledger = new DispatchLedger({
      database: options.database,
      repositories: options.repositories,
      outbox: this.outbox,
      clock: this.clock,
      leaseMs: options.leaseMs,
      backoff: options.backoff,
    })
    this.tasks = this.ledger.tasks
    this.workflows = new WorkflowStateMachine({
      database: options.database,
      repositories: options.repositories,
      approvalGate: options.approvalGate,
      outbox: this.outbox,
      clock: this.clock,
    })
  }

  private tx<T>(fn: () => T): T {
    return runInTransaction(this.options.database, this.outbox, fn)
  }

  private reportError(error: unknown, context: string): void {
    try {
      this.options.onError?.(error, context)
    } catch {
      // never let diagnostics break the control plane
    }
  }

  get inFlightCount(): number {
    return this.inFlight.size
  }

  /** Explicit start (requires approved plan via PlanApprovalGate), then one tick. */
  async startExecution(workflowId: string, actor = 'user'): Promise<TickResult> {
    this.workflows.startExecution(workflowId, actor)
    return this.tick(workflowId)
  }

  /** Applies dependency bookkeeping and dispatches what the policy allows. */
  async tick(workflowId: string): Promise<TickResult> {
    if (this.stopped) return EMPTY_TICK
    const workflow = this.options.repositories.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
    if (!['executing', 'blocked', 'paused'].includes(workflow.status)) return EMPTY_TICK

    const { promoted, blocked } = this.applyReadySet(workflowId)
    this.workflows.recompute(workflowId)
    const current = this.options.repositories.workflows.getById(workflowId)!
    if (!isDispatchAllowed(current)) return { ...EMPTY_TICK, promoted, blocked }

    const tasks = this.options.repositories.tasks.listByWorkflow(workflowId)
    const candidates = computeReadySet(tasks).ready
    const { active, holders } = this.snapshotOccupancy(current.projectId)
    const now = this.clock.now()
    const decision = decideDispatch({
      candidates,
      active,
      ownershipHolders: holders,
      getAssignment: (taskId) => this.options.assignments.getActiveAssignment(taskId),
      globalConcurrency: this.globalConcurrency,
      now,
      retryNotBefore: (taskId) => this.ledger.retryNotBefore(taskId),
    })

    const dispatched: DispatchAttempt[] = []
    const skipped = [...decision.skipped]
    for (const choice of decision.dispatch) {
      try {
        const claim = this.ledger.claim({
          taskId: choice.taskId,
          attempt: choice.attempt,
          assignment: choice.assignment,
          leaseOwner: this.ownerId,
        })
        if (!claim.created) continue
        dispatched.push(claim.attempt)
        const task = this.options.repositories.tasks.getById(choice.taskId)!
        this.launch(claim.attempt, task, choice.assignment)
      } catch (error) {
        if (error instanceof ForgeErrorImpl && error.code === 'CONFLICT') continue
        throw error
      }
    }

    const backoffs = skipped.filter((skip) => skip.reason === 'backoff').map((skip) => Number(skip.detail))
    if (backoffs.length > 0) this.scheduleWakeup(workflowId, Math.min(...backoffs) - now)
    return { dispatched, skipped, promoted, blocked }
  }

  private applyReadySet(workflowId: string): { promoted: string[]; blocked: string[] } {
    return this.tx(() => {
      const tasks = this.options.repositories.tasks.listByWorkflow(workflowId)
      const result = computeReadySet(tasks)
      const promoted: string[] = []
      const blocked: string[] = []
      for (const entry of result.promote) {
        try {
          this.tasks.transition(entry.taskId, entry.from, 'ready', {
            reason: 'dependencies completed',
            patch: { failureReason: null },
          })
          promoted.push(entry.taskId)
        } catch (error) {
          if (!(error instanceof ForgeErrorImpl && error.code === 'CONFLICT')) throw error
        }
      }
      for (const entry of result.block) {
        try {
          this.tasks.transition(entry.taskId, entry.from, 'blocked', {
            reason: entry.reason,
            patch: { failureReason: entry.reason.startsWith(DEPENDENCY_BLOCK_PREFIX) ? entry.reason : `${DEPENDENCY_BLOCK_PREFIX}${entry.reason}` },
          })
          blocked.push(entry.taskId)
        } catch (error) {
          if (!(error instanceof ForgeErrorImpl && error.code === 'CONFLICT')) throw error
        }
      }
      return { promoted, blocked }
    })
  }

  /** Active slots (global) and ownership holders (same project). */
  private snapshotOccupancy(projectId: string): { active: ActiveSlot[]; holders: OwnershipClaim[] } {
    const projectOf = new Map<string, string | null>()
    const sameProject = (workflowId: string): boolean => {
      if (!projectOf.has(workflowId)) {
        projectOf.set(workflowId, this.options.repositories.workflows.getById(workflowId)?.projectId ?? null)
      }
      return projectOf.get(workflowId) === projectId
    }
    const active: ActiveSlot[] = []
    for (const attempt of this.options.repositories.dispatch.listActive()) {
      const task = this.options.repositories.tasks.getById(attempt.taskId)
      // Ownership only conflicts within the same project; other projects still count toward caps.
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
    for (const workflow of this.options.repositories.workflows.listByProject(projectId)) {
      for (const task of this.options.repositories.tasks.listByWorkflow(workflow.id)) {
        if (activeIds.has(task.id) || !OWNERSHIP_HOLDING_STATUSES.includes(task.status)) continue
        holders.push({ taskId: task.id, taskType: task.taskType, fileOwnership: task.fileOwnership })
      }
    }
    return { active, holders }
  }

  private scheduleWakeup(workflowId: string, delayMs: number): void {
    if (!this.autoTick || this.stopped || this.wakeups.has(workflowId)) return
    const timer = setTimeout(() => {
      this.wakeups.delete(workflowId)
      void this.tick(workflowId).catch((error) => this.reportError(error, 'wakeup-tick'))
    }, Math.max(1, delayMs))
    timer.unref?.()
    this.wakeups.set(workflowId, timer)
  }

  private launch(attempt: DispatchAttempt, task: Task, assignment: ActiveAssignment): void {
    const entry: InFlight = {
      attemptId: attempt.id,
      workflowId: attempt.workflowId,
      taskId: attempt.taskId,
      controller: new AbortController(),
      cause: null,
      promise: Promise.resolve(),
    }
    this.inFlight.set(attempt.id, entry)
    entry.promise = this.runAttempt(entry, task, assignment).finally(() => {
      this.inFlight.delete(attempt.id)
      try {
        this.workflows.recompute(attempt.workflowId)
      } catch (error) {
        this.reportError(error, 'recompute')
      }
      if (this.autoTick && !this.stopped) {
        void this.tick(attempt.workflowId).catch((error) => this.reportError(error, 'post-settle-tick'))
      }
    })
  }

  private abort(entry: InFlight, cause: AbortCause): void {
    if (entry.cause === null) entry.cause = cause
    entry.controller.abort(new Error(`attempt aborted: ${cause}`))
  }

  private async runAttempt(entry: InFlight, task: Task, assignment: ActiveAssignment): Promise<void> {
    const { controller } = entry
    const heartbeatEvery = Math.max(10, Math.floor(this.ledger.leaseMs / 3))
    const heartbeat = setInterval(() => {
      try {
        if (!this.ledger.heartbeat(entry.attemptId, this.ownerId)) this.abort(entry, 'lease')
      } catch (error) {
        this.reportError(error, 'heartbeat')
      }
    }, heartbeatEvery)
    heartbeat.unref?.()
    let timeout: ReturnType<typeof setTimeout> | null = null
    let worktreeId: string | null = null

    try {
      if (!this.ledger.markProvisioning(entry.attemptId)) return
      let provisioned: { worktreeId: string; path: string }
      try {
        provisioned = await this.options.provisioner.provision(task.workflowId, task.id, task.taskType)
      } catch (error) {
        this.ledger.settle({
          attemptId: entry.attemptId,
          state: 'failed',
          failureClass: 'provisioning_failed',
          reason: error instanceof Error ? error.message : String(error),
        })
        return
      }
      worktreeId = provisioned.worktreeId
      if (controller.signal.aborted || !this.ledger.recordWorktree(entry.attemptId, provisioned.worktreeId, provisioned.path)) return
      if (!this.ledger.markRunning(entry.attemptId, 'provisioning')) return

      timeout = setTimeout(() => this.abort(entry, 'timeout'), assignment.budgets.timeoutMs)
      timeout.unref?.()

      const aborted = new Promise<'aborted'>((resolve) => {
        if (controller.signal.aborted) resolve('aborted')
        else controller.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
      })
      let outcome: TaskExecutionResult | 'aborted'
      try {
        outcome = await Promise.race([
          this.options.executor.start({
            taskId: task.id,
            attemptId: entry.attemptId,
            assignment,
            worktreePath: provisioned.path,
            signal: controller.signal,
          }),
          aborted,
        ])
      } catch (error) {
        if (entry.cause !== null) outcome = 'aborted'
        else {
          const classified = classifyExecutorError(error)
          this.ledger.settle({
            attemptId: entry.attemptId,
            state: 'failed',
            failureClass: classified.failureClass,
            reason: classified.reason,
          })
          return
        }
      }

      if (outcome === 'aborted' || entry.cause !== null) {
        if (entry.cause === 'timeout') {
          this.ledger.settle({
            attemptId: entry.attemptId,
            state: 'timed_out',
            failureClass: 'timeout',
            reason: `attempt exceeded ${assignment.budgets.timeoutMs}ms`,
          })
        } else if (entry.cause === 'cancel') {
          this.ledger.settle({ attemptId: entry.attemptId, state: 'cancelled', failureClass: 'cancelled', reason: 'cancelled' })
        }
        // 'lease': another actor already marked the attempt abandoned.
        // 'shutdown': left active on purpose; startup recovery marks it abandoned.
        return
      }
      if (outcome.outcome === 'succeeded') {
        this.ledger.settle({ attemptId: entry.attemptId, state: 'succeeded', summary: outcome.summary })
      } else {
        this.ledger.settle({
          attemptId: entry.attemptId,
          state: 'failed',
          failureClass: outcome.failureClass ?? 'execution_failed',
          reason: outcome.summary,
        })
      }
    } catch (error) {
      this.reportError(error, 'run-attempt')
    } finally {
      clearInterval(heartbeat)
      if (timeout) clearTimeout(timeout)
      const final = this.options.repositories.dispatch.getById(entry.attemptId)
      if (worktreeId && final && (final.state === 'failed' || final.state === 'cancelled' || final.state === 'timed_out')) {
        // Successful (review) and abandoned (inspection) worktrees are kept;
        // failed ones get a NON-forced cleanup, which refuses to drop changes.
        await this.options.provisioner.release(worktreeId).catch((error) => this.reportError(error, 'release-worktree'))
      }
    }
  }

  /** Cancels a workflow: no new dispatch; active attempts cancelled and aborted. */
  cancelWorkflow(workflowId: string, reason: string, actor = 'user'): SettleResult[] {
    const results = this.tx(() => {
      this.workflows.cancel(workflowId, reason, actor)
      const settled: SettleResult[] = []
      for (const task of this.options.repositories.tasks.listByWorkflow(workflowId)) {
        settled.push(...this.ledger.cancelActiveForTask(task.id, reason))
        const fresh = this.options.repositories.tasks.getById(task.id)!
        if (!['completed', 'cancelled', 'failed'].includes(fresh.status)) {
          this.tasks.transition(fresh.id, fresh.status, 'cancelled', { reason, actor })
        }
      }
      return settled
    })
    for (const entry of this.inFlight.values()) {
      if (entry.workflowId === workflowId) this.abort(entry, 'cancel')
    }
    const timer = this.wakeups.get(workflowId)
    if (timer) clearTimeout(timer)
    this.wakeups.delete(workflowId)
    return results
  }

  /** Cancels one task (never retried); dependents are blocked on the next tick. */
  async cancelTask(taskId: string, reason: string, actor = 'user'): Promise<TickResult> {
    const task = this.tasks.get(taskId)
    this.tx(() => {
      this.ledger.cancelActiveForTask(taskId, reason)
      const fresh = this.tasks.get(taskId)
      if (!['completed', 'cancelled', 'failed'].includes(fresh.status)) {
        this.tasks.transition(taskId, fresh.status, 'cancelled', { reason, actor })
      }
    })
    for (const entry of this.inFlight.values()) {
      if (entry.taskId === taskId) this.abort(entry, 'cancel')
    }
    return this.tick(task.workflowId)
  }

  /** No new dispatch while paused; running attempts may finish. */
  pauseWorkflow(workflowId: string, reason: string, actor = 'user'): void {
    this.workflows.pause(workflowId, reason, actor)
  }

  async resumeWorkflow(workflowId: string, actor = 'user'): Promise<TickResult> {
    this.workflows.resume(workflowId, actor)
    return this.tick(workflowId)
  }

  /**
   * Stuck detection: expired leases -> abandoned, overdue running attempts ->
   * timed_out (each retry-eligible or failed per policy). Local in-flight
   * executions for those attempts are aborted.
   */
  detectStuck(): SettleResult[] {
    const results = [...this.ledger.expireLeases(), ...this.ledger.expireOverdue()].filter((result) => result.settled)
    const workflows = new Set<string>()
    for (const result of results) {
      workflows.add(result.attempt.workflowId)
      const entry = this.inFlight.get(result.attempt.id)
      if (entry) this.abort(entry, result.attempt.state === 'timed_out' ? 'timeout' : 'lease')
    }
    for (const workflowId of workflows) {
      try {
        this.workflows.recompute(workflowId)
      } catch (error) {
        this.reportError(error, 'recompute')
      }
    }
    return results
  }

  startMonitor(intervalMs = 5_000): void {
    if (this.monitor) return
    this.monitor = setInterval(() => {
      try {
        this.detectStuck()
      } catch (error) {
        this.reportError(error, 'monitor')
      }
    }, intervalMs)
    this.monitor.unref?.()
  }

  /** Resolves once no attempt launched by this instance is in flight. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()].map((entry) => entry.promise))
    }
  }

  /**
   * Stops timers and aborts local executions WITHOUT settling them: their
   * attempts stay active in the ledger and startup recovery marks them
   * abandoned (retry-eligible), so an app shutdown never cancels tasks.
   */
  async shutdown(): Promise<void> {
    this.stopped = true
    if (this.monitor) clearInterval(this.monitor)
    this.monitor = null
    for (const timer of this.wakeups.values()) clearTimeout(timer)
    this.wakeups.clear()
    for (const entry of this.inFlight.values()) this.abort(entry, 'shutdown')
    await this.whenIdle()
  }
}
