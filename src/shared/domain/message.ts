import { z } from 'zod'
import { AgentIdSchema, MessageIdSchema, TaskIdSchema, TimestampSchema, WorkflowIdSchema } from './ids'

export const MessageTypeSchema = z.enum([
  'question',
  'answer',
  'handoff',
  'blocker',
  'status',
  'artifact',
  'clarification',
])

export type MessageType = z.infer<typeof MessageTypeSchema>

export const AgentMessageSchema = z.object({
  id: MessageIdSchema,
  workflowId: WorkflowIdSchema,
  senderId: z.string().min(1),
  receiverId: z.string().min(1).nullable(),
  type: MessageTypeSchema,
  taskId: TaskIdSchema.nullable(),
  content: z.string(),
  correlationId: z.string().min(1).nullable(),
  createdAt: TimestampSchema,
})

export type AgentMessage = z.infer<typeof AgentMessageSchema>

export interface CreateMessageInput {
  id?: string
  workflowId: string
  senderId: string
  receiverId?: string | null
  type: MessageType
  taskId?: string | null
  content: string
  correlationId?: string | null
}

/** Worker tool arguments; sender/workflow/task identity is always derived from the main-process session ticket. */
export const SendAgentMessageToolArgsSchema = z.object({
  receiverId: AgentIdSchema.nullable().optional(),
  type: MessageTypeSchema,
  content: z.string().trim().min(1).max(8_000),
  correlationId: z.string().min(1).max(128).nullable().optional(),
}).strict()
export type SendAgentMessageToolArgs = z.infer<typeof SendAgentMessageToolArgsSchema>

/** A cursor pages only through the authenticated worker's own inbox. */
export const ReadAgentMessagesToolArgsSchema = z.object({ cursor: z.number().int().nonnegative().optional() }).strict()

export const ListAgentMessagesRequestSchema = z.object({
  workflowId: WorkflowIdSchema,
  taskId: TaskIdSchema.optional(),
}).strict()
export type ListAgentMessagesRequest = z.infer<typeof ListAgentMessagesRequestSchema>

/** A bounded, newest-first history page; beforeCursor is an opaque SQLite rowid cursor. */
export const ListAgentMessagePageRequestSchema = z.object({
  workflowId: WorkflowIdSchema,
  beforeCursor: z.number().safe().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()
export type ListAgentMessagePageRequest = z.infer<typeof ListAgentMessagePageRequestSchema>

export const AgentMessagePageSchema = z.object({
  messages: z.array(AgentMessageSchema),
  nextCursor: z.number().safe().nonnegative().nullable(),
  hasMore: z.boolean(),
})
export type AgentMessagePage = z.infer<typeof AgentMessagePageSchema>
