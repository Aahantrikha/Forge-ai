import { describe, expect, it } from 'vitest'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import {
  DEFAULT_PLANNING_CONFIG,
  PlanningConfigSchema,
  parsePlanningConfig,
} from '../../../electron/planning/planning-config'

describe('planning configuration', () => {
  it('exposes strict, bounded default limits', () => {
    expect(DEFAULT_PLANNING_CONFIG).toEqual({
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
    expect(PlanningConfigSchema.safeParse(DEFAULT_PLANNING_CONFIG).success).toBe(true)
  })

  it('rejects zero, fractional, and over-ceiling limits', () => {
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxTasksPerPlan: 0 }).success).toBe(false)
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxPlannerAttempts: 1.5 }).success).toBe(false)
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxTasksPerPlan: 101 }).success).toBe(false)
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxOutputBytes: 1_048_577 }).success).toBe(false)
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxDependenciesPerTask: 101 }).success).toBe(false)
    expect(
      PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxAcceptanceCriteriaPerTask: 101 }).success
    ).toBe(false)
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, maxContextTotalBytes: 1_048_577 }).success).toBe(
      false
    )
  })

  it('rejects unknown configuration keys', () => {
    expect(PlanningConfigSchema.safeParse({ ...DEFAULT_PLANNING_CONFIG, providerId: 'opencode' }).success).toBe(false)
  })

  it('throws a typed ForgeError for invalid configuration', () => {
    let code: string | undefined
    try {
      parsePlanningConfig({ ...DEFAULT_PLANNING_CONFIG, maxPlannerAttempts: 11 })
    } catch (error) {
      code = error instanceof ForgeErrorImpl ? error.code : undefined
    }
    expect(code).toBe('INVALID_ARGUMENT')
  })
})
