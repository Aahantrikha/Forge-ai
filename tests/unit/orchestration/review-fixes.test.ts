/**
 * Tests for the fixes requested by the lead after the independent E1 review
 * (./.forge-docs/lead-E1-fixes.md): M1-M5, m1-m6 and NITs. Temp DBs only;
 * fake executor / provisioner (no real agent execution).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import { TaskExecutionError, type ProvisionedWorktree, type TaskExecutor, type WorktreeProvisioner } from '../../../electron/orchestration/ports'
import { RecoveryManager } from '../../../electron/orchestration/recovery-manager'
import { TaskStateMachine } from '../../../electron/orchestration/task-state-machine'
import { canMakeProgress, WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { assignment, disposeAll, makeHarness, waitFor, type Harness } from './execution-harness'

afterEach(disposeAll)

function attempts(h: Harness, taskId: string) {
  return h.context.repositories.dispatch.listByTask(taskId)
}

function workflowStatus(h: Harness) {
  return h.context.repositories.workflows.getById(h.workflowId)!.status
}

function ledgerFor(h: Harness, globalConcurrency = 4) {
  return new DispatchLedger({
    database: h.context.database,
    repositories: h.context.repositories,
    clock: h.clock,
    leaseMs: 1_000,
    backoff: { baseMs: 1_000, maxMs: 5_000, factor: 2 },
    globalConcurrency,
  })
}

function readyTask(h: Harness, id: string, fileOwnership: string[] = [`src/${id}.ts`], maxAttempts = 3) {
  h.addTask({ id, fileOwnership, maxAttempts })
  h.context.repositories.tasks.transitionStatus(id, 'pending', 'ready')
}

describe('M1: executor results are validated; unexpected errors fail closed', () => {
  it.each([
    ['non-string summary', { outcome: 'failed', summary: 42 }],
    ['unknown outcome', { outcome: 'done', summary: 'x' }],
    ['extra keys', { outcome: 'succeeded', summary: 'x', exitCode: 0 }],
    ['wrong-case class', { outcome: 'failed', summary: 'x', failureClass: 'SECURITY_VIOLATION' }],
    ['null', null],
  ])('%s => executor_contract_violation, never retried', async (_label, result) => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a')
    const executor: TaskExecutor = { start: () => Promise.resolve(result as never) }
    h.approveAndStart()
    const scheduler = h.scheduler({ executor })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')).toEqual([expect.objectContaining({ state: 'failed', failureClass: 'executor_contract_violation' })])
    expect(h.task('a').status).toBe('failed')
  })

  it('a valid non-retryable class reported by the executor (configuration) is honoured', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'fail', summary: 'model not configured', failureClass: 'configuration' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0].failureClass).toBe('configuration')
    expect(h.task('a').status).toBe('failed')
  })

  it('an unexpected control-plane error settles the attempt as internal_error (never left active)', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a')
    h.provisioner.returnUnregistered = 'ghost-worktree' // FK violation when recording it
    const errors: string[] = []
    h.approveAndStart()
    const scheduler = h.scheduler({ onError: (_e, context) => errors.push(context) })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(errors).toContain('run-attempt')
    expect(attempts(h, 'a')).toEqual([expect.objectContaining({ state: 'failed', failureClass: 'internal_error' })])
    expect(h.context.repositories.dispatch.listActive()).toHaveLength(0)
    expect(h.task('a').status).toBe('failed')
    expect(h.executor.calls).toHaveLength(0)
  })
})

describe('M2: non-retryable failures surfacing during teardown revoke retries', () => {
  it('a security violation reported after the deadline monitor timed the attempt out revokes the retry', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 4 } }))
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const scheduler = h.scheduler({ abortGraceMs: 2_000 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))
    h.clock.advance(1_001)
    expect(scheduler.detectStuck().map((r) => r.retryScheduled)).toEqual([true])
    expect(h.task('a').status).toBe('ready')

    h.executor.pending.get('a')!.resolve({ outcome: 'failed', summary: 'wrote outside worktree', failureClass: 'security_violation' })
    await scheduler.whenIdle()
    expect(attempts(h, 'a')).toEqual([
      expect.objectContaining({ state: 'timed_out', failureClass: 'security_violation', retryNotBefore: null }),
    ])
    expect(h.task('a').status).toBe('failed')
    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
  })

  it('a TaskExecutionError(profile_violation) thrown after a local timeout is settled with that class', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 20, maxRetries: 4 } }))
    const executor: TaskExecutor = {
      start: (input) =>
        new Promise((_resolve, reject) =>
          input.signal.addEventListener('abort', () => setTimeout(() => reject(new TaskExecutionError('profile_violation', 'tool outside profile')), 10))
        ),
    }
    h.approveAndStart()
    const scheduler = h.scheduler({ executor })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')).toEqual([expect.objectContaining({ failureClass: 'profile_violation' })])
    expect(h.task('a').status).toBe('failed')
  })

  it('without a violation inside the grace window a timeout stays a retryable timeout', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 20, maxRetries: 4 } }))
    h.executor.on('a', { kind: 'hang' })
    h.approveAndStart()
    const scheduler = h.scheduler({ abortGraceMs: 30 })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'timed_out', failureClass: 'timeout' })
    expect(h.task('a').status).toBe('ready')
  })

  it('ledger.revokeRetry fails a newer active attempt when the retry already started', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1', undefined, 5)
    const ledger = ledgerFor(h)
    const first = ledger.claim({ taskId: 't1', attempt: 1, assignment: assignment(), leaseOwner: 'A' }).attempt!
    ledger.settle({ attemptId: first.id, state: 'abandoned' })
    h.clock.advance(1_000)
    const second = ledger.claim({ taskId: 't1', attempt: 2, assignment: assignment(), leaseOwner: 'A' }).attempt!
    const result = ledger.revokeRetry(first.id, 'security_violation', 'late PERMISSION_DENIED')
    expect(result).toEqual({ settledActive: false, revokedRetry: false, failedNewerAttemptId: second.id })
    expect(h.context.repositories.dispatch.getById(second.id)).toMatchObject({ state: 'failed', failureClass: 'security_violation' })
    expect(h.task('t1').status).toBe('failed')
    expect(() => ledger.revokeRetry(first.id, 'timeout', 'x')).toThrow(ForgeErrorImpl)
  })
})

describe('M3: transitive blocking and workflow recompute', () => {
  it('recompute alone (no tick) moves the workflow to blocked when no task can ever progress', () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.addTask({ id: 'b', dependencies: ['a'] })
    h.addTask({ id: 'c', dependencies: ['b'] })
    h.approveAndStart()
    h.context.repositories.tasks.update('a', { status: 'failed' })
    const machine = new WorkflowStateMachine({ database: h.context.database, repositories: h.context.repositories, approvalGate: h.gate })
    expect(canMakeProgress(h.context.repositories.tasks.listByWorkflow(h.workflowId))).toBe(false)
    machine.recompute(h.workflowId)
    expect(workflowStatus(h)).toBe('blocked')
    expect(h.context.repositories.workflows.getById(h.workflowId)!.failureReason).toContain('no runnable tasks')

    // an explicit human retry of the root makes progress possible again
    h.context.repositories.tasks.transitionStatus('a', 'failed', 'ready')
    machine.recompute(h.workflowId)
    expect(workflowStatus(h)).toBe('executing')
  })
})

describe('M4: provisioning is bounded; shutdown is bounded', () => {
  it('sets the deadline at claim time so a stuck provisioning attempt is timed out by detectStuck', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 60_000, maxRetries: 0 } }))
    const provisioner: WorktreeProvisioner = { provision: () => new Promise(() => undefined), release: async () => undefined }
    h.approveAndStart()
    const scheduler = h.scheduler({ provisioner, leaseMs: 10_000_000 })
    const tick = await scheduler.tick(h.workflowId)
    expect(tick.dispatched[0].deadlineAt).toBe(h.clock.now() + 60_000)
    await waitFor(() => attempts(h, 'a')[0].state === 'provisioning')
    h.clock.advance(60_001)
    expect(scheduler.detectStuck().map((r) => r.attempt.state)).toEqual(['timed_out'])
    await scheduler.whenIdle() // provisioning was raced against the abort, so this resolves
    expect(attempts(h, 'a')[0].failureReason).toContain('provisioning')
    expect(h.task('a').status).toBe('failed')
  })

  it('a worktree delivered after the provisioning timeout is released, never used', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 20, maxRetries: 0 } }))
    let deliver: (value: ProvisionedWorktree) => void = () => undefined
    const released: string[] = []
    const provisioner: WorktreeProvisioner = {
      provision: () => new Promise((resolve) => (deliver = resolve)),
      release: async (id) => {
        released.push(id)
      },
    }
    h.approveAndStart()
    const scheduler = h.scheduler({ provisioner })
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'timed_out', worktreeId: null })
    deliver({ worktreeId: 'late-wt', path: 'late' })
    await waitFor(() => released.includes('late-wt'))
    expect(h.executor.calls).toHaveLength(0)
  })

  it('shutdown() returns within its bound even if background work never settles', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 1 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'fail', summary: 'x' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    h.provisioner.releaseHangs = true
    scheduler.cancelWorkflow(h.workflowId, 'stop') // triggers a release that never settles
    const started = Date.now()
    expect(await scheduler.shutdown(100)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1_500)
  })
})

describe('m1: redaction of executor text', () => {
  it('redacts secrets in failure summaries before persisting', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 1 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'fail', summary: 'auth failed: Bearer abcdefghijklmnop token=hunter2hunter2' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    const persisted = JSON.stringify({ events: h.context.repositories.events.listByWorkflow(h.workflowId), task: h.task('a'), attempts: attempts(h, 'a') })
    expect(persisted).not.toContain('abcdefghijklmnop')
    expect(persisted).not.toContain('hunter2hunter2')
    expect(persisted).toContain('***REDACTED***')
  })
})

describe('m4: capacity is re-checked inside the claim transaction', () => {
  it('rejects (not throws) on global cap, profile cap and file conflict, changing nothing', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 'busy', ['src/shared/**'])
    readyTask(h, 'g')
    readyTask(h, 'p')
    readyTask(h, 'f', ['src/shared/x.ts'])
    const one = assignment({ profileId: 'solo', maxConcurrentInstances: 1 })
    expect(ledgerFor(h).claim({ taskId: 'busy', attempt: 1, assignment: one, leaseOwner: 'A' }).created).toBe(true)

    const global = ledgerFor(h, 1).claim({ taskId: 'g', attempt: 1, assignment: assignment({ profileId: 'other' }), leaseOwner: 'A' })
    expect(global).toMatchObject({ created: false, attempt: null, rejection: { reason: 'capacity', detail: 'global_cap' } })
    const profile = ledgerFor(h).claim({ taskId: 'p', attempt: 1, assignment: one, leaseOwner: 'A' })
    expect(profile.rejection?.detail).toBe('profile_cap')
    const file = ledgerFor(h).claim({ taskId: 'f', attempt: 1, assignment: assignment({ profileId: 'other' }), leaseOwner: 'A' })
    expect(file.rejection?.detail).toBe('file_conflict')
    for (const id of ['g', 'p', 'f']) {
      expect(h.task(id)).toMatchObject({ status: 'ready', attemptCount: 0 })
      expect(attempts(h, id)).toHaveLength(0)
    }
  })

  it('two schedulers on two connections cannot exceed the global cap together', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', fileOwnership: ['b.ts'] })
    h.assignments.set('a').set('b')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const other = createForgeContext(h.dir)
    try {
      const a = h.scheduler({ ownerId: 'A', globalConcurrency: 1 })
      const b = h.scheduler({ ownerId: 'B', globalConcurrency: 1, database: other.database, repositories: other.repositories })
      // both decide on the same empty snapshot; the claim transaction is the guarantee
      const [ra, rb] = await Promise.all([a.tick(h.workflowId), b.tick(h.workflowId)])
      expect(ra.dispatched.length + rb.dispatched.length).toBe(1)
      expect(h.context.repositories.dispatch.listActive()).toHaveLength(1)
      await a.shutdown()
      await b.shutdown()
    } finally {
      disposeForgeContext(other)
    }
  })
})

describe('m6: worktree release policy', () => {
  it('a dirty superseded worktree is retained (never forced) and recorded as retained_dirty', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 2 })
    h.assignments.set('a')
    h.executor.on('a', { kind: 'fail', summary: 'flaky' }, { kind: 'succeed' })
    h.provisioner.releaseError = new ForgeErrorImpl('CONFLICT', 'Worktree has uncommitted changes')
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0].worktreeDisposition).toBeNull() // retained until superseded
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    const [first, second] = attempts(h, 'a')
    expect(first.worktreeDisposition).toBe('retained_dirty')
    expect(second).toMatchObject({ state: 'succeeded', worktreeDisposition: null })
    expect(h.task('a').worktreeId).toBe(second.worktreeId)
  })

  it('on a terminal workflow failed/cancelled worktrees are released; successful (review) ones are kept', async () => {
    const h = makeHarness()
    h.addTask({ id: 'ok', fileOwnership: ['ok.ts'] })
    h.addTask({ id: 'bad', maxAttempts: 1, fileOwnership: ['bad.ts'] })
    h.assignments.set('ok').set('bad')
    h.executor.on('bad', { kind: 'fail', summary: 'nope' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.provisioner.released).toEqual([]) // workflow still live (ok in review)
    scheduler.cancelWorkflow(h.workflowId, 'done for now')
    await scheduler.whenIdle()
    expect(h.provisioner.released).toEqual([attempts(h, 'bad')[0].worktreeId])
    expect(attempts(h, 'bad')[0].worktreeDisposition).toBe('released')
    expect(attempts(h, 'ok')[0].worktreeDisposition).toBeNull()
  })
})

describe('NITs', () => {
  it('RecoveryManager refuses to run while a scheduler for the same DB is live in-process', async () => {
    const h = makeHarness()
    const scheduler = h.scheduler({ ownerId: 'live' })
    const recovery = new RecoveryManager({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    let code: string | null = null
    try {
      recovery.recover()
    } catch (error) {
      code = error instanceof ForgeErrorImpl ? error.code : 'NON_FORGE'
    }
    expect(code).toBe('CONFLICT')
    await scheduler.shutdown()
    expect(recovery.recover().abandonedAttempts).toEqual([])
  })

  it('completeReview stamps completedAt from the injected clock', () => {
    const h = makeHarness()
    h.addTask({ id: 't1' })
    h.context.repositories.tasks.update('t1', { status: 'review' })
    const sm = new TaskStateMachine({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    expect(sm.completeReview('t1').task.completedAt).toBe(h.clock.now())
  })
})
