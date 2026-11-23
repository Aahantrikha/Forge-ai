import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SpawnAgentRequest, TaskStatus } from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { AgentFactory } from '../../../electron/agents/agent-factory'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { FakeProviderAdapter } from '../models/fake-provider'

async function withFactory<T>(fn: (value: {
  factory: AgentFactory
  gateway: ModelGateway
  context: ReturnType<typeof createForgeContext>
  workflowId: string
  otherWorkflowId: string
  dir: string
}) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-m5-task-binding-'))
  const context = createForgeContext(dir)
  const project = context.repositories.projects.upsert({ id: 'project-1', name: 'Test', path: dir })
  const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'Test' })
  const other = context.repositories.workflows.create({ projectId: project.id, objective: 'Other' })
  const providers = new ProviderRegistry()
  const gateway = new ModelGateway(
    providers,
    context.repositories.modelSessions,
    context.events,
    context.logger,
    { maxAttempts: 1 }
  )
  providers.register(new FakeProviderAdapter('fake', (event) => gateway.ingestProviderEvent(event)))
  const factory = new AgentFactory(context.repositories, gateway, context.events, context.logger)
  try {
    return await fn({ factory, gateway, context, workflowId: workflow.id, otherWorkflowId: other.id, dir })
  } finally {
    await gateway.dispose()
    disposeForgeContext(context)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function spawnRequest(workflowId: string, dir: string, taskId?: string): SpawnAgentRequest {
  return {
    workflowId,
    role: 'research',
    objective: 'Inspect',
    workingDirectory: dir,
    ...(taskId ? { taskId } : {}),
    modelConfig: { providerId: 'fake', modelId: 'fake/free-model' },
  }
}

async function errorCode(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
    return undefined
  } catch (error) {
    return error instanceof ForgeErrorImpl ? error.code : undefined
  }
}

describe('AgentFactory task binding', () => {
  it('persists request.taskId as assignedTaskId', async () => {
    await withFactory(async ({ factory, context, workflowId, dir }) => {
      const task = context.repositories.tasks.create({ workflowId, objective: 'Task', taskType: 'coding' })
      const result = await factory.spawn({
        workflowId,
        role: 'research',
        objective: 'Inspect',
        workingDirectory: dir,
        taskId: task.id,
        modelConfig: { providerId: 'fake', modelId: 'fake/free-model' },
      })

      expect(result.agent.assignedTaskId).toBe(task.id)
      expect(context.repositories.agents.getById(result.agent.id)?.assignedTaskId).toBe(task.id)
    })
  })

  it('rejects a task from a different workflow', async () => {
    await withFactory(async ({ factory, context, workflowId, otherWorkflowId, dir }) => {
      const task = context.repositories.tasks.create({
        workflowId: otherWorkflowId,
        objective: 'Foreign task',
        taskType: 'coding',
      })
      let code: string | undefined
      try {
        await factory.spawn({
          workflowId,
          role: 'research',
          objective: 'Inspect',
          workingDirectory: dir,
          taskId: task.id,
          modelConfig: { providerId: 'fake', modelId: 'fake/free-model' },
        })
      } catch (error) {
        code = error instanceof ForgeErrorImpl ? error.code : undefined
      }
      expect(code).toBe('PERMISSION_DENIED')
    })
  })

  it('rejects a missing task', async () => {
    await withFactory(async ({ factory, workflowId, dir }) => {
      expect(await errorCode(() => factory.spawn(spawnRequest(workflowId, dir, 'missing-task')))).toBe('NOT_FOUND')
    })
  })

  it('rejects a task already bound to an agent', async () => {
    await withFactory(async ({ factory, context, workflowId, dir }) => {
      const task = context.repositories.tasks.create({ workflowId, objective: 'Task', taskType: 'coding' })
      await factory.spawn(spawnRequest(workflowId, dir, task.id))

      expect(await errorCode(() => factory.spawn(spawnRequest(workflowId, dir, task.id)))).toBe('CONFLICT')
      expect(context.repositories.agents.listAll().filter((agent) => agent.assignedTaskId === task.id)).toHaveLength(1)
    })
  })

  it('rejects a task with assignedAgentId set', async () => {
    await withFactory(async ({ factory, context, workflowId, dir }) => {
      const existing = await factory.spawn(spawnRequest(workflowId, dir))
      const task = context.repositories.tasks.create({ workflowId, objective: 'Task', taskType: 'coding' })
      context.repositories.tasks.update(task.id, { assignedAgentId: existing.agent.id })

      expect(await errorCode(() => factory.spawn(spawnRequest(workflowId, dir, task.id)))).toBe('CONFLICT')
    })
  })

  it('rejects a task whose attempt budget is exhausted', async () => {
    await withFactory(async ({ factory, context, workflowId, dir }) => {
      const task = context.repositories.tasks.create({
        workflowId,
        objective: 'Task',
        taskType: 'coding',
        maxAttempts: 1,
      })
      context.repositories.tasks.update(task.id, { attemptCount: 1 })

      expect(await errorCode(() => factory.spawn(spawnRequest(workflowId, dir, task.id)))).toBe('CONFLICT')
    })
  })

  const invalidStatuses: TaskStatus[] = [
    'running',
    'awaiting_approval',
    'blocked',
    'review',
    'completed',
    'failed',
    'cancelled',
  ]
  it.each(invalidStatuses)('rejects a task in status %s', async (status) => {
    await withFactory(async ({ factory, context, workflowId, dir }) => {
      const task = context.repositories.tasks.create({ workflowId, objective: 'Task', taskType: 'coding' })
      context.repositories.tasks.update(task.id, { status })

      expect(await errorCode(() => factory.spawn(spawnRequest(workflowId, dir, task.id)))).toBe('CONFLICT')
    })
  })
})
