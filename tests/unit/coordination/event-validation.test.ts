import { describe, expect, it } from 'vitest'
import { TypedEventBus } from '../../../electron/coordination/event-bus'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { withTempContext } from '../../helpers'

describe('orchestration event payload validation', () => {
  it('persists valid orchestration payloads through the shared bus', () => {
    withTempContext(({ repositories }) => {
      const project = repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
      const workflow = repositories.workflows.create({ projectId: project.id, objective: 'Test' })
      const bus = new TypedEventBus(repositories.events)
      const event = bus.emitTyped({
        workflowId: workflow.id,
        type: 'task:assigned',
        payload: { taskId: 'task-1', agentId: 'agent-1' },
      })
      expect(event.payload).toEqual({ taskId: 'task-1', agentId: 'agent-1' })
      expect(repositories.events.listByType('task:assigned')).toHaveLength(1)
    })
  })

  it('rejects invalid orchestration payloads before persistence', () => {
    withTempContext(({ repositories }) => {
      const bus = new TypedEventBus(repositories.events)
      let code: string | undefined
      try {
        bus.emit({
          workflowId: 'wf-1',
          type: 'task:assigned',
          payload: { taskId: 'task-1' },
        })
      } catch (error) {
        code = error instanceof ForgeErrorImpl ? error.code : undefined
      }
      expect(code).toBe('INVALID_ARGUMENT')
      expect(repositories.events.listByType('task:assigned')).toHaveLength(0)
    })
  })

  it('keeps legacy non-orchestration payloads broad', () => {
    withTempContext(({ repositories }) => {
      const bus = new TypedEventBus(repositories.events)
      const event = bus.emit({
        type: 'agent:created',
        payload: { arbitrary: { nested: true } },
      })
      expect(event.payload).toEqual({ arbitrary: { nested: true } })
    })
  })

  it('persists a typed workflow plan failure through the shared bus', () => {
    withTempContext(({ repositories }) => {
      const project = repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
      const workflow = repositories.workflows.create({ projectId: project.id, objective: 'Test' })
      const bus = new TypedEventBus(repositories.events)
      const event = bus.emitTyped({
        workflowId: workflow.id,
        type: 'workflow:plan_failed',
        payload: {
          reason: 'No valid plan was produced.',
          attempts: 3,
          issues: ['Malformed JSON'],
        },
      })
      expect(event.payload).toEqual({
        reason: 'No valid plan was produced.',
        attempts: 3,
        issues: ['Malformed JSON'],
      })
      expect(repositories.events.listByType('workflow:plan_failed')).toHaveLength(1)
    })
  })

  it('rejects an invalid workflow plan failure before persistence', () => {
    withTempContext(({ repositories }) => {
      const bus = new TypedEventBus(repositories.events)
      let code: string | undefined
      try {
        bus.emit({
          workflowId: 'wf-1',
          type: 'workflow:plan_failed',
          payload: { reason: '' },
        })
      } catch (error) {
        code = error instanceof ForgeErrorImpl ? error.code : undefined
      }
      expect(code).toBe('INVALID_ARGUMENT')
      expect(repositories.events.listByType('workflow:plan_failed')).toHaveLength(0)
    })
  })
})
