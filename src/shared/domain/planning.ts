import { z } from 'zod'
import { ArtifactIdSchema, TaskIdSchema, WorkflowIdSchema } from './ids'
import { PlanArtifactSchema } from './plan'

/** Renderer-facing planning intent. All execution/security configuration stays in main. */
export const MAX_GOAL_LENGTH = 2_000

export const MAX_PLAN_FAILURE_REASON_LENGTH = 2_000
export const MAX_PLAN_FAILURE_ISSUE_LENGTH = 1_000
export const MAX_PLAN_FAILURE_ISSUES = 50

export const CreatePlanRequestSchema = z
  .object({
    goal: z.string().trim().min(1).max(MAX_GOAL_LENGTH),
  })
  .strict()

export type CreatePlanRequest = z.infer<typeof CreatePlanRequestSchema>

export const CreatePlanResultSchema = z
  .object({
    workflowId: WorkflowIdSchema,
    planArtifactId: ArtifactIdSchema,
    taskIds: z.array(TaskIdSchema).min(1),
    plan: PlanArtifactSchema,
  })
  .strict()

export type CreatePlanResult = z.infer<typeof CreatePlanResultSchema>
