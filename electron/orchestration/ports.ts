import type { DispatchFailureClass, ForgeEvent, Worktree } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { CleanupWorktreeInput, CreateWorktreeInput } from '../../src/shared/domain'
import type { Repositories } from '../persistence/repositories'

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
  provision(workflowId: string, taskId: string, role: string): Promise<ProvisionedWorktree>
  release(worktreeId: string): Promise<void>
}

/** Bound by the lead to the plan-approval service. Approval alone never starts execution. */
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

export function boundedReason(value: unknown, fallback = 'unknown failure'): string {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : ''
  const trimmed = text.trim()
  if (trimmed.length === 0) return fallback
  return trimmed.length > MAX_REASON_LENGTH ? `${trimmed.slice(0, MAX_REASON_LENGTH)}…` : trimmed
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

/**
 * Conservative default gate over the existing approvals table: approved only
 * if a `plan` approval for the workflow has been approved (or consumed). The
 * lead may bind a richer gate (e.g. bound to the exact plan artifact hash).
 */
export function createApprovalRecordPlanGate(repositories: Pick<Repositories, 'approvals'>): PlanApprovalGate {
  return {
    isApproved(workflowId: string): boolean {
      return repositories.approvals
        .listByWorkflow(workflowId)
        .some((approval) => approval.actionType === 'plan' && (approval.status === 'approved' || approval.status === 'consumed'))
    },
  }
}

/** Minimal surface of WorktreeManager used by the adapter. */
export interface WorktreeManagerLike {
  create(input: CreateWorktreeInput): Promise<Worktree>
  requestCleanup(worktreeId: string, input?: CleanupWorktreeInput): Promise<Worktree>
}

export interface WorktreeSourceResolution {
  sourceRepository: string
  baseRef?: string
}

/**
 * Adapter over the existing WorktreeManager (reused, not reimplemented).
 * Each provision() creates a fresh managed worktree + branch for the attempt;
 * release() requests a NON-forced cleanup, so a worktree with changes is
 * never destroyed without the manager's approval flow.
 */
export class WorktreeManagerProvisioner implements WorktreeProvisioner {
  constructor(
    private readonly manager: WorktreeManagerLike,
    private readonly resolveSource: (workflowId: string) => WorktreeSourceResolution
  ) {}

  /** Resolves the source repository from the workflow's project and base commit. */
  static fromRepositories(
    manager: WorktreeManagerLike,
    repositories: Pick<Repositories, 'workflows' | 'projects'>
  ): WorktreeManagerProvisioner {
    return new WorktreeManagerProvisioner(manager, (workflowId) => {
      const workflow = repositories.workflows.getById(workflowId)
      if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
      const project = repositories.projects.getById(workflow.projectId)
      if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: workflow.projectId })
      return { sourceRepository: project.path, baseRef: workflow.baseCommit ?? undefined }
    })
  }

  async provision(workflowId: string, taskId: string, role: string): Promise<ProvisionedWorktree> {
    void role
    const source = this.resolveSource(workflowId)
    const worktree = await this.manager.create({
      workflowId,
      taskId,
      sourceRepository: source.sourceRepository,
      ...(source.baseRef ? { baseRef: source.baseRef } : {}),
    })
    return { worktreeId: worktree.id, path: worktree.path }
  }

  async release(worktreeId: string): Promise<void> {
    await this.manager.requestCleanup(worktreeId, { force: false })
  }
}
