import { z } from 'zod'
import { ForgeErrorImpl } from '../errors'
import { AgentIdSchema, IdSchema, TaskIdSchema, WorkflowIdSchema, TimestampSchema } from './ids'
import {
  MAX_PLAN_FAILURE_ISSUE_LENGTH,
  MAX_PLAN_FAILURE_ISSUES,
  MAX_PLAN_FAILURE_REASON_LENGTH,
} from './planning'
import { TaskStatusSchema } from './task'
import { WorkflowStatusSchema } from './workflow'
import { MessageTypeSchema } from './message'

export const EventTypeSchema = z.enum([
  'workflow:created',
  'workflow:updated',
  'workflow:plan_created',
  'workflow:plan_validated',
  'workflow:plan_failed',
  'workflow:plan_approved',
  'workflow:started',
  'workflow:paused',
  'workflow:resumed',
  'workflow:cancelled',
  'workflow:completed',
  'workflow:failed',
  'agent:created',
  'agent:started',
  'agent:updated',
  'agent:completed',
  'agent:failed',
  'task:created',
  'task:updated',
  'task:ready',
  'task:blocked',
  'task:assigned',
  'task:started',
  'task:awaiting_approval',
  'task:completed',
  'task:failed',
  'task:cancelled',
  'checkpoint:created',
  'message:received',
  'artifact:created',
  'approval:required',
  'approval:completed',
  'worktree:created',
  'worktree:modified',
  'worktree:cleanup_requested',
  'worktree:cleanup_completed',
  'execution:queued',
  'execution:started',
  'execution:output',
  'command:started',
  'command:completed',
  'execution:completed',
  'execution:failed',
  'execution:cancelled',
  'execution:timed_out',
  'model:session-created',
  'model:usage',
  'model:error',
  'security:tool_rejected',
  'security:attribution_failed',
  'security:mediator_failure',
  'security:profile_violation',
  /** Main-owned side-effect tool audit; never contains content or command arguments. */
  'agent:tool_audit',
  // M5.2-H: Agent Profile / task assignment audit events (mapped from AssignmentEvent).
  'assignment:created',
  'assignment:revoked',
  'assignment:policy_updated',
  'profile:version_created',
  'profile:status_changed',
  // Task W: pipeline wiring (dispatch attempts, verification, integration, merge).
  'task:attempt_started',
  'task:attempt_finished',
  'verification:completed',
  'integration:completed',
  'integration:blocked',
  'merge:completed',
  /** Worker (task agent) provider activity, bounded + redacted. Ephemeral: never persisted. */
  'agent:activity',
])

export type EventType = z.infer<typeof EventTypeSchema>

export const ForgeEventSchema = z.object({
  eventId: z.string().min(1),
  workflowId: WorkflowIdSchema.nullable(),
  agentId: AgentIdSchema.nullable(),
  taskId: TaskIdSchema.nullable(),
  type: EventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  correlationId: z.string().min(1).optional(),
  causationId: z.string().min(1).optional(),
  sequence: z.number().int().nonnegative(),
  occurredAt: TimestampSchema,
})

export type ForgeEvent = z.infer<typeof ForgeEventSchema>

export interface EventDraft {
  eventId?: string
  workflowId?: string | null
  agentId?: string | null
  taskId?: string | null
  type: EventType
  payload?: Record<string, unknown>
  correlationId?: string
  causationId?: string
  occurredAt?: number
}

const OrchestrationEventPayloadSchemas = {
  'workflow:created': z.object({ objective: z.string().min(1) }).passthrough(),
  'workflow:updated': z.object({ status: WorkflowStatusSchema }).passthrough(),
  'workflow:plan_created': z.object({ artifactId: IdSchema, version: z.number().int().positive() }).passthrough(),
  'workflow:plan_validated': z.object({ artifactId: IdSchema, valid: z.boolean() }).passthrough(),
  'workflow:plan_failed': z
    .object({
      reason: z.string().min(1).max(MAX_PLAN_FAILURE_REASON_LENGTH),
      attempts: z.number().int().nonnegative().optional(),
      issues: z
        .array(z.string().min(1).max(MAX_PLAN_FAILURE_ISSUE_LENGTH))
        .max(MAX_PLAN_FAILURE_ISSUES)
        .optional(),
    })
    .passthrough(),
  'workflow:plan_approved': z.object({ artifactId: IdSchema, decidedBy: z.string().min(1) }).passthrough(),
  'workflow:started': z.object({}).passthrough(),
  'workflow:paused': z.object({ reason: z.string().min(1), pausedAt: TimestampSchema }).passthrough(),
  'workflow:resumed': z.object({}).passthrough(),
  'workflow:cancelled': z.object({ reason: z.string().min(1) }).passthrough(),
  'workflow:completed': z.object({}).passthrough(),
  'workflow:failed': z.object({ reason: z.string().min(1) }).passthrough(),
  'task:created': z.object({ taskId: TaskIdSchema, objective: z.string().min(1).optional() }).passthrough(),
  'task:updated': z.object({ taskId: TaskIdSchema, status: TaskStatusSchema }).passthrough(),
  'task:ready': z.object({ taskId: TaskIdSchema }).passthrough(),
  'task:blocked': z.object({ taskId: TaskIdSchema, reason: z.string().min(1) }).passthrough(),
  'task:assigned': z.object({ taskId: TaskIdSchema, agentId: AgentIdSchema }).passthrough(),
  'task:started': z.object({ taskId: TaskIdSchema }).passthrough(),
  'task:awaiting_approval': z.object({ taskId: TaskIdSchema, approvalId: IdSchema }).passthrough(),
  'task:completed': z.object({ taskId: TaskIdSchema }).passthrough(),
  'task:failed': z.object({ taskId: TaskIdSchema, reason: z.string().min(1) }).passthrough(),
  'task:cancelled': z.object({ taskId: TaskIdSchema }).passthrough(),
  'checkpoint:created': z.object({ checkpointId: IdSchema, reason: z.string().min(1) }).passthrough(),
  'message:received': z.object({
    messageId: IdSchema,
    senderId: AgentIdSchema,
    receiverId: AgentIdSchema.nullable(),
    type: MessageTypeSchema,
  }).strict(),
  'assignment:created': z
    .object({
      assignmentId: IdSchema,
      taskId: TaskIdSchema,
      profileId: IdSchema,
      profileVersion: z.number().int().positive(),
      mode: z.enum(['manual', 'assisted', 'automatic']),
      source: z.enum(['user', 'ai_suggestion_accepted', 'policy']),
      snapshotHash: z.string().regex(/^[0-9a-f]{64}$/),
      supersededAssignmentId: IdSchema.nullable(),
    })
    .strict(),
  'assignment:revoked': z
    .object({ assignmentId: IdSchema, taskId: TaskIdSchema, reason: z.string().min(1).max(500) })
    .strict(),
  'assignment:policy_updated': z
    .object({
      scope: z.enum(['workflow', 'global']),
      actor: z.string().min(1).max(128),
      policy: z
        .object({
          mode: z.enum(['manual', 'assisted', 'automatic']),
          allowedProfileIds: z.array(IdSchema).max(200),
          requireRoleMatch: z.boolean(),
          maxAutoAssignmentsPerProfile: z.number().int().positive(),
        })
        .strict(),
    })
    .strict(),
  'profile:version_created': z
    .object({
      profileId: IdSchema,
      version: z.number().int().positive(),
      definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
      builtIn: z.boolean(),
    })
    .strict(),
  'profile:status_changed': z.object({ profileId: IdSchema, status: z.enum(['active', 'archived']) }).strict(),
  'agent:tool_audit': z.object({
    callId: IdSchema,
    tool: z.enum(['write_file', 'edit_file', 'run_command']),
    status: z.enum(['started', 'completed', 'failed']),
    path: z.string().max(1_024).nullable(),
    commandLabel: z.literal('node check.cjs').nullable().optional(),
    approvalId: IdSchema.nullable().optional(),
    failureCode: z.string().max(64).nullable().optional(),
  }).strict(),
} as const

export type OrchestrationEventType = keyof typeof OrchestrationEventPayloadSchemas
export type EventPayloadFor<T extends EventType> = T extends OrchestrationEventType
  ? z.infer<(typeof OrchestrationEventPayloadSchemas)[T]>
  : Record<string, unknown>

export interface TypedEventDraft<T extends EventType> extends Omit<EventDraft, 'type' | 'payload'> {
  type: T
  payload: EventPayloadFor<T>
}

/** Validates orchestration payloads at the single shared event boundary. */
export function validateEventPayload(type: EventType, payload: Record<string, unknown>): Record<string, unknown> {
  const schema = OrchestrationEventPayloadSchemas[type as OrchestrationEventType]
  if (!schema) return ForgeEventSchema.shape.payload.parse(payload)
  const result = schema.safeParse(payload)
  if (!result.success) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', `Invalid payload for event "${type}".`, {
      type,
      issues: result.error.issues,
    })
  }
  return result.data as Record<string, unknown>
}
