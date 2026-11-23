import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { withTempContext } from '../../helpers'

function plan(workflowId: string, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    workflowId,
    goal: 'Ship the feature',
    createdAt: Date.now(),
    planningMetadata: { source: 'test' },
    tasks: [
      {
        id: 'task-a',
        title: 'Implement foundation',
        objective: 'Add the durable contracts',
        description: 'Add schemas and repositories',
        taskType: 'coding',
        dependencies: [],
        priority: 1,
        suggestedRole: 'backend',
        fileOwnership: ['electron/**'],
        expectedOutput: 'Working contracts',
        acceptanceCriteria: ['Tests pass'],
      },
      {
        id: 'task-b',
        title: 'Validate foundation',
        objective: 'Verify the contracts',
        description: 'Add focused tests',
        taskType: 'testing',
        dependencies: ['task-a'],
        priority: 0,
        suggestedRole: 'qa',
        fileOwnership: ['tests/**'],
        expectedOutput: 'Test evidence',
        acceptanceCriteria: ['All tests pass'],
      },
    ],
    validation: { valid: false, issues: [] },
    ...overrides,
  }
}

describe('PlanArtifactService', () => {
  it('validates, persists, associates, and reloads a versioned plan artifact', () => {
    withTempContext((context) => {
      const project = context.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
      const workflow = context.repositories.workflows.create({
        projectId: project.id,
        objective: 'Ship the feature',
      })
      const events: string[] = []
      context.events.on('*', (event) => events.push(event.type))

      const saved = context.planArtifacts.save(plan(workflow.id))

      expect(saved.plan.validation).toMatchObject({ valid: true, issues: [] })
      expect(saved.artifact).toMatchObject({
        kind: 'plan',
        workflowId: workflow.id,
        checksum: expect.any(String),
        sizeBytes: expect.any(Number),
      })
      expect(fs.existsSync(saved.artifact.filePath)).toBe(true)
      expect(context.repositories.workflows.getById(workflow.id)?.planArtifactId).toBe(saved.artifact.id)
      expect(events).toContain('workflow:plan_validated')
      expect(events).toContain('workflow:plan_created')
      expect(context.planArtifacts.load(saved.artifact.id).tasks).toHaveLength(2)
    })
  })

  it('rejects an invalid plan before writing an artifact or updating the workflow', () => {
    withTempContext((context) => {
      const project = context.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
      const workflow = context.repositories.workflows.create({
        projectId: project.id,
        objective: 'Ship the feature',
      })
      const cyclic = plan(workflow.id, {
        tasks: [
          {
            ...plan(workflow.id).tasks[0],
            id: 'task-a',
            dependencies: ['task-b'],
          },
          {
            ...plan(workflow.id).tasks[1],
            id: 'task-b',
            dependencies: ['task-a'],
          },
        ],
      })

      let code: string | undefined
      try {
        context.planArtifacts.save(cyclic)
      } catch (error) {
        code = error instanceof ForgeErrorImpl ? error.code : undefined
      }

      expect(code).toBe('INVALID_ARGUMENT')
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.workflows.getById(workflow.id)?.planArtifactId).toBeNull()
    })
  })
})
