import { z } from 'zod'
import { IdSchema, TaskIdSchema, TimestampSchema, WorkflowIdSchema } from './ids'

/** Durable lifecycle of one dispatch attempt (one execution try of one task). */
export const DispatchAttemptStateSchema = z.enum([
  'claimed',
  'provisioning',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'abandoned',
])
export type DispatchAttemptState = z.infer<typeof DispatchAttemptStateSchema>

/** States that hold a concurrency slot and must have a live lease owner. */
export const ACTIVE_DISPATCH_STATES: readonly DispatchAttemptState[] = ['claimed', 'provisioning', 'running']

export const DISPATCH_ATTEMPT_TRANSITIONS: Record<DispatchAttemptState, readonly DispatchAttemptState[]> = {
  claimed: ['provisioning', 'running', 'failed', 'cancelled', 'timed_out', 'abandoned'],
  provisioning: ['running', 'failed', 'cancelled', 'timed_out', 'abandoned'],
  running: ['succeeded', 'failed', 'cancelled', 'timed_out', 'abandoned'],
  succeeded: [],
  failed: [],
  cancelled: [],
  timed_out: [],
  abandoned: [],
}

export function canTransitionDispatchAttempt(from: DispatchAttemptState, to: DispatchAttemptState): boolean {
  return DISPATCH_ATTEMPT_TRANSITIONS[from].includes(to)
}

export function isActiveDispatchState(state: DispatchAttemptState): boolean {
  return ACTIVE_DISPATCH_STATES.includes(state)
}

/**
 * Why an attempt did not succeed. Retry eligibility is derived from this class,
 * never from free-form failure text.
 */
export const DispatchFailureClassSchema = z.enum([
  'execution_failed',
  'executor_error',
  'provisioning_failed',
  'timeout',
  'abandoned',
  'cancelled',
  'security_violation',
  'profile_violation',
  'configuration',
  /** The executor broke the TaskExecutor contract (malformed / unknown result). */
  'executor_contract_violation',
  /** Unexpected control-plane error while driving an attempt (fail closed). */
  'internal_error',
])
export type DispatchFailureClass = z.infer<typeof DispatchFailureClassSchema>

export const NON_RETRYABLE_FAILURES: readonly DispatchFailureClass[] = [
  'cancelled',
  'security_violation',
  'profile_violation',
  'configuration',
  'executor_contract_violation',
  'internal_error',
]

/**
 * Cancellation, security/profile violations, configuration errors, executor
 * contract violations and internal errors are never retried automatically
 * (fail closed); a human may still retry explicitly (failed -> ready).
 */
export function isRetryableFailure(failureClass: DispatchFailureClass): boolean {
  return !NON_RETRYABLE_FAILURES.includes(failureClass)
}

// Policy violations remain binding even if a later attempt reports success.
export function hasPolicyViolation(attempt: Pick<DispatchAttempt, 'failureClass'>): boolean {
  return attempt.failureClass === 'security_violation' || attempt.failureClass === 'profile_violation'
}

/**
 * released: removed via WorktreeProvisioner.release (non-forced).
 * retained_dirty: release refused because of uncommitted changes; kept, never force-removed.
 * release_failed: release failed for another reason; eligible to be retried.
 */
export const WorktreeDispositionSchema = z.enum(['released', 'retained_dirty', 'release_failed'])
export type WorktreeDisposition = z.infer<typeof WorktreeDispositionSchema>

export const DispatchAttemptSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema,
  taskId: TaskIdSchema,
  attempt: z.number().int().positive(),
  idempotencyKey: z.string().min(1),
  assignmentId: z.string().min(1),
  profileId: z.string().min(1),
  profileVersion: z.number().int().nonnegative(),
  worktreeId: IdSchema.nullable(),
  worktreePath: z.string().nullable(),
  state: DispatchAttemptStateSchema,
  failureClass: DispatchFailureClassSchema.nullable(),
  failureReason: z.string().nullable(),
  resultSummary: z.string().nullable(),
  leaseOwner: z.string().nullable(),
  leaseExpiresAt: TimestampSchema.nullable(),
  heartbeatAt: TimestampSchema.nullable(),
  timeoutMs: z.number().int().positive(),
  /** What happened to this attempt's worktree once it was no longer needed. */
  worktreeDisposition: WorktreeDispositionSchema.nullable(),
  /** Effective attempt bound snapshotted at claim time: min(task.maxAttempts, budgets.maxRetries + 1). */
  maxAttempts: z.number().int().positive(),
  deadlineAt: TimestampSchema.nullable(),
  retryNotBefore: TimestampSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  startedAt: TimestampSchema.nullable(),
  finishedAt: TimestampSchema.nullable(),
})
export type DispatchAttempt = z.infer<typeof DispatchAttemptSchema>

/** Idempotency key for a dispatch attempt: unique per (task, attempt number). */
export function dispatchIdempotencyKey(taskId: string, attempt: number): string {
  return `dispatch:${taskId}:${attempt}`
}

export interface BackoffPolicy {
  baseMs: number
  maxMs: number
  factor: number
}

export const DEFAULT_BACKOFF_POLICY: BackoffPolicy = { baseMs: 1_000, maxMs: 60_000, factor: 2 }

/**
 * Deterministic capped exponential backoff after `failedAttempt` (1-based):
 * base * factor^(failedAttempt-1), capped at maxMs.
 */
export function computeRetryBackoffMs(failedAttempt: number, policy: BackoffPolicy = DEFAULT_BACKOFF_POLICY): number {
  const attempt = Math.max(1, Math.floor(failedAttempt))
  const raw = policy.baseMs * Math.pow(policy.factor, attempt - 1)
  if (!Number.isFinite(raw)) return policy.maxMs
  return Math.max(0, Math.min(policy.maxMs, Math.round(raw)))
}
