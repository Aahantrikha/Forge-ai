import { z } from 'zod'
import { AgentIdSchema, IdSchema, TaskIdSchema, TimestampSchema, WorkflowIdSchema } from './ids'

export const WorktreeStatusSchema = z.enum(['active', 'modified', 'dirty', 'removing', 'removed', 'error'])
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>

export const WorktreeGitStateSchema = z.enum(['clean', 'modified', 'untracked', 'conflicted', 'unknown'])
export type WorktreeGitState = z.infer<typeof WorktreeGitStateSchema>

export const WorktreeSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema.nullable(),
  agentId: AgentIdSchema.nullable(),
  taskId: TaskIdSchema.nullable(),
  sourceRepository: z.string().min(1),
  path: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  status: WorktreeStatusSchema,
  gitState: WorktreeGitStateSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  removedAt: TimestampSchema.nullable(),
})

export type Worktree = z.infer<typeof WorktreeSchema>

export interface CreateWorktreeInput {
  workflowId?: string | null
  agentId?: string | null
  taskId?: string | null
  sourceRepository: string
  branch?: string
  baseRef?: string
}

export interface WorktreeFileChange {
  path: string
  status: string
}

export interface WorktreeInspection {
  worktreeId: string
  branch: string
  head: string
  gitState: WorktreeGitState
  modified: WorktreeFileChange[]
  untracked: WorktreeFileChange[]
  conflicted: WorktreeFileChange[]
  hasChanges: boolean
}

export interface WorktreeDiff {
  worktreeId: string
  branch: string
  diff: string
  files: WorktreeFileChange[]
}

export interface CleanupWorktreeInput {
  force?: boolean
  approvalId?: string
}
