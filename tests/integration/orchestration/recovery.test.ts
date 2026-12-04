import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import { RecoveryManager } from '../../../electron/orchestration/recovery-manager'
import { ExecutionScheduler } from '../../../electron/orchestration/scheduler'
import {
  assignment,
  disposeAll,
  FakeApprovalGate,
  FakeAssignments,
  FakeClock,
  FakeExecutor,
  FakeProvisioner,
  makeHarness,
  waitFor,
} from '../../unit/orchestration/execution-harness'

const dirs: string[] = []
afterEach(async () => {
  await disposeAll()
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e1-recovery-'))
  dirs.push(dir)
  return dir
}

describe('startup recovery after a simulated crash (temp DB file, close + reopen)', () => {
  it('abandons ownerless attempts, re-queues or fails their tasks, recomputes the workflow, and is idempotent', async () => {
    const dir = tempDir()

    // --- process 1: dispatch work, then die without settling anything ---------
    const h = makeHarness({ dbDir: dir })
    h.addTask({ id: 'running-retry', maxAttempts: 3, fileOwnership: ['a.ts'] })
    h.addTask({ id: 'running-last', maxAttempts: 1, fileOwnership: ['b.ts'] })
    h.addTask({ id: 'claimed', maxAttempts: 3, fileOwnership: ['c.ts'] })
    h.addTask({ id: 'provisioning', maxAttempts: 3, fileOwnership: ['d.ts'] })
    h.addTask({ id: 'done', maxAttempts: 3, fileOwnership: ['e.ts'] })
    h.assignments.set('running-retry').set('running-last').set('done')
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.executor.on('done', { kind: 'succeed' })
    h.approveAndStart()
    const scheduler = h.scheduler({ ownerId: 'process-1', globalConcurrency: 10 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => h.executor.pending.size === 2 && h.task('done').status === 'review')
    scheduler.tasks.completeReview('done')

    // two more attempts frozen mid-flight in 'claimed' and 'provisioning'
    const ledger = new DispatchLedger({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    ledger.claim({ taskId: 'claimed', attempt: 1, assignment: assignment(), leaseOwner: 'process-1' })
    const prov = ledger.claim({ taskId: 'provisioning', attempt: 1, assignment: assignment(), leaseOwner: 'process-1' })
    ledger.markProvisioning(prov.attempt.id)

    expect(h.context.repositories.dispatch.listActive().map((a) => a.state).sort()).toEqual([
      'claimed',
      'provisioning',
      'running',
      'running',
    ])
    await h.dispose() // stops timers, leaves attempts active, closes the DB file

    // --- process 2: reopen the same DB file and recover ----------------------
    const reopened = createForgeContext(dir)
    try {
      const executor = new FakeExecutor()
      const clock = new FakeClock()
      const recovery = new RecoveryManager({ database: reopened.database, repositories: reopened.repositories, clock })
      const eventsBefore = reopened.repositories.events.listByWorkflow(h.workflowId).length
      const attemptIdsBefore = reopened.repositories.dispatch.listByWorkflow(h.workflowId).map((a) => a.id).sort()
      const executorCallsBefore = h.executor.calls.length

      const report = recovery.recover()
      expect(report.abandonedAttempts).toHaveLength(4)
      expect(report.retriedTasks.sort()).toEqual(['claimed', 'provisioning', 'running-retry'])
      expect(report.failedTasks).toEqual(['running-last'])
      expect(report.workflowsRecomputed).toEqual([h.workflowId])

      const task = (id: string) => reopened.repositories.tasks.getById(id)!
      expect(task('running-retry')).toMatchObject({ status: 'ready', attemptCount: 1 })
      expect(task('claimed').status).toBe('ready')
      expect(task('provisioning').status).toBe('ready')
      expect(task('running-last').status).toBe('failed')
      expect(task('done').status).toBe('completed') // completed work is never touched
      expect(reopened.repositories.dispatch.listActive()).toHaveLength(0)
      expect(
        reopened.repositories.dispatch.listByWorkflow(h.workflowId).filter((a) => a.state === 'abandoned')
      ).toHaveLength(4)
      expect(reopened.repositories.workflows.getById(h.workflowId)!.status).toBe('executing')
      // recovery never executes anything: no new attempt rows, nothing active,
      // and process 1's executor saw no further calls
      expect(reopened.repositories.dispatch.listByWorkflow(h.workflowId).map((a) => a.id).sort()).toEqual(attemptIdsBefore)
      expect(reopened.repositories.dispatch.listActive()).toEqual([])
      expect(h.executor.calls).toHaveLength(executorCallsBefore)
      expect(executorCallsBefore).toBe(3) // running-retry, running-last, done (process 1 only)

      // idempotent: a second run changes nothing
      const eventsAfterFirst = reopened.repositories.events.listByWorkflow(h.workflowId).length
      expect(eventsAfterFirst).toBeGreaterThan(eventsBefore)
      const second = recovery.recover()
      expect(second).toEqual({ abandonedAttempts: [], retriedTasks: [], failedTasks: [], workflowsRecomputed: [] })
      expect(reopened.repositories.events.listByWorkflow(h.workflowId)).toHaveLength(eventsAfterFirst)

      // re-execution happens only through the scheduler, as a new attempt
      const assignments = new FakeAssignments().set('running-retry')
      const gate = new FakeApprovalGate()
      const next = new ExecutionScheduler({
        database: reopened.database,
        repositories: reopened.repositories,
        assignments,
        executor,
        provisioner: new FakeProvisioner(reopened, dir),
        approvalGate: gate,
        clock,
        ownerId: 'process-2',
        autoTick: false,
        backoff: { baseMs: 0, maxMs: 0, factor: 2 },
      })
      try {
        // recovery applied the default retry backoff (1s after attempt 1)
        const early = await next.tick(h.workflowId)
        expect(early.dispatched).toEqual([])
        expect(early.skipped).toContainEqual(expect.objectContaining({ taskId: 'running-retry', reason: 'backoff' }))
        expect(executor.calls).toHaveLength(0)

        clock.advance(1_000)
        const tick = await next.tick(h.workflowId)
        await next.whenIdle()
        expect(tick.dispatched.map((a) => [a.taskId, a.attempt, a.leaseOwner])).toEqual([['running-retry', 2, 'process-2']])
        expect(task('running-retry').status).toBe('review')
        expect(tick.skipped.map((s) => [s.taskId, s.reason]).sort()).toEqual([
          ['claimed', 'no_assignment'],
          ['provisioning', 'no_assignment'],
        ])
      } finally {
        await next.shutdown()
      }
    } finally {
      disposeForgeContext(reopened)
    }
  })

  it('skips attempts whose owner is still alive and recomputes nothing for them', async () => {
    const dir = tempDir()
    const h = makeHarness({ dbDir: dir })
    h.addTask({ id: 'a' })
    h.approveAndStart()
    h.context.repositories.tasks.transitionStatus('a', 'pending', 'ready')
    const ledger = new DispatchLedger({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    ledger.claim({ taskId: 'a', attempt: 1, assignment: assignment(), leaseOwner: 'alive-worker' })
    const report = new RecoveryManager({
      database: h.context.database,
      repositories: h.context.repositories,
      clock: h.clock,
      isOwnerAlive: (owner) => owner === 'alive-worker',
    }).recover()
    expect(report.abandonedAttempts).toEqual([])
    expect(h.task('a').status).toBe('running')
  })

  it('recovers a stale concurrent attempt while preserving its live sibling lease', async () => {
    const dir = tempDir()
    const h = makeHarness({ dbDir: dir })
    h.addTask({ id: 'stale-sibling', maxAttempts: 3, fileOwnership: ['stale.ts'] })
    h.addTask({ id: 'live-sibling', maxAttempts: 3, fileOwnership: ['live.ts'] })
    h.approveAndStart()
    h.context.repositories.tasks.transitionStatus('stale-sibling', 'pending', 'ready')
    h.context.repositories.tasks.transitionStatus('live-sibling', 'pending', 'ready')
    const ledger = new DispatchLedger({ database: h.context.database, repositories: h.context.repositories, clock: h.clock })
    const stale = ledger.claim({ taskId: 'stale-sibling', attempt: 1, assignment: assignment(), leaseOwner: 'crashed-worker' })
    const live = ledger.claim({ taskId: 'live-sibling', attempt: 1, assignment: assignment(), leaseOwner: 'live-worker' })
    expect(stale.created).toBe(true)
    expect(live.created).toBe(true)

    const report = new RecoveryManager({
      database: h.context.database,
      repositories: h.context.repositories,
      clock: h.clock,
      isOwnerAlive: (owner) => owner === 'live-worker',
    }).recover()

    expect(report.abandonedAttempts).toEqual([stale.attempt!.id])
    expect(report.retriedTasks).toEqual(['stale-sibling'])
    expect(report.workflowsRecomputed).toEqual([h.workflowId])
    expect(h.context.repositories.dispatch.getById(stale.attempt!.id)?.state).toBe('abandoned')
    expect(h.context.repositories.dispatch.getById(live.attempt!.id)?.state).toBe('claimed')
    expect(h.context.repositories.dispatch.listActive().map((attempt) => attempt.id)).toEqual([live.attempt!.id])
    expect(h.task('stale-sibling')).toMatchObject({ status: 'ready', attemptCount: 1 })
    expect(h.task('live-sibling').status).toBe('running')
    expect(h.context.repositories.workflows.getById(h.workflowId)?.status).toBe('executing')
  })
})
