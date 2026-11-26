import { z } from 'zod'
import { PROJECT_CONTEXT_SCHEMA_LIMITS } from '../../src/shared/domain/project-context'
import { ForgeErrorImpl } from '../../src/shared/errors'

/**
 * Main-process-owned planning limits. These values are never accepted from the
 * renderer, model output, or persisted plan artifacts.
 */
export const PlanningConfigSchema = z
  .object({
    maxTasksPerPlan: z.number().int().min(1).max(100),
    maxPlannerAttempts: z.number().int().min(1).max(10),
    maxOutputBytes: z.number().int().min(1).max(1_048_576),

    maxTaskIdLength: z.number().int().min(1).max(256),
    maxTaskTitleLength: z.number().int().min(1).max(500),
    maxTaskObjectiveLength: z.number().int().min(1).max(4_000),
    maxTaskDescriptionLength: z.number().int().min(1).max(20_000),
    maxTaskExpectedOutputLength: z.number().int().min(1).max(8_000),
    maxTaskPriorityMagnitude: z.number().int().min(0).max(1_000),

    maxDependenciesPerTask: z.number().int().min(0).max(100),
    maxDependencyIdLength: z.number().int().min(1).max(256),
    maxAcceptanceCriteriaPerTask: z.number().int().min(1).max(100),
    maxAcceptanceCriterionLength: z.number().int().min(1).max(4_000),
    maxFileOwnershipPatternsPerTask: z.number().int().min(0).max(100),
    maxFileOwnershipPatternLength: z.number().int().min(1).max(1_000),

    maxContextDepth: z.number().int().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxDepth),
    maxContextFiles: z.number().int().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxManifestFiles),
    maxContextExcerptFiles: z.number().int().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptFiles),
    maxContextExcerptBytes: z.number().int().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptBytes),
    maxContextTotalBytes: z.number().int().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxTotalBytes),
  })
  .strict()

export type PlanningConfig = z.infer<typeof PlanningConfigSchema>

export function parsePlanningConfig(input: unknown): PlanningConfig {
  const result = PlanningConfigSchema.safeParse(input)
  if (!result.success) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Invalid planning configuration.', {
      issues: result.error.issues,
    })
  }
  return result.data
}

export const DEFAULT_PLANNING_CONFIG: PlanningConfig = Object.freeze(
  parsePlanningConfig({
    maxTasksPerPlan: 50,
    maxPlannerAttempts: 3,
    maxOutputBytes: 256 * 1024,

    maxTaskIdLength: 128,
    maxTaskTitleLength: 200,
    maxTaskObjectiveLength: 2_000,
    maxTaskDescriptionLength: 8_000,
    maxTaskExpectedOutputLength: 4_000,
    maxTaskPriorityMagnitude: 100,

    maxDependenciesPerTask: 25,
    maxDependencyIdLength: 128,
    maxAcceptanceCriteriaPerTask: 20,
    maxAcceptanceCriterionLength: 1_000,
    maxFileOwnershipPatternsPerTask: 50,
    maxFileOwnershipPatternLength: 500,

    maxContextDepth: 6,
    maxContextFiles: 1_000,
    maxContextExcerptFiles: 12,
    maxContextExcerptBytes: 16 * 1024,
    maxContextTotalBytes: 64 * 1024,
  })
)
