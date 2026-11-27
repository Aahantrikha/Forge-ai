import { z } from 'zod'
import { IdSchema, TaskIdSchema, TimestampSchema, WorkflowIdSchema } from './ids'

/**
 * Integration + merge approval domain (task F). Verified task heads are merged
 * into a Forge integration branch in dependency order; conflicts are recorded
 * and never auto-resolved; a human approves a merge bound to exact revisions.
 */

export const IntegrationRunStatusSchema = z.enum([
  'running',
  /** A git merge conflicted; merge aborted, workflow blocked. */
  'conflict',
  /** Verification commands failed on the integrated tree; workflow blocked. */
  'verification_failed',
  /** No approved verification profile; nothing merged into the target. */
  'blocked',
  /** Integrated + verified; awaiting human merge approval. */
  'ready',
  /** The integration branch was merged into the target. */
  'merged',
  'error',
])
export type IntegrationRunStatus = z.infer<typeof IntegrationRunStatusSchema>

export const MergedTaskSchema = z.object({
  taskId: TaskIdSchema,
  attemptId: IdSchema.nullable(),
  verificationRunId: IdSchema,
  headCommit: z.string().min(1),
  mergeCommit: z.string().min(1),
})
export type MergedTask = z.infer<typeof MergedTaskSchema>

/** Tasks whose changed files intersect (flagged for the human even if git merges cleanly). */
export const FileOverlapSchema = z.object({
  taskIds: z.array(TaskIdSchema).length(2),
  files: z.array(z.string()).min(1),
})
export type FileOverlap = z.infer<typeof FileOverlapSchema>

export const IntegrationRunSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema,
  baseCommit: z.string().min(1),
  branch: z.string().nullable(),
  worktreeId: IdSchema.nullable(),
  worktreePath: z.string().nullable(),
  headCommit: z.string().nullable(),
  diffHash: z.string().nullable(),
  diffArtifactId: IdSchema.nullable(),
  mergeOrder: z.array(TaskIdSchema),
  mergedTasks: z.array(MergedTaskSchema),
  overlaps: z.array(FileOverlapSchema),
  verificationRunId: IdSchema.nullable(),
  status: IntegrationRunStatusSchema,
  failureReason: z.string().nullable(),
  createdAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
})
export type IntegrationRun = z.infer<typeof IntegrationRunSchema>

export const IntegrationConflictSchema = z.object({
  id: IdSchema,
  integrationRunId: IdSchema,
  workflowId: WorkflowIdSchema,
  taskIds: z.array(TaskIdSchema).min(1),
  files: z.array(z.string()),
  createdAt: TimestampSchema,
})
export type IntegrationConflict = z.infer<typeof IntegrationConflictSchema>

/** Every value a merge approval is bound to. Re-read at execution; any difference => stale. */
export const MergeBindingSchema = z
  .object({
    repoPath: z.string().min(1),
    sourceRef: z.string().min(1),
    sourceHeadSha: z.string().regex(/^[0-9a-f]{40,64}$/),
    targetBranch: z.string().min(1),
    targetHeadSha: z.string().regex(/^[0-9a-f]{40,64}$/),
    diffHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
export type MergeBinding = z.infer<typeof MergeBindingSchema>

export const MergeApprovalStatusSchema = z.enum(['pending', 'approved', 'stale', 'rejected', 'consumed'])
export type MergeApprovalStatus = z.infer<typeof MergeApprovalStatusSchema>

export const MergeModeSchema = z.enum(['merge_in_worktree', 'fast_forward'])
export type MergeMode = z.infer<typeof MergeModeSchema>

export const MergeApprovalSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema,
  integrationRunId: IdSchema,
  approvalId: IdSchema,
  binding: MergeBindingSchema,
  bindingHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: MergeApprovalStatusSchema,
  requestedBy: z.string().min(1),
  decidedBy: z.string().nullable(),
  staleReason: z.string().nullable(),
  mergeCommitSha: z.string().nullable(),
  mergeMode: MergeModeSchema.nullable(),
  mergeWorktreePath: z.string().nullable(),
  createdAt: TimestampSchema,
  decidedAt: TimestampSchema.nullable(),
  executedAt: TimestampSchema.nullable(),
})
export type MergeApproval = z.infer<typeof MergeApprovalSchema>

export interface MergeResult {
  mergeApprovalId: string
  mergeCommitSha: string
  mode: MergeMode
  targetBranch: string
  worktreePath: string | null
}
