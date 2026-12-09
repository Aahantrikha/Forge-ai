import path from 'node:path'
import {
  hasPolicyViolation,
  isRetryableFailure,
  isTerminalWorkflowStatus,
  type BackoffPolicy,
  type DispatchAttempt,
  type DispatchFailureClass,
  type WorktreeDisposition,
  type Task,
  type TaskType,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { findOwnershipConflict, type OwnershipClaim } from './conflict-detector'
import {
  DEFAULT_GLOBAL_CONCURRENCY,
  DispatchLedger,
  effectiveMaxAttempts,
  loadOccupancy,
  type ActiveSlot,
  type SettleResult,
} from './dispatch-ledger'
import {
  boundedReason,
  classifyExecutorError,
  nonRetryableFromTeardown,
  systemClock,
  TaskExecutionResultSchema,
  type ActiveAssignment,
  type AssignmentLookup,
  type Clock,
  type EventPublisher,
  type PlanApprovalGate,
  type TaskExecutor,
  type WorktreeProvisioner,
} from './ports'
import { computeReadySet, DEPENDENCY_BLOCK_PREFIX } from './ready-set'
import { EventOutbox, runInTransaction, TaskStateMachine } from './task-state-machine'
import { isDispatchAllowed, WorkflowStateMachine } from './workflow-state-machine'

export { DEFAULT_GLOBAL_CONCURRENCY }
export type { ActiveSlot }

export const DEFAULT_ABORT_GRACE_MS = 5_000
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000

// ---------------------------------------------------------------------------
// In-process registry of live schedulers (guards RecoveryManager)
// ---------------------------------------------------------------------------

/**
 * Entries are removed by shutdown(). A scheduler dropped without shutdown()
 * stays listed, but RecoveryManager only refuses when a listed owner still
 * holds an attempt with an UNEXPIRED lease (lease liveness), so an idle or
 * abandoned registration never blocks recovery for long.
 */
const liveSchedulers = new Map<string, Set<string>>()

function databaseKey(database: ForgeDatabase): string {
  const resolved = path.resolve(database.filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function unregisterScheduler(key: string, ownerId: string): void {
  const owners = liveSchedulers.get(key)
  owners?.delete(ownerId)
  if (owners && owners.size === 0) liveSchedulers.delete(key)
}

/** Owner ids of schedulers in this process that have not been shut down for this database file. */
export function liveSchedulerOwners(database: ForgeDatabase): string[] {
  return [...(liveSchedulers.get(databaseKey(database)) ?? [])]
}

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

export type SkipReason =
  | 'already_active'
  | 'no_assignment'
  | 'invalid_assignment'
  | 'attempts_exhausted'
  | 'backoff'
  | 'global_cap'
  | 'profile_cap'
  | 'file_conflict'
  /** Task W: the pre-claim gate (ExecutionStartGate) refused new claims for this workflow. */
  | 'start_gate'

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
 * earlier in the same decision. (The claim transaction re-checks the caps
 * and ownership against the database, so the snapshot is not the guarantee.)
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
  /**
   * After a timeout / lost-lease abort, how long the executor may take to
   * settle so a late non-retryable failure (e.g. PERMISSION_DENIED during
   * teardown) can still be observed (default 5s).
   */
  abortGraceMs?: number
  /** Upper bound for shutdown(); remaining attempts are left for recovery (default 10s). */
  shutdownTimeoutMs?: number
  /** Called with non-fatal background errors (release failures, tick errors). */
  onError?: (error: unknown, context: string) => void
  /**
   * Task W: pre-claim gate, consulted immediately before EVERY claim (bound to
   * B+C's ExecutionStartGate). Fails closed: false or a throw => no new claim
   * for that workflow; attempts already running are not affected.
   */
  claimGate?: { isApproved(workflowId: string): boolean }
  /** Task W: attempt lifecycle hook (claimed / settled). Observability only; never throws into the core. */
  onAttempt?: (phase: 'started' | 'finished', attempt: DispatchAttempt) => void
}

export interface TickResult {
  dispatched: DispatchAttempt[]
  skipped: SchedulingSkip[]
  promoted: string[]
  blocked: string[]
}

type AbortCause = 'cancel' | 'timeout' | 'lease' | 'shutdown'

type Settled<T> = { kind: 'result'; value: T } | { kind: 'error'; error: unknown }

interface InFlight {
  attemptNumber: number
  attemptId: string
  workflowId: string
  taskId: string
  controller: AbortController
  cause: AbortCause | null
  aborted: Promise<'aborted'>
  promise: Promise<void>
}

const EMPTY_TICK: TickResult = { dispatched: [], skipped: [], promoted: [], blocked: [] }

const RELEASABLE_STATES = new Set<DispatchAttempt['state']>(['failed', 'cancelled', 'timed_out', 'abandoned'])

/**
 * Maps a release failure to a disposition. Only a refusal because the
 * worktree has uncommitted changes (or needs force approval) is
 * retained_dirty; "already removed" means the worktree is gone (released);
 * anything else is release_failed (eligible to retry).
 */
export function classifyReleaseError(error: unknown): WorktreeDisposition {
  if (!(error instanceof ForgeErrorImpl)) return 'release_failed'
  const message = error.message.toLowerCase()
  if (error.code === 'CONFLICT' && message.includes('already been removed')) return 'released'
  if (error.code === 'APPROVAL_REQUIRED') return 'retained_dirty'
  if (error.code === 'CONFLICT') {
    const details = error.details ?? {}
    const gitState = typeof details.gitState === 'string' ? details.gitState : null
    if (message.includes('uncommitted') || (gitState !== null && gitState !== 'clean')) return 'retained_dirty'
  }
  return 'release_failed'
}

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ kind: 'result', value }) as const,
    (error: unknown) => ({ kind: 'error', error }) as const
  )
}

function delay(ms: number): Promise<null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    timer.unref?.()
  })
}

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
  private readonly abortGraceMs: number
  private readonly shutdownTimeoutMs: number
  private readonly inFlight = new Map<string, InFlight>()
  private readonly background = new Set<Promise<unknown>>()
  private readonly releasing = new Set<string>()
  private readonly wakeups = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly registryKey: string
  private monitor: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(private readonly options: ExecutionSchedulerOptions) {
    this.clock = options.clock ?? systemClock
    this.outbox = new EventOutbox(options.events)
    this.ownerId = options.ownerId ?? `scheduler:${globalThis.crypto.randomUUID()}`
    this.globalConcurrency = options.globalConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY
    this.autoTick = options.autoTick ?? true
    this.abortGraceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.ledger = new DispatchLedger({
      database: options.database,
      repositories: options.repositories,
      outbox: this.outbox,
      clock: this.clock,
      leaseMs: options.leaseMs,
      backoff: options.backoff,
      globalConcurrency: this.globalConcurrency,
    })
    this.tasks = this.ledger.tasks
    this.workflows = new WorkflowStateMachine({
      database: options.database,
      repositories: options.repositories,
      approvalGate: options.approvalGate,
      outbox: this.outbox,
      clock: this.clock,
    })
    this.registryKey = databaseKey(options.database)
    const owners = liveSchedulers.get(this.registryKey) ?? new Set<string>()
    owners.add(this.ownerId)
    liveSchedulers.set(this.registryKey, owners)
  }

  /** False once shutdown() was called. */
  get isLive(): boolean {
    return !this.stopped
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

  private track(promise: Promise<unknown>): void {
    const tracked = promise.catch((error) => this.reportError(error, 'background')).finally(() => this.background.delete(tracked))
    this.background.add(tracked)
  }

  /** Verification of the latest attempt must observe any earlier teardown outcome. */
  async waitForEarlierAttempts(taskId: string, attemptNumber: number): Promise<void> {
    const earlier = [...this.inFlight.values()].filter((entry) => entry.taskId === taskId && entry.attemptNumber < attemptNumber)
    await Promise.all(earlier.map((entry) => entry.promise))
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
    const { active, holders } = loadOccupancy(this.options.repositories, current.projectId)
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
      // Pre-claim gate, re-read synchronously right before each claim (no await in between).
      if (!this.claimAllowed(workflowId)) {
        skipped.push({ taskId: choice.taskId, reason: 'start_gate', detail: 'execution start approval does not match the current plan + assignments' })
        continue
      }
      try {
        const claim = this.ledger.claim({
          taskId: choice.taskId,
          attempt: choice.attempt,
          assignment: choice.assignment,
          leaseOwner: this.ownerId,
        })
        if (claim.rejection) {
          skipped.push({ taskId: choice.taskId, reason: claim.rejection.detail, detail: `capacity: ${claim.rejection.message}` })
          continue
        }
        if (!claim.created || !claim.attempt) continue
        dispatched.push(claim.attempt)
        this.notifyAttempt('started', claim.attempt.id)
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

  /** Fail closed: no gate configured => allowed (E1 default); a throwing gate => refused. */
  private claimAllowed(workflowId: string): boolean {
    const gate = this.options.claimGate
    if (!gate) return true
    try {
      return gate.isApproved(workflowId) === true
    } catch (error) {
      this.reportError(error, 'claim-gate')
      return false
    }
  }

  private notifyAttempt(phase: 'started' | 'finished', attemptId: string): void {
    if (!this.options.onAttempt) return
    try {
      const attempt = this.options.repositories.dispatch.getById(attemptId)
      if (attempt) this.options.onAttempt(phase, attempt)
    } catch (error) {
      this.reportError(error, 'attempt-hook')
    }
  }

  private applyReadySet(workflowId: string): { promoted: string[]; blocked: string[] } {
    return this.tx(() => {
      const tasks = this.options.repositories.tasks.listByWorkflow(workflowId)
      // Older versions could persist a queued retry or pending review after a policy failure.
      // Reconcile it before computing dependency state and assigning concurrency slots.
      const violations = new Map(
        this.options.repositories.dispatch.listByWorkflow(workflowId)
          .filter(hasPolicyViolation)
          .map((attempt) => [attempt.taskId, attempt])
      )
      const reconciled = tasks.map((task) => {
        if (task.status !== 'ready' && task.status !== 'review') return task
        const violation = violations.get(task.id)
        if (!violation) return task
        const reason = `Attempt ${violation.attempt} recorded ${violation.failureClass}.`
        return this.tasks.transition(task.id, task.status, 'failed', {
          reason, patch: { failureReason: reason, resultSummary: null },
        }).task
      })
      const result = computeReadySet(reconciled)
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
    const controller = new AbortController()
    const entry: InFlight = {
      attemptNumber: attempt.attempt,
      attemptId: attempt.id,
      workflowId: attempt.workflowId,
      taskId: attempt.taskId,
      controller,
      cause: null,
      aborted: new Promise<'aborted'>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
      ),
      promise: Promise.resolve(),
    }
    this.inFlight.set(attempt.id, entry)
    entry.promise = this.runAttempt(entry, task, assignment).finally(() => {
      this.inFlight.delete(attempt.id)
      // Only a settled attempt is reported; one left active by shutdown is recovered at the next start.
      const settled = this.options.repositories.dispatch.getById(attempt.id)
      if (settled && !['claimed', 'provisioning', 'running'].includes(settled.state)) this.notifyAttempt('finished', attempt.id)
      try {
        this.workflows.recompute(attempt.workflowId)
      } catch (error) {
        this.reportError(error, 'recompute')
      }
      if (this.stopped) return
      this.track(this.releaseEligibleWorktrees(attempt.workflowId))
      if (this.autoTick) {
        void this.tick(attempt.workflowId).catch((error) => this.reportError(error, 'post-settle-tick'))
      }
    })
  }

  private abort(entry: InFlight, cause: AbortCause): void {
    if (entry.cause === null) entry.cause = cause
    entry.controller.abort(new Error(`attempt aborted: ${cause}`))
  }

  private async runAttempt(entry: InFlight, task: Task, assignment: ActiveAssignment): Promise<void> {
    const heartbeatEvery = Math.max(10, Math.floor(this.ledger.leaseMs / 3))
    const heartbeat = setInterval(() => {
      try {
        if (!this.ledger.heartbeat(entry.attemptId, this.ownerId)) this.abort(entry, 'lease')
      } catch (error) {
        this.reportError(error, 'heartbeat')
      }
    }, heartbeatEvery)
    heartbeat.unref?.()
    // Provisioning gets its own budget of budgets.timeoutMs (mirrors deadline_at set at claim).
    let timeout = setTimeout(() => this.abort(entry, 'timeout'), assignment.budgets.timeoutMs)
    timeout.unref?.()

    try {
      if (!this.ledger.markProvisioning(entry.attemptId)) return

      const provisioning = settle(Promise.resolve().then(() => this.options.provisioner.provision(task.workflowId, task.id, task.taskType)))
      const provisioned = await Promise.race([provisioning, entry.aborted])
      if (provisioned === 'aborted') {
        // A worktree that arrives after the abort is never used: release it.
        void provisioning.then((late) => {
          if (late.kind === 'result') this.track(this.options.provisioner.release(late.value.worktreeId))
        })
        if (entry.cause === 'timeout') {
          this.ledger.settle({
            attemptId: entry.attemptId,
            state: 'timed_out',
            failureClass: 'timeout',
            reason: `provisioning exceeded ${assignment.budgets.timeoutMs}ms`,
          })
        } else if (entry.cause === 'cancel') {
          this.ledger.settle({ attemptId: entry.attemptId, state: 'cancelled', failureClass: 'cancelled', reason: 'cancelled' })
        }
        return
      }
      if (provisioned.kind === 'error') {
        this.ledger.settle({
          attemptId: entry.attemptId,
          state: 'failed',
          failureClass: 'provisioning_failed',
          reason: boundedReason(provisioned.error, 'provisioning failed'),
        })
        return
      }
      const worktree = provisioned.value
      if (!this.ledger.recordWorktree(entry.attemptId, worktree.worktreeId, worktree.path)) {
        // Attempt ended meanwhile (cancelled / stuck): the worktree is not referenced anywhere.
        this.track(this.options.provisioner.release(worktree.worktreeId))
        return
      }
      // A retry provisioned a new worktree: release superseded ones.
      this.track(this.releaseEligibleWorktrees(task.workflowId))
      if (!this.ledger.markRunning(entry.attemptId, 'provisioning')) return

      clearTimeout(timeout)
      timeout = setTimeout(() => this.abort(entry, 'timeout'), assignment.budgets.timeoutMs)
      timeout.unref?.()

      const execution = settle(
        Promise.resolve().then(() =>
          this.options.executor.start({
            taskId: task.id,
            attemptId: entry.attemptId,
            assignment,
            worktreePath: worktree.path,
            signal: entry.controller.signal,
          })
        )
      )
      const first = await Promise.race([execution, entry.aborted])
      if (first === 'aborted') {
        await this.handleAbort(entry, execution, assignment)
        return
      }
      if (first.kind === 'error') {
        const classified = classifyExecutorError(first.error)
        this.settleFailure(entry.attemptId, classified.failureClass, classified.reason)
        return
      }
      const parsed = TaskExecutionResultSchema.safeParse(first.value)
      if (!parsed.success) {
        this.settleFailure(entry.attemptId, 'executor_contract_violation', 'executor returned a malformed result')
        return
      }
      if (parsed.data.outcome === 'succeeded') {
        this.ledger.settle({ attemptId: entry.attemptId, state: 'succeeded', summary: parsed.data.summary })
      } else {
        this.settleFailure(entry.attemptId, parsed.data.failureClass ?? 'execution_failed', parsed.data.summary)
      }
    } catch (error) {
      // Never leave an attempt active after an unexpected error: fail closed.
      this.reportError(error, 'run-attempt')
      try {
        this.ledger.settle({
          attemptId: entry.attemptId,
          state: 'failed',
          failureClass: 'internal_error',
          reason: `internal error: ${boundedReason(error, 'unknown')}`,
        })
      } catch (settleError) {
        this.reportError(settleError, 'run-attempt-settle')
      }
    } finally {
      clearInterval(heartbeat)
      clearTimeout(timeout)
    }
  }

  /**
   * Settles a failed attempt. If something else already settled it (e.g. the
   * deadline monitor marked it timed_out and scheduled a retry) and this
   * failure is non-retryable, the retry is revoked (fail closed).
   */
  private settleFailure(attemptId: string, failureClass: DispatchFailureClass, reason: string): void {
    const result = this.ledger.settle({ attemptId, state: 'failed', failureClass, reason })
    if (!result.settled && !isRetryableFailure(failureClass)) {
      const revoked = this.ledger.revokeRetry(attemptId, failureClass, reason)
      if (revoked.failedNewerAttemptId) {
        const newer = this.inFlight.get(revoked.failedNewerAttemptId)
        if (newer) this.abort(newer, 'lease')
      }
    }
  }

  /**
   * After an abort. cancel: settle cancelled. shutdown: leave active for
   * recovery. timeout / lease: wait up to abortGraceMs for the executor to
   * settle; a non-retryable outcome observed during teardown (security /
   * profile violation, PERMISSION_DENIED, malformed result, …) wins and
   * revokes any retry; otherwise a timeout settles as timed_out (a lost lease
   * was already settled by whoever expired it).
   */
  private async handleAbort(entry: InFlight, execution: Promise<Settled<unknown>>, assignment: ActiveAssignment): Promise<void> {
    const cause = entry.cause
    if (cause === 'shutdown') return
    if (cause === 'cancel') {
      this.ledger.settle({ attemptId: entry.attemptId, state: 'cancelled', failureClass: 'cancelled', reason: 'cancelled' })
      return
    }
    const late = await Promise.race([execution, delay(this.abortGraceMs)])
    const violation = late ? nonRetryableFromTeardown(late) : null
    if (violation) {
      this.settleFailure(entry.attemptId, violation.failureClass, `${violation.reason} (observed during ${cause} teardown)`)
      return
    }
    if (cause === 'timeout') {
      this.ledger.settle({
        attemptId: entry.attemptId,
        state: 'timed_out',
        failureClass: 'timeout',
        reason: `attempt exceeded ${assignment.budgets.timeoutMs}ms`,
      })
    }
  }

  /**
   * Releases worktrees of terminal non-successful attempts (failed /
   * cancelled / timed_out / abandoned) once a retry of the same task has
   * provisioned a newer worktree, or once the workflow is terminal. Never
   * forces: a worktree with changes is kept and recorded as retained_dirty.
   */
  async releaseEligibleWorktrees(workflowId: string): Promise<void> {
    const workflow = this.options.repositories.workflows.getById(workflowId)
    if (!workflow) return
    const terminal = isTerminalWorkflowStatus(workflow.status)
    const attempts = this.options.repositories.dispatch.listByWorkflow(workflowId)
    for (const attempt of attempts) {
      if (!attempt.worktreeId || !RELEASABLE_STATES.has(attempt.state)) continue
      if (attempt.worktreeDisposition !== null && attempt.worktreeDisposition !== 'release_failed') continue
      if (this.inFlight.has(attempt.id) || this.releasing.has(attempt.id)) continue
      const superseded = attempts.some(
        (other) => other.taskId === attempt.taskId && other.attempt > attempt.attempt && other.worktreeId && other.worktreeId !== attempt.worktreeId
      )
      if (!terminal && !superseded) continue
      this.releasing.add(attempt.id)
      try {
        await this.options.provisioner.release(attempt.worktreeId)
        this.options.repositories.dispatch.setWorktreeDisposition(attempt.id, 'released', this.clock.now())
      } catch (error) {
        const disposition = classifyReleaseError(error)
        this.options.repositories.dispatch.setWorktreeDisposition(attempt.id, disposition, this.clock.now())
        if (disposition === 'release_failed') this.reportError(error, 'release-worktree')
      } finally {
        this.releasing.delete(attempt.id)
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
          this.tasks.transition(fresh.id, fresh.status, 'cancelled', { reason, actor, patch: { resultSummary: null } })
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
    // In-flight attempts release their worktrees after they unwind.
    this.track(this.releaseEligibleWorktrees(workflowId))
    return results
  }

  /** Cancels one task (never retried); dependents are blocked on the next tick. */
  async cancelTask(taskId: string, reason: string, actor = 'user'): Promise<TickResult> {
    const task = this.tasks.get(taskId)
    this.tx(() => {
      this.ledger.cancelActiveForTask(taskId, reason)
      const fresh = this.tasks.get(taskId)
      if (!['completed', 'cancelled', 'failed'].includes(fresh.status)) {
        this.tasks.transition(taskId, fresh.status, 'cancelled', { reason, actor, patch: { resultSummary: null } })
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
   * Stuck detection: expired leases -> abandoned; claimed / provisioning /
   * running attempts past their deadline -> timed_out (each retry-eligible or
   * failed per policy). Local in-flight executions for those attempts are
   * aborted (they still get the teardown grace window).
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

  /** Resolves once no attempt launched by this instance (nor its background work) is pending. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0 || this.background.size > 0) {
      await Promise.allSettled([...[...this.inFlight.values()].map((entry) => entry.promise), ...this.background])
    }
  }

  /**
   * Stops timers and aborts local executions WITHOUT settling them: their
   * attempts stay active in the ledger and startup recovery marks them
   * abandoned (retry-eligible), so an app shutdown never cancels tasks.
   * Bounded: returns false if work is still unwinding after `timeoutMs`.
   */
  async shutdown(timeoutMs: number = this.shutdownTimeoutMs): Promise<boolean> {
    if (!this.stopped) {
      this.stopped = true
      unregisterScheduler(this.registryKey, this.ownerId)
    }
    if (this.monitor) clearInterval(this.monitor)
    this.monitor = null
    for (const timer of this.wakeups.values()) clearTimeout(timer)
    this.wakeups.clear()
    for (const entry of this.inFlight.values()) this.abort(entry, 'shutdown')
    return Promise.race([this.whenIdle().then(() => true), delay(timeoutMs).then(() => false)])
  }
}
