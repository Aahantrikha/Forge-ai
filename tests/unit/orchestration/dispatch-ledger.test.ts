import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ForgeDatabase } from '../../../electron/persistence/database'
import { createRepositories } from '../../../electron/persistence/repositories'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import { TaskStateMachine } from '../../../electron/orchestration/task-state-machine'
import {
  computeRetryBackoffMs,
  dispatchIdempotencyKey,
  isRetryableFailure,
  DispatchFailureClassSchema,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { assignment, disposeAll, makeHarness, type Harness } from './execution-harness'

afterEach(disposeAll)

function ledgerFor(h: Harness, overrides: Partial<ConstructorParameters<typeof DispatchLedger>[0]> = {}): DispatchLedger {
  return new DispatchLedger({
    database: h.context.database,
    repositories: h.context.repositories,
    clock: h.clock,
    leaseMs: 1_000,
    backoff: { baseMs: 1_000, maxMs: 5_000, factor: 2 },
    ...overrides,
  })
}

function readyTask(h: Harness, id: string, maxAttempts = 3): void {
  h.addTask({ id, maxAttempts, fileOwnership: [`src/${id}.ts`] })
  h.context.repositories.tasks.transitionStatus(id, 'pending', 'ready')
}

function errorCode(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (error) {
    return error instanceof ForgeErrorImpl ? error.code : `raw:${(error as { code?: string }).code ?? String(error)}`
  }
}

describe('failure classification and backoff', () => {
  it('never retries cancellation or security/profile violations', () => {
    const retryable = DispatchFailureClassSchema.options.filter(isRetryableFailure)
    expect(retryable.sort()).toEqual(['abandoned', 'execution_failed', 'executor_error', 'provisioning_failed', 'timeout'])
  })

  it('computes capped exponential backoff', () => {
    const policy = { baseMs: 1_000, maxMs: 5_000, factor: 2 }
    expect([1, 2, 3, 4, 5].map((n) => computeRetryBackoffMs(n, policy))).toEqual([1_000, 2_000, 4_000, 5_000, 5_000])
    expect(computeRetryBackoffMs(10_000, policy)).toBe(5_000)
  })
})

describe('DispatchLedger.claim', () => {
  it('is atomic and idempotent per (task, attempt) key', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const asg = assignment()

    const first = ledger.claim({ taskId: 't1', attempt: 1, assignment: asg, leaseOwner: 'A' })
    expect(first.created).toBe(true)
    expect(first.attempt).toMatchObject({
      state: 'claimed',
      attempt: 1,
      idempotencyKey: dispatchIdempotencyKey('t1', 1),
      leaseOwner: 'A',
      leaseExpiresAt: h.clock.now() + 1_000,
      maxAttempts: 3,
      assignmentId: asg.assignmentId,
      profileId: asg.profileId,
    })
    expect(h.task('t1')).toMatchObject({ status: 'running', attemptCount: 1 })

    const second = ledger.claim({ taskId: 't1', attempt: 1, assignment: asg, leaseOwner: 'B' })
    expect(second.created).toBe(false)
    expect(second.attempt.id).toBe(first.attempt.id)
    expect(second.attempt.leaseOwner).toBe('A')
    expect(h.context.repositories.dispatch.listByTask('t1')).toHaveLength(1)
    expect(h.task('t1').attemptCount).toBe(1)
  })

  it('two connections racing on the same temp DB file: exactly one claim wins', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const other = new ForgeDatabase(path.join(h.dir, 'forge.db'))
    try {
      const otherRepos = createRepositories(other)
      const ledgerA = ledgerFor(h)
      const ledgerB = new DispatchLedger({ database: other, repositories: otherRepos, clock: h.clock, leaseMs: 1_000 })

      // Both schedulers took their decision from the same snapshot (attemptCount 0).
      const snapshotA = h.context.repositories.tasks.getById('t1')!
      const snapshotB = otherRepos.tasks.getById('t1')!
      expect(snapshotA.attemptCount).toBe(0)
      expect(snapshotB.attemptCount).toBe(0)

      const a = ledgerA.claim({ taskId: 't1', attempt: snapshotA.attemptCount + 1, assignment: assignment(), leaseOwner: 'A' })
      const b = ledgerB.claim({ taskId: 't1', attempt: snapshotB.attemptCount + 1, assignment: assignment(), leaseOwner: 'B' })
      expect([a.created, b.created]).toEqual([true, false])
      expect(b.attempt.id).toBe(a.attempt.id)
      expect(otherRepos.dispatch.listByTask('t1')).toHaveLength(1)

      // A stale task CAS from the second connection loses.
      expect(errorCode(() => otherRepos.tasks.transitionStatus('t1', snapshotB.status, 'running'))).toBe('CONFLICT')

      // The partial unique index forbids a second ACTIVE attempt even if a buggy caller skips the ledger.
      expect(
        errorCode(() =>
          otherRepos.dispatch.insertClaimed({
            workflowId: h.workflowId,
            taskId: 't1',
            attempt: 2,
            assignmentId: 'x',
            profileId: 'coder',
            profileVersion: 1,
            leaseOwner: 'B',
            leaseExpiresAt: 1,
            timeoutMs: 1,
            maxAttempts: 3,
            deadlineAt: 1,
          })
        )
      ).toMatch(/^raw:SQLITE_CONSTRAINT/)
    } finally {
      other.close()
    }
  })

  it('refuses dispatch unless the workflow is executing, not paused and not cancel-requested', () => {
    const h = makeHarness()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const claim = () => ledger.claim({ taskId: 't1', attempt: 1, assignment: assignment(), leaseOwner: 'A' })

    h.awaitApproval()
    h.gate.approved = true // plan approved, execution not started
    expect(errorCode(claim)).toBe('CONFLICT')

    h.context.repositories.workflows.update(h.workflowId, { status: 'executing', pausedAt: 1 })
    expect(errorCode(claim)).toBe('CONFLICT')
    h.context.repositories.workflows.update(h.workflowId, { pausedAt: null, cancelRequestedAt: 1 })
    expect(errorCode(claim)).toBe('CONFLICT')
    expect(h.context.repositories.dispatch.listByTask('t1')).toHaveLength(0)
    expect(h.task('t1').status).toBe('ready')
  })

  it('refuses stale attempt numbers, non-ready tasks and exhausted attempt budgets', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    h.addTask({ id: 't2' })
    const ledger = ledgerFor(h)
    expect(errorCode(() => ledger.claim({ taskId: 't1', attempt: 2, assignment: assignment(), leaseOwner: 'A' }))).toBe('CONFLICT')
    expect(errorCode(() => ledger.claim({ taskId: 't2', attempt: 1, assignment: assignment(), leaseOwner: 'A' }))).toBe('CONFLICT')
    h.context.repositories.tasks.update('t1', { attemptCount: 1 })
    const noRetries = assignment({ budgets: { maxRetries: 0 } })
    expect(errorCode(() => ledger.claim({ taskId: 't1', attempt: 2, assignment: noRetries, leaseOwner: 'A' }))).toBe('CONFLICT')
  })
})

describe('DispatchLedger leases, settle and retries', () => {
  function claimRunning(h: Harness, ledger: DispatchLedger, taskId: string, attempt = 1, asg = assignment()) {
    const { attempt: claimed } = ledger.claim({ taskId, attempt, assignment: asg, leaseOwner: 'A' })
    ledger.markProvisioning(claimed.id)
    return ledger.markRunning(claimed.id, 'provisioning')!
  }

  it('heartbeat renews the lease only for the owning, still-active attempt', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    h.clock.advance(600)
    expect(ledger.heartbeat(attempt.id, 'intruder')).toBe(false)
    expect(ledger.heartbeat(attempt.id, 'A')).toBe(true)
    expect(h.context.repositories.dispatch.getById(attempt.id)).toMatchObject({
      heartbeatAt: h.clock.now(),
      leaseExpiresAt: h.clock.now() + 1_000,
    })
    h.clock.advance(900)
    expect(ledger.expireLeases()).toHaveLength(0) // renewed lease still valid
  })

  it('lease expiry marks the attempt abandoned; task returns to ready with backoff', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    h.clock.advance(1_001)
    const [result] = ledger.expireLeases()
    expect(result.attempt).toMatchObject({ id: attempt.id, state: 'abandoned', failureClass: 'abandoned' })
    expect(result.retryScheduled).toBe(true)
    expect(result.retryNotBefore).toBe(h.clock.now() + 1_000)
    expect(h.task('t1').status).toBe('ready')
    expect(ledger.retryNotBefore('t1')).toBe(h.clock.now() + 1_000)
    expect(ledger.expireLeases()).toHaveLength(0) // idempotent
  })

  it('bounded retries with growing backoff, then final failure', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1', 3)
    const ledger = ledgerFor(h)
    const waits: Array<number | null> = []
    for (let n = 1; n <= 3; n += 1) {
      const attempt = claimRunning(h, ledger, 't1', n)
      const result = ledger.settle({ attemptId: attempt.id, state: 'failed', reason: `boom ${n}` })
      waits.push(result.retryNotBefore === null ? null : result.retryNotBefore - h.clock.now())
    }
    expect(waits).toEqual([1_000, 2_000, null])
    expect(h.task('t1')).toMatchObject({ status: 'failed', attemptCount: 3 })
    expect(h.task('t1').failureReason).toContain('execution_failed: boom 3')
    expect(errorCode(() => ledger.claim({ taskId: 't1', attempt: 4, assignment: assignment(), leaseOwner: 'A' }))).toBe('CONFLICT')
  })

  it('clears stale task summaries on dispatch failure while retaining the attempt result', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    h.context.repositories.tasks.update('t1', { resultSummary: 'earlier successful attempt' })

    const settled = ledger.settle({ attemptId: attempt.id, state: 'failed', reason: 'provider quota', summary: 'Provider quota exceeded.' })

    expect(settled.task).toMatchObject({ status: 'ready', resultSummary: null })
    expect(settled.attempt.resultSummary).toBe('Provider quota exceeded.')
  })

  it('clears a stale task summary when an active attempt is cancelled', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    h.context.repositories.tasks.update('t1', { resultSummary: 'earlier successful attempt' })

    const [settled] = ledger.cancelActiveForTask('t1', 'user cancelled')

    expect(settled.attempt.id).toBe(attempt.id)
    expect(settled.task).toMatchObject({ status: 'cancelled', resultSummary: null })
  })

  it.each(['security_violation', 'profile_violation'] as const)('never retries a %s', (failureClass) => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1', 5)
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    const result = ledger.settle({ attemptId: attempt.id, state: 'failed', failureClass, reason: 'denied' })
    expect(result.retryScheduled).toBe(false)
    expect(result.attempt.failureClass).toBe(failureClass)
    expect(h.task('t1').status).toBe('failed')
  })

  it('never retries after workflow cancellation was requested', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1', 5)
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    h.context.repositories.workflows.update(h.workflowId, { cancelRequestedAt: h.clock.now() })
    expect(ledger.settle({ attemptId: attempt.id, state: 'timed_out' }).retryScheduled).toBe(false)
    expect(h.task('t1').status).toBe('failed')
  })

  it('success moves the task to review (not completed); late results after cancel are ignored', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    readyTask(h, 't2')
    const ledger = ledgerFor(h)
    const ok = claimRunning(h, ledger, 't1')
    expect(ledger.settle({ attemptId: ok.id, state: 'succeeded', summary: 'did it' }).task).toMatchObject({
      status: 'review',
      resultSummary: 'did it',
    })

    const cancelled = claimRunning(h, ledger, 't2')
    ledger.cancelActiveForTask('t2', 'user cancelled')
    expect(h.task('t2').status).toBe('cancelled')
    const late = ledger.settle({ attemptId: cancelled.id, state: 'succeeded', summary: 'too late' })
    expect(late.settled).toBe(false)
    expect(h.context.repositories.dispatch.getById(cancelled.id)!.state).toBe('cancelled')
    expect(h.task('t2').status).toBe('cancelled')
  })

  it('clears the task summary when verification rejects a successful attempt but keeps attempt history', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h)
    const attempt = claimRunning(h, ledger, 't1')
    ledger.settle({ attemptId: attempt.id, state: 'succeeded', summary: 'Committed 1 file(s); awaiting verification.' })

    const tasks = new TaskStateMachine({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    tasks.rejectReview('t1', 'verification failed')

    expect(h.task('t1')).toMatchObject({ status: 'failed', resultSummary: null, failureReason: 'verification failed' })
    expect(h.context.repositories.dispatch.getById(attempt.id)?.resultSummary).toContain('awaiting verification')
  })

  it('overdue running attempts time out', () => {
    const h = makeHarness()
    h.approveAndStart()
    readyTask(h, 't1')
    const ledger = ledgerFor(h, { leaseMs: 1_000_000 })
    const attempt = claimRunning(h, ledger, 't1', 1, assignment({ budgets: { timeoutMs: 500 } }))
    expect(attempt.deadlineAt).toBe(h.clock.now() + 500)
    h.clock.advance(501)
    const [result] = ledger.expireOverdue()
    expect(result.attempt).toMatchObject({ state: 'timed_out', failureClass: 'timeout' })
    expect(h.task('t1').status).toBe('ready')
  })
})
