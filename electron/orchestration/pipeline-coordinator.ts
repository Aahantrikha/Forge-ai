import type { DispatchAttempt, ForgeEvent, VerificationRun } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { IntegrationOutcome } from '../integration/integration-service'
import type { Repositories } from '../persistence/repositories'
import type { AttemptResult, AttemptResultSource } from '../verification/ports'
import type { VerificationOutcome } from '../verification/verification-service'
import { isPreExecutionPolicyRefusal } from '../verification/replay-safety'
import { boundedReason } from './ports'

/**
 * Task W: drives verification and integration from durable state.
 *
 *  - task -> review         => VerificationService.verifyAttempt(latest succeeded attempt)
 *  - workflow -> integration_review => IntegrationService.integrate(workflowId)
 *
 * Every job re-reads the persisted state when it RUNS (not when it was
 * queued), so a duplicate trigger is a no-op (idempotent). Jobs of one
 * workflow run strictly one after another (serialized per workflow); different
 * workflows proceed independently. `redrive()` re-derives all pending work
 * from the database, so the pipeline survives a restart: it is called once at
 * startup (after recovery) and again whenever a verification profile is
 * approved (work held for `profile_not_approved` can then proceed).
 *
 * Integration only ever merges the head commits Forge recorded and verified
 * (IntegrationService reads `latestPassedTaskRun.headCommit`, which is the
 * attempt's recorded head_commit), never a branch tip.
 */

export interface PipelineEventSink {
  on(type: '*', listener: (event: ForgeEvent) => void): () => void
  emit(draft: { workflowId?: string | null; taskId?: string | null; agentId?: string | null; type: ForgeEvent['type']; payload?: Record<string, unknown>; correlationId?: string }): ForgeEvent
}

export interface PipelineCoordinatorOptions {
  repositories: Pick<Repositories, 'tasks' | 'workflows' | 'dispatch' | 'verification' | 'integration' | 'projects'>
  events: PipelineEventSink
  verification: { verifyAttempt(attemptId: string): Promise<VerificationOutcome> }
  integration: {
    integrate(workflowId: string): Promise<IntegrationOutcome>
    reintegrate(workflowId: string, actor: string): Promise<IntegrationOutcome>
  }
  profiles: { getApproved(projectId: string): { id: string } | null }
  /**
   * Automatic verification runs per attempt that ended in a retryable hold
   * (`error`: reviewer / internal failure) before a human must act. Default 3.
   */
  maxAutoVerificationRuns?: number
  onError?: (error: unknown, context: string) => void
}

/** Binds verification's AttemptResultSource to E2's DispatchRepository.getAttemptResult. */
export function attemptResultSource(repositories: Pick<Repositories, 'dispatch'>): AttemptResultSource {
  return {
    get(attemptId: string): AttemptResult | null {
      const recorded = repositories.dispatch.getAttemptResult(attemptId)
      if (!recorded || !recorded.agentId || !recorded.baseCommit || !recorded.headCommit) return null
      return {
        agentId: recorded.agentId,
        modelId: recorded.modelId,
        baseCommit: recorded.baseCommit,
        headCommit: recorded.headCommit,
        changedFiles: recorded.changedFiles ?? [],
      }
    },
  }
}

const ACTIVE_WORKFLOW = new Set(['executing', 'blocked', 'paused'])
const BLOCKING_INTEGRATION = new Set(['conflict', 'verification_failed', 'blocked', 'error'])

type Trigger = 'event' | 'redrive'

export class PipelineCoordinator {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly queued = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  private unsubscribe: (() => void) | null = null
  private stopped = false
  private readonly maxAutoRuns: number

  constructor(private readonly options: PipelineCoordinatorOptions) {
    this.maxAutoRuns = Math.max(1, options.maxAutoVerificationRuns ?? 3)
  }

  private get repos() {
    return this.options.repositories
  }

  private report(error: unknown, context: string): void {
    try {
      this.options.onError?.(error, context)
    } catch {
      // diagnostics never break the pipeline
    }
  }

  /** Subscribes to state changes and re-drives persisted work (call once, after startup recovery). */
  start(): void {
    if (this.unsubscribe || this.stopped) return
    this.unsubscribe = this.options.events.on('*', (event) => this.onEvent(event))
    this.redrive()
  }

  private onEvent(event: ForgeEvent): void {
    if (this.stopped) return
    try {
      if (event.type === 'task:updated' && event.payload.status === 'review' && event.taskId && event.workflowId) {
        this.scheduleVerify(event.workflowId, event.taskId, 'event')
      } else if (event.type === 'workflow:updated' && event.payload.status === 'integration_review' && event.workflowId) {
        this.scheduleIntegrate(event.workflowId, 'event')
      } else if (
        event.type === 'approval:completed' &&
        event.payload.actionType === 'config_change' &&
        event.payload.status === 'approved'
      ) {
        // A verification profile was approved: held work may proceed now.
        this.redrive()
      }
    } catch (error) {
      this.report(error, 'pipeline-event')
    }
  }

  /** Re-derives every pending verification / integration from the database. Idempotent. */
  redrive(): void {
    if (this.stopped) return
    for (const workflow of this.repos.workflows.list()) {
      try {
        if (workflow.status === 'integration_review') {
          this.scheduleIntegrate(workflow.id, 'redrive')
          continue
        }
        if (!ACTIVE_WORKFLOW.has(workflow.status)) continue
        for (const task of this.repos.tasks.listByWorkflow(workflow.id)) {
          if (task.status === 'review') this.scheduleVerify(workflow.id, task.id, 'redrive')
        }
      } catch (error) {
        this.report(error, 'pipeline-redrive')
      }
    }
  }

  private enqueue(workflowId: string, key: string, job: () => Promise<void>): void {
    if (this.stopped || this.queued.has(key)) return
    this.queued.add(key)
    const previous = this.queues.get(workflowId) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        this.queued.delete(key)
        if (this.stopped) return
        await job()
      })
      .catch((error: unknown) => this.report(error, key))
    this.queues.set(workflowId, next)
    this.pending.add(next)
    void next.finally(() => {
      this.pending.delete(next)
      if (this.queues.get(workflowId) === next) this.queues.delete(workflowId)
    })
  }

  private scheduleVerify(workflowId: string, taskId: string, trigger: Trigger): void {
    this.enqueue(workflowId, `verify:${taskId}`, () => this.verify(taskId, trigger))
  }

  private scheduleIntegrate(workflowId: string, trigger: Trigger): void {
    this.enqueue(workflowId, `integrate:${workflowId}`, () => this.integrate(workflowId, trigger))
  }

  /** Decides from persisted state whether the latest attempt of `taskId` must be verified now. */
  verificationDue(taskId: string, trigger: Trigger): DispatchAttempt | null {
    const task = this.repos.tasks.getById(taskId)
    if (!task || task.status !== 'review') return null
    const attempt = this.repos.dispatch.latestForTask(taskId)
    if (!attempt || attempt.state !== 'succeeded') return null
    const runs = this.repos.verification.listRunsByTask(taskId).filter((run) => run.attemptId === attempt.id)
    if (runs.length === 0) return attempt
    const latest = runs.reduce<VerificationRun>((a, b) => (b.createdAt >= a.createdAt ? b : a), runs[0])
    if (runs.some((run) => run.status === 'passed')) return null
    // profileId is persisted immediately before the approved command runner.
    // A run that reached that stage may have executed a command even if its
    // result check was never written (e.g. process crash). Never replay it
    // automatically. Pre-command crashes may be safely redriven.
    if (latest.status === 'running') return trigger === 'redrive' && !latest.profileId ? attempt : null
    if (latest.status === 'blocked' && (latest.failureClass === 'profile_not_approved' || latest.failureClass === 'command_failed')) {
      if (latest.failureClass === 'command_failed' && !isPreExecutionPolicyRefusal(this.repos.verification.listChecks(latest.id))) return null
      const workflow = this.repos.workflows.getById(task.workflowId)
      const approved = workflow && this.options.profiles.getApproved(workflow.projectId)
      return approved && approved.id !== latest.profileId ? attempt : null
    }
    // Only pre-command errors can be redriven automatically. A post-command
    // error needs human recovery because the command's effects are unknown.
    if (latest.status === 'error' && !latest.profileId && latest.failureClass !== 'subject_mismatch' && runs.length < this.maxAutoRuns && trigger === 'redrive') return attempt
    return null
  }

  private async verify(taskId: string, trigger: Trigger): Promise<void> {
    const attempt = this.verificationDue(taskId, trigger)
    if (!attempt) return
    let outcome: VerificationOutcome
    try {
      outcome = await this.options.verification.verifyAttempt(attempt.id)
    } catch (error) {
      if (error instanceof ForgeErrorImpl && error.code === 'CONFLICT' && /already being verified/.test(error.message)) return
      this.emit({
        workflowId: attempt.workflowId,
        taskId,
        type: 'verification:completed',
        payload: { attemptId: attempt.id, status: 'error', passed: false, failureClass: 'internal_error', reason: boundedReason(error, 'verification could not start') },
      })
      throw error
    }
    this.emit({
      workflowId: attempt.workflowId,
      taskId,
      type: 'verification:completed',
      correlationId: outcome.runId,
      payload: {
        runId: outcome.runId,
        attemptId: attempt.id,
        status: outcome.status,
        passed: outcome.passed,
        failureClass: outcome.failureClass,
        reason: outcome.reason,
        diffHash: outcome.diffHash,
        taskStatus: outcome.taskStatus,
        retryScheduled: outcome.retryScheduled,
      },
    })
  }

  private async integrate(workflowId: string, trigger: Trigger): Promise<void> {
    const workflow = this.repos.workflows.getById(workflowId)
    if (!workflow || workflow.status !== 'integration_review') return
    if (trigger === 'redrive') {
      // A run that is 'blocked' (no approved profile) is retried only once a profile is approved.
      const latest = this.repos.integration.latestRun(workflowId)
      if (latest?.status === 'blocked' && !this.options.profiles.getApproved(workflow.projectId)) return
    }
    let outcome: IntegrationOutcome
    try {
      outcome = await this.options.integration.integrate(workflowId)
    } catch (error) {
      if (error instanceof ForgeErrorImpl && error.code === 'CONFLICT' && /already running/.test(error.message)) return
      this.emit({ workflowId, type: 'integration:blocked', payload: { status: 'error', reason: boundedReason(error, 'integration could not start') } })
      throw error
    }
    this.emitIntegration(workflowId, outcome)
  }

  private emitIntegration(workflowId: string, outcome: IntegrationOutcome): void {
    this.emit({
      workflowId,
      type: BLOCKING_INTEGRATION.has(outcome.status) ? 'integration:blocked' : 'integration:completed',
      correlationId: outcome.runId,
      payload: {
        runId: outcome.runId,
        status: outcome.status,
        workflowStatus: outcome.workflowStatus,
        headCommit: outcome.headCommit,
        diffHash: outcome.diffHash,
        overlaps: outcome.overlaps.length,
        conflictFiles: outcome.conflict?.files.slice(0, 50) ?? [],
        reason: outcome.reason,
      },
    })
  }

  /**
   * User-initiated re-integration (IntegrationService.reintegrate), serialized
   * with the workflow's other pipeline jobs. Resolves with the outcome.
   */
  reintegrate(workflowId: string): Promise<IntegrationOutcome> {
    return new Promise<IntegrationOutcome>((resolve, reject) => {
      if (this.stopped) {
        reject(new ForgeErrorImpl('CONFLICT', 'The pipeline is shutting down.', { workflowId }))
        return
      }
      const key = `reintegrate:${workflowId}:${globalThis.crypto.randomUUID()}`
      let ran = false
      this.enqueue(workflowId, key, async () => {
        ran = true
        try {
          const outcome = await this.options.integration.reintegrate(workflowId, 'user')
          this.emitIntegration(workflowId, outcome)
          resolve(outcome)
        } catch (error) {
          reject(error)
        }
      })
      // Shutdown between enqueue and run: never leave the caller hanging.
      void this.whenIdle().then(() => {
        if (!ran) reject(new ForgeErrorImpl('CONFLICT', 'The pipeline stopped before re-integration ran.', { workflowId }))
      })
    })
  }

  private emit(draft: Parameters<PipelineEventSink['emit']>[0]): void {
    try {
      this.options.events.emit(draft)
    } catch (error) {
      this.report(error, `emit:${draft.type}`)
    }
  }

  /** Resolves once no pipeline job is queued or running. */
  async whenIdle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }

  /** Stops accepting work and waits (bounded) for running jobs. */
  async dispose(timeoutMs = 10_000): Promise<boolean> {
    this.stopped = true
    this.unsubscribe?.()
    this.unsubscribe = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
    })
    const settled = await Promise.race([this.whenIdle().then(() => true), timeout])
    if (timer) clearTimeout(timer)
    return settled
  }
}
