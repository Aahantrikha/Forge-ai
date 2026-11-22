import { describe, expect, it } from 'vitest'
import type { ForgeContext } from '../../../electron/context'
import { withTempContext } from '../../helpers'

function seedWorkflow(context: ForgeContext) {
  const project = context.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
  return context.repositories.workflows.create({ projectId: project.id, objective: 'M4 worktree persistence' })
}

describe('worktree repository', () => {
  it('creates, lists and updates managed worktree records', () => {
    withTempContext((context) => {
      const workflow = seedWorkflow(context)
      const first = context.repositories.worktrees.create({
        workflowId: workflow.id,
        sourceRepository: 'C:/repo/demo',
        path: 'C:/forge/worktrees/one',
        branch: 'forge/workflow/one',
        baseCommit: 'abc123',
      })
      const second = context.repositories.worktrees.create({
        sourceRepository: 'C:/repo/demo',
        path: 'C:/forge/worktrees/two',
        branch: 'forge/workflow/two',
        baseCommit: 'def456',
      })

      expect(first).toMatchObject({
        workflowId: workflow.id,
        agentId: null,
        taskId: null,
        status: 'active',
        gitState: 'clean',
        removedAt: null,
      })
      expect(context.repositories.worktrees.getByPath(first.path)?.id).toBe(first.id)
      expect(context.repositories.worktrees.getByBranch(second.branch)?.id).toBe(second.id)
      expect(context.repositories.worktrees.list()).toHaveLength(2)
      expect(context.repositories.worktrees.listActive()).toHaveLength(2)

      const updated = context.repositories.worktrees.update(first.id, { status: 'modified', gitState: 'modified' })
      expect(updated).toMatchObject({ status: 'modified', gitState: 'modified' })

      const removed = context.repositories.worktrees.update(first.id, { status: 'removed', removedAt: Date.now() })
      expect(removed?.status).toBe('removed')
      expect(context.repositories.worktrees.listActive().map((item) => item.id)).toEqual([second.id])
    })
  })

  it('rejects duplicate paths and branches', () => {
    withTempContext((context) => {
      const record = {
        sourceRepository: 'C:/repo/demo',
        path: 'C:/forge/worktrees/one',
        branch: 'forge/workflow/one',
        baseCommit: 'abc123',
      }
      context.repositories.worktrees.create(record)
      expect(() => context.repositories.worktrees.create(record)).toThrow()
      expect(() =>
        context.repositories.worktrees.create({ ...record, path: 'C:/forge/worktrees/other' })
      ).toThrow()
    })
  })
})
