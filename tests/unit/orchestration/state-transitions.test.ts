import { afterEach, describe, expect, it } from 'vitest'
import { EventOutbox, TaskStateMachine, runInTransaction } from '../../../electron/orchestration/task-state-machine'
import { WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import {
  DISPATCH_ATTEMPT_TRANSITIONS,
  DispatchAttemptStateSchema,
  TASK_STATUS_TRANSITIONS,
  TaskStatusSchema,
  WORKFLOW_STATUS_TRANSITIONS,
  WorkflowStatusSchema,
  canTransitionDispatchAttempt,
  canTransitionTaskStatus,
  canTransitionWorkflowStatus,
  type TaskStatus,
  type WorkflowStatus,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { disposeAll, makeHarness } from './execution-harness'

afterEach(disposeAll)

const WORKFLOW_STATUSES = WorkflowStatusSchema.options
const TASK_STATUSES = TaskStatusSchema.options
const ATTEMPT_STATES = DispatchAttemptStateSchema.options

/** The intended lifecycle, written independently of the implementation table. */
const EXPECTED_WORKFLOW: Record<WorkflowStatus, WorkflowStatus[]> = {
  planning: ['awaiting_approval', 'failed', 'cancelled'],
  awaiting_approval: ['planning', 'executing', 'failed', 'cancelled'],
  executing: ['paused', 'blocked', 'integration_review', 'failed', 'cancelled'],
  paused: ['executing', 'failed', 'cancelled'],
  blocked: ['executing', 'paused', 'failed', 'cancelled'],
  integration_review: ['executing', 'awaiting_merge_approval', 'failed', 'cancelled'],
  awaiting_merge_approval: ['integration_review', 'completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
}

const EXPECTED_TASK: Record<TaskStatus, TaskStatus[]> = {
  pending: ['ready', 'blocked', 'cancelled'],
  ready: ['assigned', 'running', 'blocked', 'failed', 'cancelled'],
  assigned: ['running', 'blocked', 'cancelled'],
  running: ['awaiting_approval', 'blocked', 'review', 'failed', 'cancelled'],
  awaiting_approval: ['running', 'blocked', 'failed', 'cancelled'],
  blocked: ['ready', 'cancelled'],
  review: ['completed', 'failed', 'cancelled'],
  completed: ['failed'],
  failed: ['ready'],
  cancelled: [],
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (error) {
    return error instanceof ForgeErrorImpl ? error.code : 'NON_FORGE_ERROR'
  }
}

describe('transition tables (pure)', () => {
  it('workflow table matches the specified lifecycle for every pair', () => {
    for (const from of WORKFLOW_STATUSES) {
      for (const to of WORKFLOW_STATUSES) {
        expect(canTransitionWorkflowStatus(from, to), `${from} -> ${to}`).toBe(EXPECTED_WORKFLOW[from].includes(to))
      }
      expect([...WORKFLOW_STATUS_TRANSITIONS[from]].sort()).toEqual([...EXPECTED_WORKFLOW[from]].sort())
    }
  })

  it('task table matches the specified lifecycle for every pair, including running -> review', () => {
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        expect(canTransitionTaskStatus(from, to), `${from} -> ${to}`).toBe(EXPECTED_TASK[from].includes(to))
      }
      expect([...TASK_STATUS_TRANSITIONS[from]].sort()).toEqual([...EXPECTED_TASK[from]].sort())
    }
    expect(canTransitionTaskStatus('running', 'review')).toBe(true)
    const inbound = TASK_STATUSES.filter((from) => TASK_STATUS_TRANSITIONS[from].includes('review'))
    expect(inbound).toEqual(['running'])
    // completion only through review (completeReview)
    expect(TASK_STATUSES.filter((from) => TASK_STATUS_TRANSITIONS[from].includes('completed'))).toEqual(['review'])
  })

  it('every task status except pending is reachable', () => {
    for (const status of TASK_STATUSES.filter((s) => s !== 'pending')) {
      expect(TASK_STATUSES.some((from) => TASK_STATUS_TRANSITIONS[from].includes(status)), status).toBe(true)
    }
  })

  it('dispatch attempt table: active states may move to terminal states, terminal states never move', () => {
    const active = ['claimed', 'provisioning', 'running']
    for (const from of ATTEMPT_STATES) {
      for (const to of ATTEMPT_STATES) {
        const expected =
          active.includes(from) &&
          !(to === 'claimed') &&
          !(from === 'provisioning' && to === 'provisioning') &&
          !(from === 'running' && (to === 'provisioning' || to === 'running')) &&
          !(to === 'succeeded' && from !== 'running') &&
          !(from === 'claimed' && to === 'claimed')
        expect(canTransitionDispatchAttempt(from, to), `${from} -> ${to}`).toBe(expected)
      }
    }
    expect(DISPATCH_ATTEMPT_TRANSITIONS.succeeded).toEqual([])
  })
})

describe('guarded repository transitions (compare-and-set, every pair)', () => {
  it('workflow: legal pairs write + audit, illegal pairs throw CONFLICT and change nothing', () => {
    const h = makeHarness()
    const repo = h.context.repositories.workflows
    for (const from of WORKFLOW_STATUSES) {
      for (const to of WORKFLOW_STATUSES) {
        repo.update(h.workflowId, { status: from })
        const before = h.context.repositories.events.listByWorkflow(h.workflowId).length
        const code = codeOf(() => repo.transitionStatus(h.workflowId, from, to, { reason: 'table test' }))
        const after = repo.getById(h.workflowId)!
        const events = h.context.repositories.events.listByWorkflow(h.workflowId)
        if (EXPECTED_WORKFLOW[from].includes(to)) {
          expect(code, `${from} -> ${to}`).toBeNull()
          expect(after.status).toBe(to)
          expect(events).toHaveLength(before + 1)
          expect(events.at(-1)).toMatchObject({ type: 'workflow:updated', payload: { status: to, from, reason: 'table test' } })
        } else {
          expect(code, `${from} -> ${to}`).toBe('CONFLICT')
          expect(after.status).toBe(from)
          expect(events).toHaveLength(before)
        }
      }
    }
  })

  it('task: legal pairs write + audit, illegal pairs throw CONFLICT and change nothing', () => {
    const h = makeHarness()
    const repo = h.context.repositories.tasks
    h.addTask({ id: 't1' })
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        repo.update('t1', { status: from })
        const before = h.context.repositories.events.listByWorkflow(h.workflowId).length
        const code = codeOf(() => repo.transitionStatus('t1', from, to))
        const events = h.context.repositories.events.listByWorkflow(h.workflowId)
        if (EXPECTED_TASK[from].includes(to)) {
          expect(code, `${from} -> ${to}`).toBeNull()
          expect(repo.getById('t1')!.status).toBe(to)
          expect(events.at(-1)).toMatchObject({ type: 'task:updated', taskId: 't1', payload: { taskId: 't1', status: to, from } })
          expect(events).toHaveLength(before + 1)
        } else {
          expect(code, `${from} -> ${to}`).toBe('CONFLICT')
          expect(repo.getById('t1')!.status).toBe(from)
          expect(events).toHaveLength(before)
        }
      }
    }
  })

  it('stale expected status loses the compare-and-set with CONFLICT; unknown ids are NOT_FOUND', () => {
    const h = makeHarness()
    h.addTask({ id: 't1' })
    const repo = h.context.repositories.tasks
    repo.transitionStatus('t1', 'pending', 'ready')
    expect(codeOf(() => repo.transitionStatus('t1', 'pending', 'ready'))).toBe('CONFLICT')
    expect(codeOf(() => repo.transitionStatus('missing', 'pending', 'ready'))).toBe('NOT_FOUND')
    expect(codeOf(() => h.context.repositories.workflows.transitionStatus(h.workflowId, 'executing', 'paused'))).toBe('CONFLICT')
    expect(codeOf(() => h.context.repositories.workflows.transitionStatus('missing', 'planning', 'failed'))).toBe('NOT_FOUND')
  })

  it('applies the patch atomically with the status and supports clearing columns with null', () => {
    const h = makeHarness()
    h.context.repositories.workflows.update(h.workflowId, { status: 'executing' })
    h.context.repositories.workflows.transitionStatus(h.workflowId, 'executing', 'paused', {
      patch: { pausedAt: 5, pauseReason: 'lunch' },
    })
    expect(h.context.repositories.workflows.getById(h.workflowId)).toMatchObject({ status: 'paused', pausedAt: 5, pauseReason: 'lunch' })
    h.context.repositories.workflows.transitionStatus(h.workflowId, 'paused', 'executing', {
      patch: { pausedAt: null, pauseReason: null },
    })
    expect(h.context.repositories.workflows.getById(h.workflowId)).toMatchObject({ status: 'executing', pausedAt: null, pauseReason: null })
  })
})

describe('state machines', () => {
  it('awaiting_approval -> executing is impossible through generic transition()', () => {
    const h = makeHarness()
    h.awaitApproval()
    h.gate.approved = true
    const sm = new WorkflowStateMachine({ database: h.context.database, repositories: h.context.repositories, approvalGate: h.gate })
    expect(codeOf(() => sm.transition(h.workflowId, 'awaiting_approval', 'executing'))).toBe('CONFLICT')
    expect(h.context.repositories.workflows.getById(h.workflowId)!.status).toBe('awaiting_approval')
  })

  it('startExecution requires an approved plan and the awaiting_approval state', () => {
    const h = makeHarness()
    const sm = new WorkflowStateMachine({ database: h.context.database, repositories: h.context.repositories, approvalGate: h.gate, clock: h.clock })
    expect(codeOf(() => sm.startExecution(h.workflowId))).toBe('CONFLICT') // still planning
    h.awaitApproval()
    expect(codeOf(() => sm.startExecution(h.workflowId))).toBe('APPROVAL_REQUIRED')
    expect(h.context.repositories.workflows.getById(h.workflowId)!.status).toBe('awaiting_approval')
    h.gate.approved = true
    const result = sm.startExecution(h.workflowId)
    expect(result.workflow).toMatchObject({ status: 'executing', startedAt: h.clock.now() })
    expect(codeOf(() => sm.startExecution(h.workflowId))).toBe('CONFLICT')
  })

  it('publishes audit events to listeners only after commit and never on rollback', () => {
    const h = makeHarness()
    h.addTask({ id: 't1' })
    const seen: string[] = []
    h.context.events.on('task:updated', (event) => seen.push(String(event.payload.status)))
    const published = new TaskStateMachine({
      database: h.context.database,
      repositories: h.context.repositories,
      outbox: new EventOutbox(h.context.events),
    })
    published.transition('t1', 'pending', 'ready')
    expect(seen).toEqual(['ready'])
    expect(() =>
      runInTransaction(h.context.database, published.outbox, () => {
        published.transition('t1', 'ready', 'running')
        expect(seen).toEqual(['ready']) // deferred until commit
        throw new Error('rollback')
      })
    ).toThrow('rollback')
    published.outbox.flush()
    expect(h.task('t1').status).toBe('ready')
    expect(seen).toEqual(['ready'])
  })

  it('completeReview is the only path from review to completed', () => {
    const h = makeHarness()
    h.addTask({ id: 't1' })
    h.context.repositories.tasks.update('t1', { status: 'review' })
    const sm = new TaskStateMachine({ database: h.context.database, repositories: h.context.repositories })
    expect(sm.completeReview('t1', { at: 42 }).task).toMatchObject({ status: 'completed', completedAt: 42 })
    expect(codeOf(() => sm.completeReview('t1'))).toBe('CONFLICT')
  })
})
