import { afterEach, describe, expect, it } from 'vitest'
import { TaskExecutionError } from '../../../electron/orchestration/ports'
import type { ForgeEvent } from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { assignment, disposeAll, flush, makeHarness, waitFor, type Harness } from './execution-harness'

afterEach(disposeAll)

function attempts(h: Harness, taskId: string) {
  return h.context.repositories.dispatch.listByTask(taskId)
}

function workflowStatus(h: Harness) {
  return h.context.repositories.workflows.getById(h.workflowId)!.status
}

async function rejectCode(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    return error instanceof ForgeErrorImpl ? error.code : 'NON_FORGE'
  }
}

describe('ExecutionScheduler: approval and assignment gates', () => {
  it('plan approved but execution not started => nothing runs', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.awaitApproval()
    h.gate.approved = true
    const scheduler = h.scheduler()

    const result = await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(result.dispatched).toEqual([])
    expect(h.executor.calls).toHaveLength(0)
    expect(h.provisioner.provisioned).toHaveLength(0)
    expect(attempts(h, 'a')).toHaveLength(0)
    expect(h.task('a').status).toBe('pending')
    expect(workflowStatus(h)).toBe('awaiting_approval')
  })

  it('startExecution without plan approval is refused and runs nothing; with approval it dispatches', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.awaitApproval()
    const scheduler = h.scheduler()

    expect(await rejectCode(scheduler.startExecution(h.workflowId))).toBe('APPROVAL_REQUIRED')
    expect(h.executor.calls).toHaveLength(0)

    h.gate.approved = true
    const result = await scheduler.startExecution(h.workflowId)
    await scheduler.whenIdle()
    expect(result.dispatched.map((a) => a.taskId)).toEqual(['a'])
    expect(h.executor.calls).toHaveLength(1)
    expect(h.task('a').status).toBe('review')
  })

  it('a task without an active assignment is never dispatched or auto-assigned', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.approveAndStart()
    const scheduler = h.scheduler()

    const first = await scheduler.tick(h.workflowId)
    expect(first.dispatched).toEqual([])
    expect(first.skipped).toEqual([{ taskId: 'a', reason: 'no_assignment' }])
    expect(h.task('a')).toMatchObject({ status: 'ready', assignedAgentId: null })
    expect(h.executor.calls).toHaveLength(0)

    h.assignments.set('a')
    const second = await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(second.dispatched.map((a) => a.taskId)).toEqual(['a'])
  })
})

describe('ExecutionScheduler: dependency-aware execution', () => {
  it('runs a diamond in dependency order; success means review, verification completes; then integration_review', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', dependencies: ['a'], fileOwnership: ['b.ts'] })
    h.addTask({ id: 'c', dependencies: ['a'], fileOwnership: ['c.ts'] })
    h.addTask({ id: 'd', dependencies: ['b', 'c'], fileOwnership: ['d.ts'] })
    for (const id of ['a', 'b', 'c', 'd']) h.assignments.set(id)
    h.approveAndStart()
    const scheduler = h.scheduler()
    const order: string[][] = []
    const step = async () => {
      const result = await scheduler.tick(h.workflowId)
      await scheduler.whenIdle()
      order.push(result.dispatched.map((a) => a.taskId).sort())
      return result
    }

    await step()
    expect(h.task('a').status).toBe('review')
    await step() // a is in review, not completed: nothing new may start
    scheduler.tasks.completeReview('a')
    await step()
    expect(['b', 'c'].map((id) => h.task(id).status)).toEqual(['review', 'review'])
    scheduler.tasks.completeReview('b')
    await step() // d still waits for c
    scheduler.tasks.completeReview('c')
    await step()
    scheduler.tasks.completeReview('d')
    await step()

    expect(order).toEqual([['a'], [], ['b', 'c'], [], ['d'], []])
    expect(workflowStatus(h)).toBe('integration_review')

    // worktree recorded on task and attempt, one per attempt, role = task type
    const attemptA = attempts(h, 'a')[0]
    expect(attemptA.worktreeId).toBeTruthy()
    expect(h.task('a').worktreeId).toBe(attemptA.worktreeId)
    expect(h.provisioner.provisioned.map((p) => p.role)).toEqual(['coding', 'coding', 'coding', 'coding'])
    expect(new Set(h.provisioner.provisioned.map((p) => p.worktreeId)).size).toBe(4)
    expect(h.provisioner.released).toEqual([]) // successful worktrees are kept for review
  })

  it('blocks dependents of a failed task and moves the workflow to blocked', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 1 })
    h.addTask({ id: 'b', dependencies: ['a'] })
    h.assignments.set('a').set('b')
    h.executor.on('a', { kind: 'fail', summary: 'tests failed' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('failed')
    const result = await scheduler.tick(h.workflowId)
    expect(result.blocked).toEqual(['b'])
    expect(h.task('b')).toMatchObject({ status: 'blocked', failureReason: 'dependency:a is failed' })
    expect(workflowStatus(h)).toBe('blocked')
    expect(h.executor.calls.map((c) => c.taskId)).toEqual(['a'])
  })
})

describe('ExecutionScheduler: concurrency', () => {
  it('honours the default global cap of 4', async () => {
    const h = makeHarness()
    const ids = ['t1', 't2', 't3', 't4', 't5', 't6']
    for (const id of ids) {
      h.addTask({ id, fileOwnership: [`${id}.ts`] })
      h.assignments.set(id)
    }
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()
    const first = await scheduler.tick(h.workflowId)
    expect(first.dispatched).toHaveLength(4)
    expect(first.skipped.filter((s) => s.reason === 'global_cap')).toHaveLength(2)
    await waitFor(() => h.executor.pending.size === 4)

    const [firstRunning] = [...h.executor.pending.keys()]
    h.executor.pending.get(firstRunning)!.resolve({ outcome: 'succeeded', summary: 'ok' })
    await waitFor(() => scheduler.inFlightCount === 3)
    const second = await scheduler.tick(h.workflowId)
    expect(second.dispatched).toHaveLength(1)
    expect(h.context.repositories.dispatch.listActive()).toHaveLength(4)
  })

  it('honours per-profile maxConcurrentInstances', async () => {
    const h = makeHarness()
    for (const id of ['r1', 'r2', 'r3']) {
      h.addTask({ id, taskType: 'review', fileOwnership: [] })
      h.assignments.set(id, assignment({ assignmentId: `asg-${id}`, profileId: 'reviewer', maxConcurrentInstances: 2 }))
    }
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler({ globalConcurrency: 10 })
    const result = await scheduler.tick(h.workflowId)
    expect(result.dispatched.map((a) => a.taskId)).toEqual(['r1', 'r2'])
    expect(result.skipped).toEqual([{ taskId: 'r3', reason: 'profile_cap', detail: 'reviewer' }])
  })

  it('never runs two tasks with overlapping file ownership at the same time', async () => {
    const h = makeHarness()
    h.addTask({ id: 'ui', fileOwnership: ['src/ui/**'], priority: 2 })
    h.addTask({ id: 'button', fileOwnership: ['src/ui/button.tsx'], priority: 1 })
    h.addTask({ id: 'main', fileOwnership: ['electron/main.ts'], priority: 0 })
    for (const id of ['ui', 'button', 'main']) h.assignments.set(id)
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()

    const first = await scheduler.tick(h.workflowId)
    expect(first.dispatched.map((a) => a.taskId).sort()).toEqual(['main', 'ui'])
    expect(first.skipped).toEqual([expect.objectContaining({ taskId: 'button', reason: 'file_conflict' })])

    await waitFor(() => h.executor.pending.has('ui'))
    h.executor.pending.get('ui')!.resolve({ outcome: 'succeeded', summary: 'ok' })
    await waitFor(() => h.task('ui').status === 'review')
    // still owned while in review
    expect((await scheduler.tick(h.workflowId)).skipped).toEqual([expect.objectContaining({ taskId: 'button', reason: 'file_conflict' })])
    scheduler.tasks.completeReview('ui')
    expect((await scheduler.tick(h.workflowId)).dispatched.map((a) => a.taskId)).toEqual(['button'])
  })
})

describe('ExecutionScheduler: cancellation, pause/resume', () => {
  it('cancelling a workflow aborts running attempts, marks them cancelled and stops all dispatch', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', fileOwnership: ['b.ts'], maxAttempts: 5 })
    h.addTask({ id: 'c', dependencies: ['a'] })
    for (const id of ['a', 'b', 'c']) h.assignments.set(id)
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.size === 2)
    const signal = h.executor.pending.get('a')!.input.signal

    scheduler.cancelWorkflow(h.workflowId, 'user stop')
    expect(signal.aborted).toBe(true)
    expect(workflowStatus(h)).toBe('cancelled')
    expect(['a', 'b', 'c'].map((id) => h.task(id).status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'cancelled', failureClass: 'cancelled' })

    // executor finishes late: ignored
    h.executor.pending.get('b')!.resolve({ outcome: 'succeeded', summary: 'late' })
    await scheduler.whenIdle()
    expect(attempts(h, 'b')[0].state).toBe('cancelled')
    expect(h.task('b').status).toBe('cancelled')
    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
    expect(h.executor.calls).toHaveLength(2)
    expect(h.provisioner.released.sort()).toEqual(h.provisioner.provisioned.map((p) => p.worktreeId).sort())
  })

  it('cancelling a task aborts it, never retries it, and blocks its dependents', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.addTask({ id: 'b', dependencies: ['a'] })
    h.assignments.set('a').set('b')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))
    const result = await scheduler.cancelTask('a', 'not needed')
    await scheduler.whenIdle()
    expect(h.executor.pending.get('a')!.input.signal.aborted).toBe(true)
    expect(h.task('a').status).toBe('cancelled')
    expect(attempts(h, 'a')).toHaveLength(1)
    expect(result.blocked).toEqual(['b'])
    expect(h.task('b').failureReason).toBe('dependency:a is cancelled')
  })

  it('pause stops new dispatch but lets running attempts finish; resume dispatches again', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['a.ts'], priority: 1 })
    h.addTask({ id: 'b', fileOwnership: ['b.ts'] })
    h.assignments.set('a')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))

    scheduler.pauseWorkflow(h.workflowId, 'coffee')
    h.assignments.set('b')
    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
    expect(h.executor.pending.get('a')!.input.signal.aborted).toBe(false)
    h.executor.pending.get('a')!.resolve({ outcome: 'succeeded', summary: 'ok' })
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('review')
    expect(workflowStatus(h)).toBe('paused')
    expect(h.task('b').status).toBe('ready')

    const resumed = await scheduler.resumeWorkflow(h.workflowId)
    expect(resumed.dispatched.map((a) => a.taskId)).toEqual(['b'])
    expect(workflowStatus(h)).toBe('executing')
  })
})

describe('ExecutionScheduler: timeouts, retries and failure classes', () => {
  it('times out an attempt after budgets.timeoutMs, aborts the executor and retries within bounds', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 40, maxRetries: 1 } }))
    h.executor.on('a', { kind: 'hang' })
    h.approveAndStart()
    const scheduler = h.scheduler()

    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.executor.calls[0].signal.aborted).toBe(true)
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'timed_out', failureClass: 'timeout' })
    expect(h.task('a').status).toBe('ready')

    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a').map((a) => a.state)).toEqual(['timed_out', 'timed_out'])
    expect(h.task('a')).toMatchObject({ status: 'failed', attemptCount: 2 }) // maxRetries 1 => 2 attempts
    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
    // attempt 1's worktree is released once the retry provisioned a new one;
    // attempt 2's is retained (workflow not terminal: blocked, recoverable)
    const [first, second] = attempts(h, 'a')
    expect(h.provisioner.released).toEqual([first.worktreeId])
    expect(first.worktreeDisposition).toBe('released')
    expect(second.worktreeDisposition).toBeNull()
    expect(workflowStatus(h)).toBe('blocked')
  })

  it('retries failures with exponential backoff up to the bound', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 3 })
    h.assignments.set('a', assignment({ budgets: { maxRetries: 5 } }))
    h.executor.on('a', { kind: 'fail', summary: 'flaky' })
    h.approveAndStart()
    const scheduler = h.scheduler({ backoff: { baseMs: 1_000, maxMs: 10_000, factor: 2 } })
    const run = async () => {
      const result = await scheduler.tick(h.workflowId)
      await scheduler.whenIdle()
      return result
    }

    expect((await run()).dispatched).toHaveLength(1)
    expect((await run()).skipped).toEqual([expect.objectContaining({ taskId: 'a', reason: 'backoff' })])
    h.clock.advance(999)
    expect((await run()).dispatched).toHaveLength(0)
    h.clock.advance(1)
    expect((await run()).dispatched).toHaveLength(1)
    h.clock.advance(1_999)
    expect((await run()).dispatched).toHaveLength(0)
    h.clock.advance(1)
    expect((await run()).dispatched).toHaveLength(1)
    h.clock.advance(100_000)
    expect((await run()).dispatched).toHaveLength(0)

    expect(attempts(h, 'a').map((a) => a.attempt)).toEqual([1, 2, 3])
    expect(h.task('a').status).toBe('failed')
    expect(workflowStatus(h)).toBe('blocked')
  })

  it('never retries security or profile violations', async () => {
    const h = makeHarness()
    h.addTask({ id: 'denied', maxAttempts: 5, fileOwnership: ['x.ts'] })
    h.addTask({ id: 'profile', maxAttempts: 5, fileOwnership: ['y.ts'] })
    h.addTask({ id: 'reported', maxAttempts: 5, fileOwnership: ['z.ts'] })
    for (const id of ['denied', 'profile', 'reported']) h.assignments.set(id)
    h.executor.on('denied', { kind: 'throw', error: new ForgeErrorImpl('PERMISSION_DENIED', 'path outside worktree') })
    h.executor.on('profile', { kind: 'throw', error: new TaskExecutionError('profile_violation', 'tool not in profile') })
    h.executor.on('reported', { kind: 'fail', summary: 'blocked tool', failureClass: 'security_violation' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()

    expect(attempts(h, 'denied')).toEqual([expect.objectContaining({ state: 'failed', failureClass: 'security_violation' })])
    expect(attempts(h, 'profile')).toEqual([expect.objectContaining({ state: 'failed', failureClass: 'profile_violation' })])
    expect(attempts(h, 'reported')).toEqual([expect.objectContaining({ state: 'failed', failureClass: 'security_violation' })])
    expect(['denied', 'profile', 'reported'].map((id) => h.task(id).status)).toEqual(['failed', 'failed', 'failed'])
    expect(h.executor.calls).toHaveLength(3)
  })

  it('a generic executor error is retryable', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 2 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'throw', error: new Error('socket hang up') }, { kind: 'succeed' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'failed', failureClass: 'executor_error', failureReason: 'socket hang up' })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('review')
  })

  it('a provisioning failure fails the attempt (retry-eligible) without calling the executor', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.provisioner.failNext = new Error('disk full')
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'failed', failureClass: 'provisioning_failed' })
    expect(h.executor.calls).toHaveLength(0)
    expect(h.task('a').status).toBe('ready')
  })
})

describe('ExecutionScheduler: stuck detection and audit trail', () => {
  it('expired lease => abandoned, local execution aborted, task retry-eligible', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler({ leaseMs: 60_000 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))

    expect(scheduler.detectStuck()).toHaveLength(0)
    h.clock.advance(60_001) // owner stopped heart-beating
    const stuck = scheduler.detectStuck()
    expect(stuck.map((s) => s.attempt.state)).toEqual(['abandoned'])
    expect(h.executor.pending.get('a')!.input.signal.aborted).toBe(true)
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('ready')
    expect(h.provisioner.released).toEqual([]) // abandoned worktrees are kept for inspection
  })

  it('persists every transition as an audit event and publishes it to listeners after commit', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    const seen: ForgeEvent[] = []
    h.context.events.on('task:updated', (event) => seen.push(event))
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    await flush()

    const stored = h.context.repositories.events
      .listByWorkflow(h.workflowId)
      .filter((event) => event.type === 'task:updated')
      .map((event) => `${event.payload.from}->${event.payload.status}`)
    expect(stored).toEqual(['pending->ready', 'ready->running', 'running->review'])
    expect(seen.map((event) => `${event.payload.from}->${event.payload.status}`)).toEqual(stored)
    const workflowEvents = h.context.repositories.events
      .listByWorkflow(h.workflowId)
      .filter((event) => event.type === 'workflow:updated')
      .map((event) => event.payload.status)
    expect(workflowEvents).toEqual(['awaiting_approval', 'executing'])
  })
})
