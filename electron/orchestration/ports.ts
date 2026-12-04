import { z } from 'zod'
import {
  DispatchFailureClassSchema,
  isRetryableFailure,
  type CleanupWorktreeInput,
  type CreateWorktreeInput,
  type DispatchFailureClass,
  type ForgeEvent,
  type Worktree,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { redact } from '../observability/logger'
import type { Repositories } from '../persistence/repositories'
import {
  releaseDependencyContextRefs,
  resolveTaskWorktreeBase,
  sweepStaleDependencyContextRefs,
  type DependencyContextRef,
} from './dependency-worktree-base'

/**
 * Ports consumed by the execution core. Implementations are bound by the
 * composition root (the Lead Architect / other engineers); this module never
 * imports their code.
 */

export interface ActiveAssignment {
  assignmentId: string
  profileId: string
  profileVersion: number
  maxConcurrentInstances: number
  budgets: { tokenBudget: number; timeoutMs: number; maxRetries: number }
}

/** Implemented by the assignment service. No assignment => task is never dispatched. */
export interface AssignmentLookup {
  getActiveAssignment(taskId: string): ActiveAssignment | null
}

export interface TaskExecutionInput {
  taskId: string
  attemptId: string
  assignment: ActiveAssignment
  worktreePath: string
  signal: AbortSignal
}

export interface TaskExecutionResult {
  outcome: 'succeeded' | 'failed'
  summary: string
  /**
   * Optional (additive) classification of a failed outcome. Executors should
   * set `security_violation` / `profile_violation` so the core never retries
   * them. Defaults to `execution_failed`.
   */
  failureClass?: DispatchFailureClass
}

/**
 * Runtime contract for executor results (executors are untrusted). Anything
 * that does not parse is an `executor_contract_violation` (non-retryable).
 *
 * Deliberately `.strict()`: unknown keys are rejected, so an executor that
 * adds an extra field (e.g. token usage) FAILS its attempt, non-retryably,
 * until the field is added here. This fails closed on purpose. Executor
 * authors must return exactly { outcome, summary, failureClass? }; report
 * usage/telemetry through events or model-session records, not this result.
 */
export const TaskExecutionResultSchema = z
  .object({
    outcome: z.enum(['succeeded', 'failed']),
    summary: z.string().max(100_000),
    failureClass: DispatchFailureClassSchema.optional(),
  })
  .strict()

/**
 * Drives one attempt. Must honour `signal` (cancellation / timeout). A
 * succeeded outcome moves the task to `review`, never straight to `completed`.
 */
export interface TaskExecutor {
  start(input: TaskExecutionInput): Promise<TaskExecutionResult>
}

export interface ProvisionedWorktree {
  worktreeId: string
  path: string
}

/** One worktree per attempt owner. */
export interface WorktreeProvisioner {
  /** Optional startup cleanup for provider-specific transient refs. */
  initialize?(): Promise<void>
  provision(workflowId: string, taskId: string, role: string): Promise<ProvisionedWorktree>
  release(worktreeId: string): Promise<void>
}

/**
 * Bound by the lead to the fingerprint-bound plan-approval service (task B+C).
 * No default implementation is shipped on purpose. Approval alone never
 * starts execution.
 */
export interface PlanApprovalGate {
  isApproved(workflowId: string): boolean
}

/** Post-commit event fan-out (TypedEventBus satisfies this). */
export interface EventPublisher {
  dispatch(event: ForgeEvent): void
}

export interface Clock {
  now(): number
}

export const systemClock: Clock = { now: () => Date.now() }

const MAX_REASON_LENGTH = 2_000

/**
 * Redacts secrets (shared logger redaction) and bounds the length of any
 * executor/provisioner-supplied text before it is persisted to tasks,
 * dispatch_attempts or events.
 */
export function boundedReason(value: unknown, fallback = 'unknown failure'): string {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : ''
  const trimmed = String(redact(text.trim()))
  if (trimmed.length === 0) return fallback
  return trimmed.length > MAX_REASON_LENGTH ? `${trimmed.slice(0, MAX_REASON_LENGTH)}…` : trimmed
}

/**
 * Inspects whatever an executor produced while being torn down (a rejection
 * or a late result) and returns a NON-retryable failure class if it reveals
 * one: explicit non-retryable classes, PERMISSION_DENIED, or a malformed
 * result. Returns null when nothing non-retryable was observed.
 */
export function nonRetryableFromTeardown(
  settled: { kind: 'result'; value: unknown } | { kind: 'error'; error: unknown }
): { failureClass: DispatchFailureClass; reason: string } | null {
  if (settled.kind === 'error') {
    const classified = classifyExecutorError(settled.error)
    return isRetryableFailure(classified.failureClass) ? null : classified
  }
  const parsed = TaskExecutionResultSchema.safeParse(settled.value)
  if (!parsed.success) return { failureClass: 'executor_contract_violation', reason: 'malformed executor result during teardown' }
  const failureClass = parsed.data.failureClass
  if (parsed.data.outcome === 'failed' && failureClass && !isRetryableFailure(failureClass)) {
    return { failureClass, reason: boundedReason(parsed.data.summary, failureClass) }
  }
  return null
}

/** Error an executor may throw to classify its failure explicitly. */
export class TaskExecutionError extends Error {
  readonly failureClass: DispatchFailureClass

  constructor(failureClass: DispatchFailureClass, message: string) {
    super(message)
    this.name = 'TaskExecutionError'
    this.failureClass = failureClass
  }
}

/**
 * Classifies a thrown executor error. Explicit TaskExecutionError wins;
 * PERMISSION_DENIED from the security layer is a security violation (never
 * retried); anything else is a retryable executor error.
 */
export function classifyExecutorError(error: unknown): { failureClass: DispatchFailureClass; reason: string } {
  if (error instanceof TaskExecutionError) return { failureClass: error.failureClass, reason: boundedReason(error) }
  if (error instanceof ForgeErrorImpl && error.code === 'PERMISSION_DENIED') {
    return { failureClass: 'security_violation', reason: boundedReason(error) }
  }
  return { failureClass: 'executor_error', reason: boundedReason(error, 'executor threw') }
}

/** Minimal surface of WorktreeManager used by the adapter. */
export interface WorktreeManagerLike {
  create(input: CreateWorktreeInput): Promise<Worktree>
  requestCleanup(worktreeId: string, input?: CleanupWorktreeInput): Promise<Worktree>
}

export interface WorktreeSourceResolution {
  sourceRepository: string
  baseRef?: string
  dependencyContextRefs?: DependencyContextRef[]
}

/**
 * Adapter over the existing WorktreeManager (reused, not reimplemented).
 * Each provision() creates a fresh managed worktree + branch for the attempt;
 * release() requests a NON-forced cleanup, so a worktree with changes is
 * never destroyed without the manager's approval flow.
 */
export class WorktreeManagerProvisioner implements WorktreeProvisioner {
  private initialized: Promise<void> | null = null

  constructor(
    private readonly manager: WorktreeManagerLike,
    private readonly resolveSource: (workflowId: string, taskId: string) => Promise<WorktreeSourceResolution> | WorktreeSourceResolution,
    private readonly sourceRepositories: () => readonly string[] = () => []
  ) {}

  /** Resolves the source repository from the workflow's project and base commit. */
  static fromRepositories(
    manager: WorktreeManagerLike,
    repositories: Pick<Repositories, 'workflows' | 'projects' | 'tasks' | 'dispatch' | 'verification'>
  ): WorktreeManagerProvisioner {
    return new WorktreeManagerProvisioner(manager, async (workflowId, taskId) => {
      const workflow = repositories.workflows.getById(workflowId)
      if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
      const project = repositories.projects.getById(workflow.projectId)
      if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: workflow.projectId })
      // Age-aware sweeping is safe even when another Forge process is actively
      // preparing a context: fresh refs are never removed.
      await sweepStaleDependencyContextRefs(project.path).catch(() => undefined)
      const resolved = await resolveTaskWorktreeBase(repositories, workflow, taskId, project.path)
      return { sourceRepository: project.path, baseRef: resolved.baseCommit, dependencyContextRefs: resolved.contextRefs }
    }, () => repositories.projects.list().map((project) => project.path))
  }

  async initialize(): Promise<void> {
    if (!this.initialized) {
      this.initialized = (async () => {
        for (const sourceRepository of this.sourceRepositories()) {
          // Startup cleanup is best-effort across saved projects. A deleted or
          // non-Git project must not prevent other workflows from starting.
          await sweepStaleDependencyContextRefs(sourceRepository).catch(() => undefined)
        }
      })()
    }
    try {
      await this.initialized
    } catch (error) {
      this.initialized = null
      throw error
    }
  }

  async provision(workflowId: string, taskId: string, role: string): Promise<ProvisionedWorktree> {
    void role
    await this.initialize()
    const source = await this.resolveSource(workflowId, taskId)
    try {
      const worktree = await this.manager.create({
        workflowId,
        taskId,
        sourceRepository: source.sourceRepository,
        ...(source.baseRef ? { baseRef: source.baseRef } : {}),
      })
      return { worktreeId: worktree.id, path: worktree.path }
    } finally {
      if (source.dependencyContextRefs?.length) {
        await releaseDependencyContextRefs(source.sourceRepository, source.dependencyContextRefs).catch(() => undefined)
      }
    }
  }

  async release(worktreeId: string): Promise<void> {
    await this.manager.requestCleanup(worktreeId, { force: false })
  }
}
