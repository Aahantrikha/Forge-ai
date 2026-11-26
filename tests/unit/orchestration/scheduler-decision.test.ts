import { describe, expect, it } from 'vitest'
import { decideDispatch, type SchedulingCandidate, type SchedulingInput } from '../../../electron/orchestration/scheduler'
import type { ActiveAssignment } from '../../../electron/orchestration/ports'
import { assignment } from './execution-harness'

function c(id: string, fileOwnership: string[] = [`files/${id}.ts`], extra: Partial<SchedulingCandidate> = {}): SchedulingCandidate {
  return { id, taskType: 'coding', fileOwnership, attemptCount: 0, maxAttempts: 3, ...extra }
}

function input(overrides: Partial<SchedulingInput> & { assignments?: Record<string, ActiveAssignment | null> }): SchedulingInput {
  const assignments = overrides.assignments ?? {}
  return {
    candidates: [],
    active: [],
    globalConcurrency: 4,
    now: 1_000,
    getAssignment: (taskId) => (taskId in assignments ? assignments[taskId] : assignment({ assignmentId: `asg-${taskId}` })),
    ...overrides,
  }
}

describe('decideDispatch', () => {
  it('never dispatches a task without an active assignment (and never assigns one)', () => {
    const result = decideDispatch(input({ candidates: [c('a'), c('b')], assignments: { a: null } }))
    expect(result.dispatch.map((d) => d.taskId)).toEqual(['b'])
    expect(result.skipped).toEqual([{ taskId: 'a', reason: 'no_assignment' }])
  })

  it('rejects malformed assignments', () => {
    const bad = { ...assignment(), maxConcurrentInstances: 0 }
    const result = decideDispatch(input({ candidates: [c('a')], assignments: { a: bad } }))
    expect(result.skipped).toEqual([{ taskId: 'a', reason: 'invalid_assignment' }])
  })

  it('honours the global cap including slots held by other workflows (default 4 in the service)', () => {
    const candidates = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => c(id))
    let result = decideDispatch(input({ candidates }))
    expect(result.dispatch.map((d) => d.taskId)).toEqual(['a', 'b', 'c', 'd'])
    expect(result.skipped.filter((s) => s.reason === 'global_cap').map((s) => s.taskId)).toEqual(['e', 'f'])

    result = decideDispatch(
      input({
        candidates,
        active: [
          { taskId: 'other-1', profileId: 'x', fileOwnership: [] },
          { taskId: 'other-2', profileId: 'x', fileOwnership: [] },
          { taskId: 'other-3', profileId: 'x', fileOwnership: [] },
        ],
      })
    )
    expect(result.dispatch.map((d) => d.taskId)).toEqual(['a'])
    expect(decideDispatch(input({ candidates, globalConcurrency: 0 })).dispatch).toEqual([])
  })

  it('honours per-profile maxConcurrentInstances across running and newly accepted tasks', () => {
    const reviewer = assignment({ profileId: 'reviewer', maxConcurrentInstances: 1 })
    const coder = assignment({ profileId: 'coder', maxConcurrentInstances: 2 })
    const result = decideDispatch(
      input({
        candidates: [c('r1'), c('r2'), c('c1'), c('c2'), c('c3')],
        active: [{ taskId: 'busy', profileId: 'coder', fileOwnership: [] }],
        globalConcurrency: 10,
        assignments: { r1: reviewer, r2: reviewer, c1: coder, c2: coder, c3: coder },
      })
    )
    expect(result.dispatch.map((d) => d.taskId)).toEqual(['r1', 'c1'])
    expect(result.skipped.map((s) => [s.taskId, s.reason])).toEqual([
      ['r2', 'profile_cap'],
      ['c2', 'profile_cap'],
      ['c3', 'profile_cap'],
    ])
  })

  it('does not run two tasks with overlapping file ownership concurrently', () => {
    const result = decideDispatch(
      input({
        candidates: [c('a', ['src/ui/**']), c('b', ['src/ui/button.tsx']), c('c', ['electron/main.ts']), c('d', ['electron/**'])],
        active: [{ taskId: 'running', profileId: 'coder', fileOwnership: ['electron/main.ts'] }],
        globalConcurrency: 10,
      })
    )
    expect(result.dispatch.map((d) => d.taskId)).toEqual(['a'])
    expect(result.skipped.map((s) => [s.taskId, s.reason])).toEqual([
      ['b', 'file_conflict'],
      ['c', 'file_conflict'],
      ['d', 'file_conflict'],
    ])
  })

  it('treats ownership holders (review / awaiting_approval) as conflicting without using a slot', () => {
    const result = decideDispatch(
      input({
        candidates: [c('a', ['src/a.ts']), c('b', ['src/b.ts'])],
        ownershipHolders: [{ taskId: 'in-review', fileOwnership: ['src/a.ts'] }],
        globalConcurrency: 1,
      })
    )
    expect(result.dispatch.map((d) => d.taskId)).toEqual(['b'])
    expect(result.skipped[0]).toMatchObject({ taskId: 'a', reason: 'file_conflict' })
  })

  it('respects retry backoff and the attempt bound min(task.maxAttempts, maxRetries + 1)', () => {
    const result = decideDispatch(
      input({
        candidates: [c('wait'), c('done', undefined, { attemptCount: 3 }), c('budget', undefined, { attemptCount: 1 }), c('go', undefined, { attemptCount: 1 })],
        retryNotBefore: (taskId) => (taskId === 'wait' ? 2_000 : 500),
        assignments: { budget: assignment({ budgets: { maxRetries: 0 } }) },
      })
    )
    expect(result.dispatch).toEqual([expect.objectContaining({ taskId: 'go', attempt: 2 })])
    expect(result.skipped.map((s) => [s.taskId, s.reason])).toEqual([
      ['wait', 'backoff'],
      ['done', 'attempts_exhausted'],
      ['budget', 'attempts_exhausted'],
    ])
  })

  it('skips tasks that already hold an active attempt', () => {
    const result = decideDispatch(input({ candidates: [c('a')], active: [{ taskId: 'a', profileId: 'coder', fileOwnership: [] }] }))
    expect(result.skipped).toEqual([{ taskId: 'a', reason: 'already_active' }])
  })
})
