/**
 * Independent QA review of task E1 (workflow execution core) — reviewer
 * regression tests, recreated from ./.forge-docs/reviewer-test-E1.ts.md.
 *
 * Adjustments vs. the reviewer file (lead decision M5 removed
 * createApprovalRecordPlanGate; "tests use an explicit fake gate"):
 * - imports re-pointed to this directory;
 * - the three plan-gate tests use explicit gates instead of the removed
 *   helper: the [OK] test uses the harness fake gate; the "expired approval"
 *   test asserts the permissive helper is no longer shipped; the "re-planned
 *   workflow" test uses a test-local fingerprint-bound gate (approved, not
 *   consumed, not expired, hash == current plan) and checks startExecution
 *   still refuses.
 * All other tests are verbatim.
 *
 * Temp DBs only (makeHarness -> os.tmpdir mkdtemp). No real agent execution.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { patternsOverlap } from '../../../electron/orchestration/conflict-detector'
import * as ports from '../../../electron/orchestration/ports'
import { systemClock, type PlanApprovalGate, type TaskExecutor } from '../../../electron/orchestration/ports'
import { RecoveryManager } from '../../../electron/orchestration/recovery-manager'
import { ExecutionScheduler } from '../../../electron/orchestration/scheduler'
import { WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { assignment, disposeAll, makeHarness, waitFor, type Harness } from './execution-harness'

afterEach(disposeAll)

function attempts(h: Harness, taskId: string) {
  return h.context.repositories.dispatch.listByTask(taskId)
}

function workflowStatus(h: Harness) {
  return h.context.repositories.workflows.getById(h.workflowId)!.status
}

function errorCode(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (error) {
    return error instanceof ForgeErrorImpl ? error.code : 'NON_FORGE'
  }
}

function planApproval(h: Harness, overrides: { expiresAt?: number | null; hash?: string } = {}) {
  return h.context.repositories.approvals.create({
    workflowId: h.workflowId,
    actionType: 'plan',
    requestedAction: 'approve plan',
    reason: 'review',
    impact: 'plan',
    actionPayloadHash: overrides.hash ?? 'plan-hash-v1',
    requestedBy: 'planner',
    expiresAt: overrides.expiresAt ?? null,
  })
}

/** Test-local stand-in for the fingerprint-bound gate delivered by task B+C. */
function fingerprintBoundGate(h: Harness, currentPlanHash: () => string): PlanApprovalGate {
  return {
    isApproved: (workflowId) =>
      h.context.repositories.approvals
        .listByWorkflow(workflowId)
        .some(
          (a) =>
            a.actionType === 'plan' &&
            a.status === 'approved' &&
            (a.expiresAt === null || a.expiresAt > Date.now()) &&
            a.actionPayloadHash === currentPlanHash()
        ),
  }
}

// ---------------------------------------------------------------------------
// Plan approval gate (E1-5)
// ---------------------------------------------------------------------------

describe('review: plan approval never implies execution', () => {
  it('[OK] approved plan + awaiting_approval: tick/resume/generic transition all refuse to run anything', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.awaitApproval()
    const gate = h.gate // explicit fake gate (M5)
    gate.approved = true
    expect(gate.isApproved()).toBe(true)
    const scheduler = h.scheduler({ approvalGate: gate })

    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
    expect(await scheduler.resumeWorkflow(h.workflowId).then(() => null, (e: ForgeErrorImpl) => e.code)).toBe('CONFLICT')
    expect(errorCode(() => scheduler.workflows.transition(h.workflowId, 'awaiting_approval', 'executing'))).toBe('CONFLICT')
    expect(errorCode(() => scheduler.workflows.pause(h.workflowId, 'x'))).toBe('CONFLICT')
    await scheduler.whenIdle()
    expect(h.executor.calls).toHaveLength(0)
    expect(attempts(h, 'a')).toHaveLength(0)
    expect(workflowStatus(h)).toBe('awaiting_approval')
  })

  it('[DEFECT->FIXED] no permissive default plan gate is shipped (expired/consumed approvals cannot leak through it)', () => {
    expect('createApprovalRecordPlanGate' in ports).toBe(false)
  })

  it('[DEFECT->FIXED] a consumed approval of an earlier plan must not start a re-planned workflow', () => {
    const h = makeHarness()
    h.awaitApproval()
    let currentPlan = 'plan-hash-v1'
    const v1 = planApproval(h, { hash: 'plan-hash-v1' })
    h.context.repositories.approvals.decide(v1.id, 'approved', 'user', null, 'plan-hash-v1')
    h.context.repositories.approvals.consume(v1.id, 'plan-hash-v1')

    const machine = new WorkflowStateMachine({
      database: h.context.database,
      repositories: h.context.repositories,
      approvalGate: fingerprintBoundGate(h, () => currentPlan),
    })
    machine.transition(h.workflowId, 'awaiting_approval', 'planning', { reason: 'modification requested' })
    machine.transition(h.workflowId, 'planning', 'awaiting_approval', { reason: 'plan v2 ready' })
    currentPlan = 'plan-hash-v2'
    planApproval(h, { hash: 'plan-hash-v2' }) // pending, never approved

    expect(errorCode(() => machine.startExecution(h.workflowId))).toBe('APPROVAL_REQUIRED')
    expect(workflowStatus(h)).toBe('awaiting_approval')
  })
})

// ---------------------------------------------------------------------------
// Retry of security failures / fail-closed classification (E1-4)
// ---------------------------------------------------------------------------

describe('review: security / profile failures are never retried', () => {
  it('[DEFECT] a PERMISSION_DENIED raised while the attempt is being aborted (timeout) must not be retried', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 30, maxRetries: 4 } }))
    const calls: string[] = []
    const executor: TaskExecutor = {
      start(input) {
        calls.push(input.attemptId)
        return new Promise((_resolve, reject) => {
          input.signal.addEventListener('abort', () =>
            reject(new ForgeErrorImpl('PERMISSION_DENIED', 'agent wrote outside its worktree (detected at teardown)'))
          )
        })
      },
    }
    h.approveAndStart()
    const scheduler = h.scheduler({ executor })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()

    const [first] = attempts(h, 'a')
    expect.soft(first.failureClass).toBe('security_violation')
    expect.soft(h.task('a').status).toBe('failed')
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(calls).toHaveLength(1)
  })

  it('[DEFECT] an executor result with an unknown failureClass must fail closed, not leak into a retry', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a')
    const errors: string[] = []
    const executor: TaskExecutor = {
      start: () =>
        Promise.resolve({
          outcome: 'failed',
          summary: 'tool blocked by policy',
          failureClass: 'policy_violation' as never, // not in DispatchFailureClassSchema
        }),
    }
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, leaseMs: 1_000, onError: (_e, ctx) => errors.push(ctx) })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()

    expect.soft(errors).toEqual([])
    expect.soft(attempts(h, 'a')[0].state).not.toBe('running')
    h.clock.advance(1_001)
    scheduler.detectStuck()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')).toHaveLength(1)
  })

  it('[DEFECT] an executor that resolves a malformed result must settle the attempt (not leave it running)', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    const executor: TaskExecutor = { start: () => Promise.resolve(undefined as never) }
    h.approveAndStart()
    const scheduler = h.scheduler({ executor })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0].state).not.toBe('running')
    expect(h.task('a').status).not.toBe('running')
  })
})

// ---------------------------------------------------------------------------
// Stuck detection while provisioning (E1-4)
// ---------------------------------------------------------------------------

describe('review: stuck detection', () => {
  it('[DEFECT] a provisioner that never returns is eventually detected as stuck (real clock, live heartbeats)', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 30, maxRetries: 0 } }))
    h.approveAndStart()
    // Built directly (not via h.scheduler) because harness dispose awaits shutdown(), which hangs here.
    const scheduler = new ExecutionScheduler({
      database: h.context.database,
      repositories: h.context.repositories,
      assignments: h.assignments,
      executor: h.executor,
      approvalGate: h.gate,
      clock: systemClock,
      ownerId: 'owner-hung',
      autoTick: false,
      leaseMs: 60,
      provisioner: { provision: () => new Promise(() => undefined), release: async () => undefined },
    })
    await scheduler.tick(h.workflowId)
    await new Promise((resolve) => setTimeout(resolve, 400)) // > 6x lease, > 13x timeoutMs
    scheduler.detectStuck()
    expect.soft(h.context.repositories.dispatch.listActive()).toHaveLength(0)
    const outcome = await Promise.race([
      scheduler.shutdown().then(() => 'stopped'),
      new Promise((resolve) => setTimeout(() => resolve('shutdown hung'), 300)),
    ])
    expect(outcome).toBe('stopped')
  })
})

// ---------------------------------------------------------------------------
// Retry after cancel / CAS races
// ---------------------------------------------------------------------------

describe('review: retry after cancel and CAS races', () => {
  it('[OK] a task waiting in retry backoff is never re-dispatched after the workflow is cancelled', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'fail', summary: 'flaky' })
    h.approveAndStart()
    const scheduler = h.scheduler({ backoff: { baseMs: 10_000, maxMs: 10_000, factor: 2 } })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('ready') // retry scheduled, in backoff

    scheduler.cancelWorkflow(h.workflowId, 'stop')
    h.clock.advance(60_000)
    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('cancelled')
    expect(attempts(h, 'a')).toHaveLength(1)
    expect(h.executor.calls).toHaveLength(1)
  })

  it('[OK] cancel while paused: resume is refused and nothing is ever dispatched again', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', fileOwnership: ['b.ts'] })
    h.assignments.set('a')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))
    scheduler.pauseWorkflow(h.workflowId, 'hold')
    scheduler.cancelWorkflow(h.workflowId, 'stop')
    h.assignments.set('b')
    expect(await scheduler.resumeWorkflow(h.workflowId).then(() => null, (e: ForgeErrorImpl) => e.code)).toBe('CONFLICT')
    h.executor.pending.get('a')!.resolve({ outcome: 'failed', summary: 'late failure' })
    await scheduler.whenIdle()
    expect(attempts(h, 'a').map((x) => x.state)).toEqual(['cancelled'])
    expect(attempts(h, 'b')).toHaveLength(0)
    expect(h.task('a').status).toBe('cancelled')
  })

  it('[OK] concurrent settle of the same attempt (deadline monitor vs local failure) schedules exactly one retry', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 4 } }))
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))
    h.clock.advance(1_001)
    const stuck = scheduler.detectStuck()
    expect(stuck.map((r) => r.attempt.state)).toEqual(['timed_out'])
    h.executor.pending.get('a')!.resolve({ outcome: 'failed', summary: 'late' })
    await scheduler.whenIdle()
    expect(attempts(h, 'a').map((x) => x.state)).toEqual(['timed_out'])
    expect(h.task('a')).toMatchObject({ status: 'ready', attemptCount: 1 })
    const retry = await scheduler.tick(h.workflowId)
    expect(retry.dispatched.map((x) => x.attempt)).toEqual([2])
  })

  it('[OK] two schedulers on two connections to the same DB file never double-dispatch one task', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const otherContext = createForgeContext(h.dir)
    try {
      const a = h.scheduler({ ownerId: 'A' })
      const b = h.scheduler({ ownerId: 'B', database: otherContext.database, repositories: otherContext.repositories })
      const [ra, rb] = await Promise.all([a.tick(h.workflowId), b.tick(h.workflowId)])
      expect(ra.dispatched.length + rb.dispatched.length).toBe(1)
      expect(attempts(h, 'a')).toHaveLength(1)
      await a.shutdown()
      await b.shutdown()
    } finally {
      disposeForgeContext(otherContext)
    }
  })
})

// ---------------------------------------------------------------------------
// Recovery idempotency (E1-4 / spec item 7)
// ---------------------------------------------------------------------------

describe('review: startup recovery', () => {
  it('[OK] two recovery managers on two connections: only the first acts; tasks re-run only via the scheduler', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 3, fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', maxAttempts: 1, fileOwnership: ['b.ts'] })
    h.assignments.set('a').set('b')
    h.executor.defaultBehaviour = { kind: 'hang' }
    h.approveAndStart()
    const crashed = h.scheduler({ ownerId: 'dead-process' })
    await crashed.tick(h.workflowId)
    await waitFor(() => h.executor.calls.length === 2)
    await crashed.shutdown() // leaves attempts active, like a crash

    const second = createForgeContext(h.dir)
    try {
      const r1 = new RecoveryManager({ database: h.context.database, repositories: h.context.repositories, clock: h.clock }).recover()
      const r2 = new RecoveryManager({ database: second.database, repositories: second.repositories, clock: h.clock }).recover()
      expect(r1.abandonedAttempts).toHaveLength(2)
      expect(r1.retriedTasks).toEqual(['a'])
      expect(r1.failedTasks).toEqual(['b'])
      expect(r2).toEqual({ abandonedAttempts: [], retriedTasks: [], failedTasks: [], workflowsRecomputed: [] })
      expect(h.executor.calls).toHaveLength(2) // recovery itself executed nothing
      expect(h.task('a').status).toBe('ready')
      expect(h.task('b').status).toBe('failed')
    } finally {
      disposeForgeContext(second)
    }
  })
})

// ---------------------------------------------------------------------------
// Dependency propagation / workflow recompute (E1-2)
// ---------------------------------------------------------------------------

describe('review: dependency blocking propagates', () => {
  it('[DEFECT] a grandchild of a failed task is blocked and the workflow leaves "executing"', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 1, fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', dependencies: ['a'], fileOwnership: ['b.ts'] })
    h.addTask({ id: 'c', dependencies: ['b'], fileOwnership: ['c.ts'] })
    for (const id of ['a', 'b', 'c']) h.assignments.set(id)
    h.executor.on('a', { kind: 'fail', summary: 'boom' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    for (let i = 0; i < 4; i += 1) {
      await scheduler.tick(h.workflowId)
      await scheduler.whenIdle()
    }
    expect(h.task('a').status).toBe('failed')
    expect(h.task('b').status).toBe('blocked')
    expect.soft(h.task('c').status).toBe('blocked')
    expect(workflowStatus(h)).toBe('blocked')
  })
})

// ---------------------------------------------------------------------------
// Ownership-conflict scheduling (E1-2)
// ---------------------------------------------------------------------------

describe('review: ownership-conflict scheduling', () => {
  it('[OK] conflicts are detected across workflows of the same project and against tasks in review', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['src/ui/**'] })
    h.assignments.set('a')
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('review')

    const wf2 = h.context.repositories.workflows.create({ projectId: h.projectId, objective: 'second' })
    h.context.repositories.tasks.create({
      id: 'z',
      workflowId: wf2.id,
      objective: 'z',
      taskType: 'coding',
      fileOwnership: ['SRC/UI/Button.tsx'],
      maxAttempts: 3,
    })
    h.assignments.set('z')
    h.context.repositories.workflows.transitionStatus(wf2.id, 'planning', 'awaiting_approval')
    h.gate.approved = true
    const r = await scheduler.startExecution(wf2.id)
    expect(r.dispatched).toEqual([])
    expect(r.skipped).toEqual([expect.objectContaining({ taskId: 'z', reason: 'file_conflict' })])
  })

  it('[OK] a writing task with no declared ownership is exclusive', async () => {
    const h = makeHarness()
    h.addTask({ id: 'wide', fileOwnership: [], priority: 2 })
    h.addTask({ id: 'narrow', fileOwnership: ['docs/readme.md'], priority: 1 })
    h.assignments.set('wide').set('narrow')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const r = await h.scheduler().tick(h.workflowId)
    expect(r.dispatched.map((x) => x.taskId)).toEqual(['wide'])
    expect(r.skipped).toEqual([expect.objectContaining({ taskId: 'narrow', reason: 'file_conflict' })])
  })

  it('[DEFECT] dot-directories (.github, .vscode) own their subtree', () => {
    expect(patternsOverlap('.github', '.github/workflows/ci.yml')).toBe(true)
    expect(patternsOverlap('config/.vscode', 'config/.vscode/settings.json')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Secrets in persisted / published audit data
// ---------------------------------------------------------------------------

describe('review: secrets in failure reasons', () => {
  it('[DEFECT] executor error text is redacted before it is persisted in events / task rows', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 1 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'throw', error: new Error('provider rejected api_key=sk-live0123456789abcdef') })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    const persisted = JSON.stringify({
      events: h.context.repositories.events.listByWorkflow(h.workflowId),
      task: h.task('a'),
      attempts: attempts(h, 'a'),
    })
    expect(persisted).not.toContain('sk-live0123456789abcdef')
  })
})
