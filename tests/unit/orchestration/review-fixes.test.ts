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
import { classifyReleaseError } from '../../../electron/orchestration/scheduler'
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

    let cleared = false
    const earlier = scheduler.waitForEarlierAttempts('a', 2).then(() => { cleared = true })
    await scheduler.waitForEarlierAttempts('a', 1) // excludes the current attempt
    await scheduler.waitForEarlierAttempts('other', 2)
    expect(cleared).toBe(false)
    h.executor.pending.get('a')!.resolve({ outcome: 'failed', summary: 'wrote outside worktree', failureClass: 'security_violation' })
    await earlier
    expect(h.task('a').status).toBe('failed')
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

  it.each(['executing', 'integration_review', 'awaiting_merge_approval'] as const)(
    'invalidates verified completion and fails a workflow in %s on a late non-retryable failure',
    (status) => {
      const h = makeHarness()
      h.approveAndStart()
      readyTask(h, 't1', undefined, 5)
      const ledger = ledgerFor(h)
      const claim = (attempt: number) => ledger.claim({ taskId: 't1', attempt, assignment: assignment(), leaseOwner: 'A' }).attempt!
      const first = claim(1)
      ledger.settle({ attemptId: first.id, state: 'abandoned' })
      h.clock.advance(1_000)
      const second = claim(2)
      ledger.markRunning(second.id, 'claimed')
      ledger.settle({ attemptId: second.id, state: 'succeeded', summary: 'done' })
      const { tasks, workflows } = h.context.repositories
      tasks.transitionStatus('t1', 'review', 'completed')
      if (status !== 'executing') workflows.transitionStatus(h.workflowId, 'executing', 'integration_review')
      if (status === 'awaiting_merge_approval') workflows.transitionStatus(h.workflowId, 'integration_review', status)
      ledger.revokeRetry(first.id, 'security_violation', 'late refusal')
      expect(h.task('t1')).toMatchObject({ status: 'failed', resultSummary: null, failureReason: expect.stringContaining('security_violation') })
      expect(workflowStatus(h)).toBe('failed')
    }
  )

  it('rejects a saved ready task whose older attempt was reclassified as a policy violation', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 'legacy', undefined, 5)
    const ledger = ledgerFor(h)
    const claim = (attempt: number) => ledger.claim({ taskId: 'legacy', attempt, assignment: assignment(), leaseOwner: 'A' })
    const first = claim(1).attempt!
    ledger.settle({ attemptId: first.id, state: 'abandoned' })
    h.clock.advance(1_000)
    ledger.settle({ attemptId: claim(2).attempt!.id, state: 'abandoned' })
    h.context.repositories.dispatch.reclassifyTerminal(first.id, 'profile_violation', 'legacy result', h.clock.now())
    h.clock.advance(5_000)
    expect(() => claim(3)).toThrow('policy violation')
    expect(attempts(h, 'legacy')).toHaveLength(2)
  })

  it.each(['ready', 'review'] as const)('repairs a saved %s policy violation before allocating the last slot', async (savedStatus) => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 'legacy', undefined, 5)
    const ledger = ledgerFor(h)
    const first = ledger.claim({ taskId: 'legacy', attempt: 1, assignment: assignment(), leaseOwner: 'A' }).attempt!
    ledger.settle({ attemptId: first.id, state: 'abandoned' })
    if (savedStatus === 'review') {
      h.clock.advance(1_000)
      const second = ledger.claim({ taskId: 'legacy', attempt: 2, assignment: assignment(), leaseOwner: 'A' }).attempt!
      ledger.markRunning(second.id, 'claimed')
      ledger.settle({ attemptId: second.id, state: 'succeeded', summary: 'stale success' })
    }
    h.context.repositories.dispatch.reclassifyTerminal(first.id, 'profile_violation', 'legacy result', h.clock.now())
    h.addTask({ id: 'dependent', dependencies: ['legacy'] })
    h.addTask({ id: 'valid', fileOwnership: ['src/valid.ts'] })
    h.assignments.set('legacy').set('valid')
    h.clock.advance(5_000)
    const scheduler = h.scheduler({ globalConcurrency: 1 })
    const tick = await scheduler.tick(h.workflowId)
    expect(tick.dispatched.map((attempt) => attempt.taskId)).toEqual(['valid'])
    expect(h.task('legacy')).toMatchObject({ status: 'failed', resultSummary: null })
    expect(h.task('dependent').status).toBe('blocked')
    await scheduler.whenIdle()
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
      // NOTE (re-review NIT-2): tick() has no await before its claims, so A
      // finishes before B snapshots; this asserts the end-to-end outcome only.
      // The in-transaction cap itself is proven by the ledger test above and by
      // review-regressions-2 "a stale snapshot hitting the in-tx cap…".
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

describe('re-review R1: a non-retryable class for ANY older attempt stops the task', () => {
  function failedTwiceThenQueued(h: Harness) {
    h.approveAndStart()
    readyTask(h, 't1', undefined, 5)
    const ledger = ledgerFor(h)
    const first = ledger.claim({ taskId: 't1', attempt: 1, assignment: assignment(), leaseOwner: 'A' }).attempt!
    ledger.settle({ attemptId: first.id, state: 'timed_out' })
    h.clock.advance(1_000)
    const second = ledger.claim({ taskId: 't1', attempt: 2, assignment: assignment(), leaseOwner: 'A' }).attempt!
    return { ledger, first, second }
  }

  it('ready with a HIGHER attemptCount (a later attempt already failed and re-queued) -> failed', () => {
    const h = makeHarness()
    const { ledger, first, second } = failedTwiceThenQueued(h)
    ledger.settle({ attemptId: second.id, state: 'failed', reason: 'flaky' })
    expect(h.task('t1')).toMatchObject({ status: 'ready', attemptCount: 2 })

    const result = ledger.revokeRetry(first.id, 'security_violation', 'late PERMISSION_DENIED')
    expect(result).toMatchObject({ revokedRetry: true, failedNewerAttemptId: null })
    expect(h.task('t1').status).toBe('failed')
    expect(h.task('t1').failureReason).toContain('security_violation: attempt 1 reported security_violation')
    expect(h.context.repositories.dispatch.getById(first.id)).toMatchObject({ failureClass: 'security_violation', retryNotBefore: null })
    expect(() => ledger.claim({ taskId: 't1', attempt: 3, assignment: assignment(), leaseOwner: 'A' })).toThrow(ForgeErrorImpl)
  })

  it('review (a later attempt succeeded) -> review -> failed with the classified reason', () => {
    const h = makeHarness()
    const { ledger, first, second } = failedTwiceThenQueued(h)
    ledger.markProvisioning(second.id)
    ledger.markRunning(second.id, 'provisioning')
    ledger.settle({ attemptId: second.id, state: 'succeeded', summary: 'done' })
    expect(h.task('t1').status).toBe('review')

    const result = ledger.revokeRetry(first.id, 'profile_violation', 'tool outside profile')
    expect(result).toMatchObject({ failedReview: true, revokedRetry: false })
    expect(h.task('t1')).toMatchObject({ status: 'failed' })
    expect(h.task('t1').failureReason).toBe('profile_violation: attempt 1 reported profile_violation: tool outside profile')
    const audit = h.context.repositories.events.listByWorkflow(h.workflowId).filter((e) => e.type === 'task:updated').at(-1)!
    expect(audit.payload).toMatchObject({ from: 'review', status: 'failed', reason: 'review rejected: profile_violation' })
  })

  it('scheduler level: a late violation of attempt 1 fails a task that a later attempt moved to review', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 4 } }))
    h.executor.on('a', { kind: 'manual' }, { kind: 'succeed' })
    h.approveAndStart()
    const scheduler = h.scheduler({ abortGraceMs: 5_000 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))
    const firstCall = h.executor.pending.get('a')!
    h.clock.advance(1_001)
    scheduler.detectStuck() // attempt 1 timed_out (in grace), retry queued
    await scheduler.tick(h.workflowId) // attempt 2 succeeds -> review
    await waitFor(() => h.task('a').status === 'review')
    firstCall.reject(new ForgeErrorImpl('PERMISSION_DENIED', 'wrote outside its worktree'))
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('failed')
    expect(attempts(h, 'a').map((x) => [x.state, x.failureClass])).toEqual([
      ['timed_out', 'security_violation'],
      ['succeeded', null],
    ])
  })
})

describe('re-review R3: exhausted ready tasks are not progress', () => {
  it('a manually retried task with no attempts left blocks the workflow (and dooms dependents)', () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 2 })
    h.addTask({ id: 'b', dependencies: ['a'] })
    h.approveAndStart()
    h.context.repositories.tasks.update('a', { status: 'ready', attemptCount: 2 }) // human retry after final failure
    const machine = new WorkflowStateMachine({ database: h.context.database, repositories: h.context.repositories, approvalGate: h.gate })
    machine.recompute(h.workflowId)
    expect(workflowStatus(h)).toBe('blocked')
  })

  it('exhaustion also honours the attempt bound snapshotted at claim time (budgets.maxRetries)', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { maxRetries: 0 } })) // effective bound 1
    h.executor.on('a', { kind: 'fail', summary: 'x' })
    h.approveAndStart()
    const scheduler = h.scheduler()
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(h.task('a')).toMatchObject({ status: 'failed', attemptCount: 1 })
    scheduler.tasks.transition('a', 'failed', 'ready', { reason: 'human retry' })
    scheduler.workflows.recompute(h.workflowId)
    expect(workflowStatus(h)).toBe('blocked')
    expect(canMakeProgress([h.task('a')], () => true)).toBe(false)
    expect(canMakeProgress([h.task('a')])).toBe(true)
  })
})

describe('re-review NIT-1: release error classification', () => {
  it('only dirty-worktree refusals are retained_dirty', () => {
    expect(classifyReleaseError(new ForgeErrorImpl('CONFLICT', 'Worktree has uncommitted changes; cleanup requires force authorization.', { gitState: 'modified' }))).toBe('retained_dirty')
    expect(classifyReleaseError(new ForgeErrorImpl('APPROVAL_REQUIRED', 'Force cleanup requires approval'))).toBe('retained_dirty')
    expect(classifyReleaseError(new ForgeErrorImpl('CONFLICT', 'Worktree has already been removed.'))).toBe('released')
    expect(classifyReleaseError(new ForgeErrorImpl('CONFLICT', 'Branch name is already in use.'))).toBe('release_failed')
    expect(classifyReleaseError(new ForgeErrorImpl('NOT_FOUND', 'Worktree is not registered.'))).toBe('release_failed')
    expect(classifyReleaseError(new Error('EBUSY'))).toBe('release_failed')
  })
})

describe('NITs', () => {
  it('RecoveryManager refuses while an in-process scheduler holds a live lease; idle/expired registrations do not block', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a' })
    h.assignments.set('a')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()
    const recovery = new RecoveryManager({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    const codeOf = () => {
      try {
        recovery.recover()
        return null
      } catch (error) {
        return error instanceof ForgeErrorImpl ? error.code : 'NON_FORGE'
      }
    }

    // NIT-3: registered but idle (never shut down) => does not block recovery
    const idle = h.scheduler({ ownerId: 'idle-never-shut-down' })
    expect(codeOf()).toBeNull()

    // live work with an unexpired lease => refused
    const busy = h.scheduler({ ownerId: 'busy', leaseMs: 60_000 })
    await busy.tick(h.workflowId)
    await waitFor(() => h.executor.pending.has('a'))
    expect(codeOf()).toBe('CONFLICT')
    expect(attempts(h, 'a')[0].state).toBe('running') // untouched

    // lease expired (owner stopped heart-beating) => recovery may abandon it
    h.clock.advance(60_001)
    expect(recovery.recover().abandonedAttempts).toEqual([attempts(h, 'a')[0].id])
    await busy.shutdown()
    await idle.shutdown()
  })

  it('completeReview stamps completedAt from the injected clock', () => {
    const h = makeHarness()
    h.addTask({ id: 't1' })
    h.context.repositories.tasks.update('t1', { status: 'review' })
    const sm = new TaskStateMachine({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    expect(sm.completeReview('t1').task.completedAt).toBe(h.clock.now())
  })
})
