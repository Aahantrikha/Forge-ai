import { z } from 'zod'
import { IdSchema, ProjectIdSchema, TaskIdSchema, TimestampSchema, WorkflowIdSchema } from './ids'

/**
 * Verification domain (task F). A task that reached `review` is only
 * completed after Forge itself re-derives the diff from git, checks scope and
 * secrets, runs the user-approved verification commands and obtains an
 * independent, read-only review of the ACTUAL diff. Commands are mandatory:
 * a reviewer verdict can never override a failing command.
 */

export const MAX_VERIFICATION_COMMANDS = 20
export const MAX_VERIFICATION_TIMEOUT_MS = 60 * 60 * 1000

/**
 * Task W (review B1): a command list may only be approved if the human can see
 * every byte of it in the native dialog. These bounds are enforced by the W
 * IPC schema and again by the approval handler before any dialog is shown.
 */
export const MAX_DISPLAYABLE_VERIFICATION_COMMANDS = 12
export const MAX_DISPLAYABLE_VERIFICATION_ARGS = 24
export const MAX_DISPLAYABLE_VERIFICATION_ARG_CHARS = 256
export const MAX_DISPLAYABLE_VERIFICATION_LINE_CHARS = 512

/** JSON-quotes argv so control characters/newlines are visible and no bytes are lost. */
export function renderVerificationCommand(command: Pick<VerificationCommand, 'executable' | 'args' | 'timeoutMs'>): string {
  const argv = [command.executable, ...command.args].map((part) => JSON.stringify(part)).join(' ')
  return `${argv}  (timeout ${command.timeoutMs}ms)`
}

const SafeTextSchema = z.string().refine((value) => !value.includes('\0'), 'Contains a null byte')

export const VerificationCommandSchema = z
  .object({
    /** Display label, e.g. "unit tests". */
    name: SafeTextSchema.pipe(z.string().min(1).max(80)),
    /** Basename (resolved by CommandPolicy) or absolute path. Never a shell. */
    executable: SafeTextSchema.pipe(z.string().min(1).max(260)),
    args: z.array(SafeTextSchema.pipe(z.string().max(4096))).max(64),
    timeoutMs: z.number().int().positive().max(MAX_VERIFICATION_TIMEOUT_MS),
  })
  .strict()
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>

export const VerificationCommandListSchema = z.array(VerificationCommandSchema).min(1).max(MAX_VERIFICATION_COMMANDS)

export const VerificationProfileStatusSchema = z.enum(['pending_approval', 'approved', 'rejected', 'superseded'])
export type VerificationProfileStatus = z.infer<typeof VerificationProfileStatusSchema>

export const VerificationProfileSchema = z.object({
  id: IdSchema,
  projectId: ProjectIdSchema,
  version: z.number().int().positive(),
  commands: VerificationCommandListSchema,
  /** sha256 over the canonical ordered command list; the approval is bound to it. */
  commandsHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: VerificationProfileStatusSchema,
  approvalId: IdSchema,
  requestedBy: z.string().min(1),
  decidedBy: z.string().nullable(),
  createdAt: TimestampSchema,
  decidedAt: TimestampSchema.nullable(),
})
export type VerificationProfile = z.infer<typeof VerificationProfileSchema>

/** Proposal from the package.json detector. Never approved automatically. */
export interface VerificationCommandProposal {
  command: VerificationCommand
  source: string
  reason: string
}

/**
 * Why verification did not pass. Some failures indicate a worker defect;
 * post-command subject or internal errors also fail the attempt but require
 * human-confirmed retry, because replaying commands may repeat side effects.
 * Profile approval and unscannable-content holds keep the task in review.
 */
export const VerificationFailureClassSchema = z.enum([
  'scope_violation',
  'invalid_path',
  'secret_detected',
  /** Symlink (120000) or gitlink (160000) added/modified: not allowed (no allow-list yet). */
  'non_regular_file',
  'dirty_worktree',
  'command_failed',
  'review_not_met',
  'review_invalid',
  'reviewer_not_independent',
  'profile_not_approved',
  'subject_mismatch',
  'internal_error',
  /** A changed blob cannot be scanned for secrets (too large, archive): held for a human, never passed. */
  'unscannable_content',
])
export type VerificationFailureClass = z.infer<typeof VerificationFailureClassSchema>

/** Classes that may fail the attempt; post-command system failures require manual retry. */
export const ATTEMPT_FAILING_CLASSES: readonly VerificationFailureClass[] = [
  'scope_violation',
  'invalid_path',
  'secret_detected',
  'non_regular_file',
  'dirty_worktree',
  'command_failed',
  'review_not_met',
  'review_invalid',
  'reviewer_not_independent',
  'subject_mismatch',
  'internal_error',
]

export const VerificationScopeSchema = z.enum(['task', 'integration'])
export type VerificationScope = z.infer<typeof VerificationScopeSchema>

export const VerificationRunStatusSchema = z.enum(['running', 'passed', 'failed', 'blocked', 'error'])
export type VerificationRunStatus = z.infer<typeof VerificationRunStatusSchema>

export const VerificationRunSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema,
  taskId: TaskIdSchema.nullable(),
  attemptId: IdSchema.nullable(),
  integrationRunId: IdSchema.nullable(),
  scope: VerificationScopeSchema,
  worktreePath: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  implementerAgentId: z.string().nullable(),
  diffHash: z.string().nullable(),
  diffArtifactId: IdSchema.nullable(),
  changedFiles: z.array(z.string()),
  profileId: IdSchema.nullable(),
  profileHash: z.string().nullable(),
  status: VerificationRunStatusSchema,
  failureClass: VerificationFailureClassSchema.nullable(),
  failureReason: z.string().nullable(),
  createdAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
})
export type VerificationRun = z.infer<typeof VerificationRunSchema>

export const VerificationCheckKindSchema = z.enum(['subject', 'diff', 'scope', 'static', 'command', 'review'])
export type VerificationCheckKind = z.infer<typeof VerificationCheckKindSchema>

export const VerificationCheckStatusSchema = z.enum(['passed', 'failed', 'warning', 'skipped', 'error'])
export type VerificationCheckStatus = z.infer<typeof VerificationCheckStatusSchema>

export const VerificationCheckSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  sequence: z.number().int().nonnegative(),
  kind: VerificationCheckKindSchema,
  name: z.string().min(1),
  status: VerificationCheckStatusSchema,
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  executionId: IdSchema.nullable(),
  artifactId: IdSchema.nullable(),
  details: z.record(z.string(), z.unknown()),
  createdAt: TimestampSchema,
})
export type VerificationCheck = z.infer<typeof VerificationCheckSchema>

// ---------------------------------------------------------------------------
// Independent review contract
// ---------------------------------------------------------------------------

export const ReviewVerdictSchema = z.enum(['met', 'not_met', 'unclear'])
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>

/**
 * The exact structured output a reviewer must return. Strict: unknown keys,
 * missing fields or wrong enums make the whole review invalid (=> unclear =>
 * not passed).
 */
export const ReviewOutputSchema = z
  .object({
    criteria: z
      .array(
        z
          .object({
            criterion: z.string().min(1).max(4_000),
            verdict: ReviewVerdictSchema,
            evidence: z.string().max(8_000),
          })
          .strict()
      )
      .max(200),
    findings: z
      .array(
        z
          .object({
            severity: z.enum(['info', 'minor', 'major', 'critical']),
            message: z.string().min(1).max(4_000),
            file: z.string().max(1_000).optional(),
          })
          .strict()
      )
      .max(200),
    overall: z.enum(['pass', 'fail', 'unclear']),
  })
  .strict()
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>

export const ReviewResultStatusSchema = z.enum(['valid', 'invalid', 'not_independent', 'error'])
export type ReviewResultStatus = z.infer<typeof ReviewResultStatusSchema>

export const ReviewResultSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  workflowId: WorkflowIdSchema,
  taskId: TaskIdSchema.nullable(),
  attemptId: IdSchema.nullable(),
  headCommit: z.string().min(1),
  reviewerAgentId: z.string().nullable(),
  modelId: z.string().nullable(),
  status: ReviewResultStatusSchema,
  overall: z.enum(['pass', 'fail', 'unclear']),
  criteria: ReviewOutputSchema.shape.criteria,
  findings: ReviewOutputSchema.shape.findings,
  /** Why the review was invalid / not independent (null when valid). */
  problem: z.string().nullable(),
  rawArtifactId: IdSchema.nullable(),
  createdAt: TimestampSchema,
})
export type ReviewResult = z.infer<typeof ReviewResultSchema>
