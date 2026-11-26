import { describe, expect, it } from 'vitest'
import {
  CreatePlanRequestSchema,
  CreatePlanResultSchema,
  MAX_GOAL_LENGTH,
  PLAN_ARTIFACT_VERSION,
  type PlanArtifact,
} from '../../../src/shared/domain'

const planArtifact: PlanArtifact = {
  version: PLAN_ARTIFACT_VERSION,
  workflowId: 'wf-1',
  goal: 'Ship the feature',
  createdAt: Date.now(),
  planningMetadata: null,
  tasks: [
    {
      id: 'task-1',
      title: 'Implement foundation',
      objective: 'Add durable contracts',
      description: 'Add schemas and repositories',
      taskType: 'coding',
      dependencies: [],
      priority: 1,
      suggestedRole: 'backend',
      fileOwnership: ['electron/**'],
      expectedOutput: 'Working contracts',
      acceptanceCriteria: ['Tests pass'],
    },
  ],
  validation: {
    valid: true,
    issues: [],
  },
}

describe('planning contracts', () => {
  it('accepts and trims a bounded renderer goal', () => {
    expect(CreatePlanRequestSchema.parse({ goal: '  Ship the feature  ' })).toEqual({ goal: 'Ship the feature' })
    expect(CreatePlanRequestSchema.safeParse({ goal: 'g'.repeat(MAX_GOAL_LENGTH) }).success).toBe(true)
  })

  it('rejects empty, oversized, and non-string goals', () => {
    expect(CreatePlanRequestSchema.safeParse({ goal: '' }).success).toBe(false)
    expect(CreatePlanRequestSchema.safeParse({ goal: '   ' }).success).toBe(false)
    expect(CreatePlanRequestSchema.safeParse({ goal: 'g'.repeat(MAX_GOAL_LENGTH + 1) }).success).toBe(false)
    expect(CreatePlanRequestSchema.safeParse({ goal: 42 }).success).toBe(false)
  })

  it('rejects security-sensitive configuration in the renderer request', () => {
    expect(
      CreatePlanRequestSchema.safeParse({
        goal: 'Ship the feature',
        projectPath: 'C:/repo/private',
        providerId: 'opencode',
        modelId: 'opencode/big-pickle',
        workflowId: 'wf-attacker',
      }).success
    ).toBe(false)
  })

  it('validates a planning result against the existing plan artifact contract', () => {
    const result = {
      workflowId: 'wf-1',
      planArtifactId: 'art-1',
      taskIds: ['task-1'],
      plan: planArtifact,
    }
    expect(CreatePlanResultSchema.parse(result)).toEqual(result)
  })

  it('rejects malformed planning results and unknown result fields', () => {
    const result = {
      workflowId: 'wf-1',
      planArtifactId: 'art-1',
      taskIds: ['task-1'],
      plan: planArtifact,
    }
    expect(CreatePlanResultSchema.safeParse({ ...result, taskIds: [] }).success).toBe(false)
    expect(CreatePlanResultSchema.safeParse({ ...result, plannedBy: 'renderer' }).success).toBe(false)
    expect(CreatePlanResultSchema.safeParse({ ...result, plan: { ...planArtifact, version: 2 } }).success).toBe(false)
  })
})
