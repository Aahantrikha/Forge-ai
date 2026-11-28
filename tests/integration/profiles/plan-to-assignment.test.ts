import { describe, expect, it } from 'vitest'
import { AgentProfileService } from '../../../electron/agents/profiles/agent-profile-service'
import {
  AssignmentService,
  createAssignmentLookup,
  createPlanSuggestedRoleResolver,
} from '../../../electron/agents/profiles/assignment-service'
import type { AssignmentEvent } from '../../../src/shared/domain'
import { withTempContext } from '../../helpers'

function plan(workflowId: string) {
  return {
    version: 1,
    workflowId,
    goal: 'Ship payments',
    createdAt: 1_700_000_000_000,
    planningMetadata: null,
    tasks: [
      {
        id: 'task-api',
        title: 'API',
        objective: 'Implement the payments IPC handler',
        description: 'Electron main-process service',
        taskType: 'coding',
        dependencies: [],
        priority: 2,
        suggestedRole: 'backend',
        fileOwnership: ['electron/payments/**'],
        expectedOutput: 'Handler',
        acceptanceCriteria: ['Handler validates input'],
      },
      {
        id: 'task-tests',
        title: 'Tests',
        objective: 'Test the payments handler',
        description: 'Vitest coverage',
        taskType: 'testing',
        dependencies: ['task-api'],
        priority: 1,
        suggestedRole: 'qa',
        fileOwnership: ['tests/payments/**'],
        expectedOutput: 'Tests',
        acceptanceCriteria: ['Tests pass'],
      },
      {
        id: 'task-ui',
        title: 'UI',
        objective: 'Build the payments screen',
        description: 'React view',
        taskType: 'coding',
        dependencies: [],
        priority: 0,
        suggestedRole: 'frontend',
        fileOwnership: ['src/views/payments/**'],
        expectedOutput: 'Screen',
        acceptanceCriteria: ['Renders'],
      },
    ],
    validation: { valid: true, issues: [] },
  }
}

describe('plan → profiles → assignments (integration)', () => {
  it('auto-assigns from a real materialized plan within policy and records the planner role separately', () => {
    withTempContext((context) => {
      const project = context.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
      const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'Ship payments' })
      context.planMaterializer.materialize({ plan: plan(workflow.id), trustedWorkflowId: workflow.id, requestedBy: 'main' })
      expect(context.repositories.workflows.getById(workflow.id)?.status).toBe('awaiting_approval')

      const events: AssignmentEvent[] = []
      const profiles = new AgentProfileService({
        database: context.database,
        repositories: context.repositories,
        onEvent: (event) => events.push(event),
      })
      profiles.seedBuiltIns()
      const assignments = new AssignmentService({
        database: context.database,
        repositories: context.repositories,
        suggestedRoles: createPlanSuggestedRoleResolver(context.repositories, context.planArtifacts),
        onEvent: (event) => events.push(event),
      })

      // The user manually picks a custom frontend profile for the UI task first.
      const custom = profiles.duplicate('builtin:frontend', { name: 'Design-system Frontend' })
      const manual = assignments.assignManual('task-ui', custom.id)
      expect(manual.suggestedRole).toBe('frontend')

      // Suggestions for the API task rank the matching built-in first.
      expect(assignments.suggest('task-api')[0].profileId).toBe('builtin:backend')

      assignments.setPolicy(workflow.id, {
        mode: 'automatic',
        allowedProfileIds: ['builtin:backend', 'builtin:qa', 'builtin:frontend'],
        requireRoleMatch: true,
        maxAutoAssignmentsPerProfile: 3,
      })
      const result = assignments.autoAssign(workflow.id)

      expect(result.assigned.map((entry) => [entry.taskId, entry.profileId, entry.suggestedRole])).toEqual([
        ['task-api', 'builtin:backend', 'backend'],
        ['task-tests', 'builtin:qa', 'qa'],
      ])
      expect(result.skipped.map((entry) => entry.taskId)).toEqual(['task-ui'])
      expect(assignments.getActiveAssignment('task-ui')?.id).toBe(manual.id)

      // Assignment never touches the task's agent binding or status.
      for (const id of ['task-api', 'task-tests', 'task-ui']) {
        expect(context.repositories.tasks.getById(id)).toMatchObject({ status: 'pending', assignedAgentId: null })
      }

      const lookup = createAssignmentLookup(context.repositories.taskAssignments)
      expect(lookup.getActiveAssignment('task-api')).toMatchObject({
        profileId: 'builtin:backend',
        profileVersion: 1,
        maxConcurrentInstances: 1,
        budgets: { tokenBudget: 100_000, timeoutMs: 600_000, maxRetries: 2 },
      })

      expect(events.filter((event) => event.type === 'assignment:created')).toHaveLength(3)
      expect(assignments.listAssignments(workflow.id)).toHaveLength(3)
    })
  })
})
