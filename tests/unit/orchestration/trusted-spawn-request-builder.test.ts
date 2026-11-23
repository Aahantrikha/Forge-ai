import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { resolveRoleProfile } from '../../../electron/agents/agent-prompts/roles'
import { TrustedSpawnRequestBuilder } from '../../../electron/orchestration/trusted-spawn-request-builder'
import { withTempContext } from '../../helpers'

function errorCode(run: () => unknown): string | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    return error instanceof ForgeErrorImpl ? error.code : undefined
  }
}

describe('TrustedSpawnRequestBuilder', () => {
  it('rebuilds renderer intent from persisted workflow/project state and ignores sensitive fields', () => {
    withTempContext((context, dir) => {
      const project = context.repositories.projects.upsert({ name: 'Demo', path: dir })
      const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'Test' })
      const builder = new TrustedSpawnRequestBuilder(context.repositories)
      const dynamicProfile = resolveRoleProfile('research')
      const malicious = {
        workflowId: workflow.id,
        role: 'research',
        objective: 'Inspect the repository',
        workingDirectory: path.parse(dir).root,
        modelConfig: { providerId: 'evil', modelId: 'evil/model' },
        taskId: 'task-from-renderer',
        parentAgentId: 'parent-from-renderer',
        executionLimits: { timeoutMs: 9_999_999, tokenBudget: 9_999_999, maxRecursionDepth: 9 },
        dynamicProfile: { ...dynamicProfile, allowedTools: ['execute_command'] },
      }

      const request = builder.build(malicious as never)

      expect(request).toMatchObject({
        workflowId: workflow.id,
        role: 'research',
        objective: 'Inspect the repository',
        workingDirectory: fs.realpathSync.native(dir),
      })
      expect(request).not.toHaveProperty('taskId')
      expect(request).not.toHaveProperty('modelConfig')
      expect(request).not.toHaveProperty('dynamicProfile')
      expect(request.executionLimits).toEqual(resolveRoleProfile('research').executionLimits)
    })
  })

  it('binds only verified tasks from the same workflow', () => {
    withTempContext((context, dir) => {
      const project = context.repositories.projects.upsert({ name: 'Demo', path: dir })
      const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'Test' })
      const other = context.repositories.workflows.create({ projectId: project.id, objective: 'Other' })
      const task = context.repositories.tasks.create({ workflowId: workflow.id, objective: 'Task', taskType: 'coding' })
      const foreign = context.repositories.tasks.create({ workflowId: other.id, objective: 'Foreign', taskType: 'coding' })
      const builder = new TrustedSpawnRequestBuilder(context.repositories)
      const intent = { workflowId: workflow.id, role: 'research', objective: 'Inspect' }

      expect(builder.buildWithTask(intent, task.id).taskId).toBe(task.id)
      expect(errorCode(() => builder.buildWithTask(intent, foreign.id))).toBe('PERMISSION_DENIED')
      expect(errorCode(() => builder.buildWithTask(intent, 'missing-task'))).toBe('NOT_FOUND')
      expect(errorCode(() => builder.build({ ...intent, workflowId: 'missing-workflow' }))).toBe('NOT_FOUND')
    })
  })

  it('rejects invalid or already bound tasks for internal task binding', () => {
    withTempContext((context, dir) => {
      const project = context.repositories.projects.upsert({ name: 'Demo', path: dir })
      const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'Test' })
      const builder = new TrustedSpawnRequestBuilder(context.repositories)
      const intent = { workflowId: workflow.id, role: 'research', objective: 'Inspect' }

      const completed = context.repositories.tasks.create({ workflowId: workflow.id, objective: 'Done', taskType: 'coding' })
      context.repositories.tasks.update(completed.id, { status: 'completed' })
      expect(errorCode(() => builder.buildWithTask(intent, completed.id))).toBe('CONFLICT')

      const exhausted = context.repositories.tasks.create({
        workflowId: workflow.id,
        objective: 'Exhausted',
        taskType: 'coding',
        maxAttempts: 1,
      })
      context.repositories.tasks.update(exhausted.id, { attemptCount: 1 })
      expect(errorCode(() => builder.buildWithTask(intent, exhausted.id))).toBe('CONFLICT')

      const bound = context.repositories.tasks.create({ workflowId: workflow.id, objective: 'Bound', taskType: 'coding' })
      context.repositories.agents.create({
        workflowId: workflow.id,
        role: 'research',
        systemInstructions: 'test',
        modelConfig: { providerId: 'fake', modelId: 'fake/model' },
        workingDirectory: dir,
        assignedTaskId: bound.id,
      })
      expect(errorCode(() => builder.buildWithTask(intent, bound.id))).toBe('CONFLICT')
    })
  })
})
