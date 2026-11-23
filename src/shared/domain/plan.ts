import { z } from 'zod'
import { AgentRoleSchema } from './agent'
import { TimestampSchema, WorkflowIdSchema } from './ids'
import { ExecutionLimitsSchema, TaskTypeSchema } from './task'

export const PLAN_ARTIFACT_VERSION = 1

/**
 * A versioned, persisted description of a proposed workflow. It is data only:
 * no planner or dispatcher consumes it in M5.1.
 */
export const ProposedTaskSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    objective: z.string().min(1),
    description: z.string(),
    taskType: TaskTypeSchema,
    dependencies: z.array(z.string().min(1)),
    priority: z.number().int(),
    suggestedRole: AgentRoleSchema,
    fileOwnership: z.array(z.string()),
    expectedOutput: z.string(),
    acceptanceCriteria: z.array(z.string()),
    executionLimits: ExecutionLimitsSchema.partial().optional(),
  })
  .strict()

export type ProposedTask = z.infer<typeof ProposedTaskSchema>

export const PlanValidationSchema = z
  .object({
    valid: z.boolean(),
    issues: z.array(z.string()),
    validatedAt: TimestampSchema.optional(),
  })
  .strict()

export const PlanArtifactSchema = z
  .object({
    version: z.literal(PLAN_ARTIFACT_VERSION),
    workflowId: WorkflowIdSchema,
    goal: z.string().min(1),
    createdAt: TimestampSchema,
    planningMetadata: z.record(z.string(), z.unknown()).nullable(),
    tasks: z.array(ProposedTaskSchema).min(1),
    validation: PlanValidationSchema,
  })
  .strict()

export type PlanArtifact = z.infer<typeof PlanArtifactSchema>
