import { z } from 'zod'
import {
  AgentIdSchema,
  ApprovalIdSchema,
  ArtifactIdSchema,
  IdSchema,
  ModelSessionIdSchema,
  TaskIdSchema,
  TimestampSchema,
  WorkflowIdSchema,
} from './ids'

export const ModelSessionStatusSchema = z.enum(['active', 'closed', 'error'])
export type ModelSessionStatus = z.infer<typeof ModelSessionStatusSchema>

export const ModelSessionSchema = z.object({
  id: ModelSessionIdSchema,
  workflowId: WorkflowIdSchema.nullable(),
  agentId: AgentIdSchema.nullable(),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  providerSessionId: z.string().nullable(),
  status: ModelSessionStatusSchema,
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  costEstimate: z.number().nullable(),
  createdAt: TimestampSchema,
  closedAt: TimestampSchema.nullable(),
})

export type ModelSession = z.infer<typeof ModelSessionSchema>

export const ExecutionStatusSchema = z.enum([
  'created',
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])
export type ExecutionStatus = z.infer<typeof ExecutionStatusSchema>

export const ExecutionKindSchema = z.enum(['command', 'test', 'tool', 'git'])
export type ExecutionKind = z.infer<typeof ExecutionKindSchema>

const SafeArgumentSchema = z.string().min(0).max(4096).refine((value) => !value.includes('\0'), 'Argument contains a null byte')

export const StructuredCommandSchema = z.object({
  executable: z
    .string()
    .min(1)
    .max(260)
    .refine((value) => !value.includes('\0'), 'Executable contains a null byte'),
  args: z.array(SafeArgumentSchema).max(64),
  cwd: z.string().min(1),
  env: z.record(z.string(), z.string()).optional(),
})

export type StructuredCommand = z.infer<typeof StructuredCommandSchema>

export interface ExecutionOutput {
  executionId: string
  stream: 'stdout' | 'stderr'
  chunk: string
  sequence: number
}

export interface StartExecutionRequest {
  workflowId: string
  taskId?: string | null
  agentId?: string | null
  worktreeId?: string | null
  kind: ExecutionKind
  command: StructuredCommand
  tool: 'execute_command' | 'run_tests'
  timeoutMs?: number
  approvalId?: string
}

export interface ExecutionJobView {
  id: string
  status: ExecutionStatus
  exitCode: number | null
  stdout: string
  stderr: string
  startedAt: number | null
  finishedAt: number | null
  error?: string
  worktreeId: string | null
}

export const ExecutionRecordSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema,
  taskId: TaskIdSchema.nullable(),
  agentId: AgentIdSchema.nullable(),
  worktreeId: IdSchema.nullable().optional(),
  approvalId: ApprovalIdSchema.nullable().optional(),
  kind: ExecutionKindSchema,
  command: z.string(),
  submittedCommand: z.string().nullable(),
  workingDirectory: z.string(),
  status: ExecutionStatusSchema,
  exitCode: z.number().int().nullable(),
  outputRef: ArtifactIdSchema.nullable(),
  timeoutMs: z.number().int().positive(),
  startedAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
})

export type ExecutionRecord = z.infer<typeof ExecutionRecordSchema>

export const CheckpointSchema = z.object({
  id: IdSchema,
  workflowId: WorkflowIdSchema,
  reason: z.string().min(1),
  stateSnapshot: z.record(z.string(), z.unknown()),
  baseCommit: z.string().nullable(),
  restoredAt: TimestampSchema.nullable(),
  restoreCount: z.number().int().nonnegative(),
  createdAt: TimestampSchema,
})

export type Checkpoint = z.infer<typeof CheckpointSchema>
