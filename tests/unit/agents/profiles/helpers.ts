import { expect } from 'vitest'
import type { AgentProfileDefinition, AssignmentEvent, Task, TaskType } from '../../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../../src/shared/errors'
import type { ForgeContext } from '../../../../electron/context'
import { AgentProfileService } from '../../../../electron/agents/profiles/agent-profile-service'
import { AssignmentService, type SuggestedRoleResolver } from '../../../../electron/agents/profiles/assignment-service'

export function definition(overrides: Partial<AgentProfileDefinition> = {}): AgentProfileDefinition {
  return {
    name: 'Payments Backend',
    role: 'backend',
    specialization: 'Payment service APIs and IPC handlers',
    systemInstructions: 'Implement payment services carefully.',
    skills: ['payments', 'ipc', 'electron'],
    model: null,
    toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file'],
    filesystem: { writableGlobs: ['electron/**'], readOnly: false },
    budgets: { tokenBudget: 200_000, timeoutMs: 900_000, maxRetries: 2 },
    maxConcurrentInstances: 2,
    ...overrides,
  }
}

export function expectForgeError(fn: () => unknown, code: string): ForgeErrorImpl {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ForgeErrorImpl)
  expect((caught as ForgeErrorImpl).code).toBe(code)
  return caught as ForgeErrorImpl
}

export interface Harness {
  context: ForgeContext
  profiles: AgentProfileService
  assignments: AssignmentService
  events: AssignmentEvent[]
  roles: Map<string, string>
  clock: { value: number }
  workflowId: string
  task(objective: string, options?: { taskType?: TaskType; fileOwnership?: string[]; role?: string; description?: string }): Task
}

export function harness(context: ForgeContext, options: { workflowStatus?: 'awaiting_approval' | 'executing' | 'paused' | 'planning' } = {}): Harness {
  const events: AssignmentEvent[] = []
  const roles = new Map<string, string>()
  const clock = { value: 1_700_000_000_000 }
  const now = () => (clock.value += 1)
  const resolver: SuggestedRoleResolver = (task) => roles.get(task.id) ?? null
  const profiles = new AgentProfileService({
    database: context.database,
    repositories: context.repositories,
    onEvent: (event) => events.push(event),
    now,
  })
  const assignments = new AssignmentService({
    database: context.database,
    repositories: context.repositories,
    suggestedRoles: resolver,
    onEvent: (event) => events.push(event),
    now,
  })
  const project = context.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
  const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'Ship it' })
  context.repositories.workflows.update(workflow.id, { status: options.workflowStatus ?? 'awaiting_approval' })
  return {
    context,
    profiles,
    assignments,
    events,
    roles,
    clock,
    workflowId: workflow.id,
    task(objective, taskOptions = {}) {
      const task = context.repositories.tasks.create({
        workflowId: workflow.id,
        objective,
        description: taskOptions.description ?? '',
        taskType: taskOptions.taskType ?? 'coding',
        fileOwnership: taskOptions.fileOwnership ?? [],
      })
      if (taskOptions.role) roles.set(task.id, taskOptions.role)
      return task
    },
  }
}
