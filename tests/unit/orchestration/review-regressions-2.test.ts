/**
 * Independent QA re-review of task E1 fixes (c74293f) - reviewer tests ported
 * verbatim from ./.forge-docs/reviewer-rereview-test-E1.ts.md (only import
 * paths adjusted). [DEFECT] tests must pass after fix R1.
 *
 * Hunts for regressions introduced by the fixes: the new ready -> failed edge
 * (revokeRetry), capacity rejections with a null attempt, grace-window races
 * and worktree release of dirty trees. `[DEFECT]` = expected to fail against
 * c74293f (evidence for a finding); `[OK]` = passes (evidence a control holds).
 * Temp DBs / temp git repos only. No real agent execution.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import {
  WorktreeManagerProvisioner,
  type ActiveAssignment,
  type AssignmentLookup,
  type TaskExecutionInput,
  type TaskExecutionResult,
  type TaskExecutor,
} from '../../../electron/orchestration/ports'
import { ExecutionScheduler } from '../../../electron/orchestration/scheduler'
import { WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import { ApprovalService } from '../../../electron/security/approval-service'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { createGitFixture, removeDirectoryWithRetry } from '../../integration/git-worktrees/git-fixture'
import {
  assignment,
  disposeAll,
  FakeApprovalGate,
  makeHarness,
  waitFor,
  type Harness,
} from './execution-harness'

afterEach(disposeAll)

/** Executor whose every call is resolved / rejected by the test. */
class ScriptedExecutor implements TaskExecutor {
  readonly calls: Array<{
    input: TaskExecutionInput
    resolve(result: TaskExecutionResult): void
    reject(error: unknown): void
  }> = []
  start(input: TaskExecutionInput): Promise<TaskExecutionResult> {
    return new Promise((resolve, reject) => this.calls.push({ input, resolve, reject }))
  }
}

function attempts(h: Harness, taskId: string) {
  return h.context.repositories.dispatch.listByTask(taskId)
}

function workflowStatus(h: Harness) {
  return h.context.repositories.workflows.getById(h.workflowId)!.status
}

// ---------------------------------------------------------------------------
// revokeRetry / ready -> failed
// ---------------------------------------------------------------------------

describe('re-review: late non-retryable failures vs. newer attempts', () => {
  it('withdraws completed work when an earlier executor reports a violation during teardown', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 2 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 1 } }))
    const executor = new ScriptedExecutor()
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, abortGraceMs: 5_000 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls.length === 1)
    h.clock.advance(1_001)
    scheduler.detectStuck()
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls.length === 2)
    executor.calls[1].resolve({ outcome: 'succeeded', summary: 'ready for review' })
    await waitFor(() => h.task('a').status === 'review')
    h.context.repositories.tasks.transitionStatus('a', 'review', 'completed')
    executor.calls[0].reject(new ForgeErrorImpl('PERMISSION_DENIED', 'operation denied'))
    await scheduler.whenIdle()
    expect(attempts(h, 'a')[0].failureClass).toBe('security_violation')
    expect(h.task('a').status).toBe('failed')
    expect(workflowStatus(h)).toBe('failed')
  })

  it('[DEFECT] a late security violation of attempt 1 still stops retries after attempt 2 already failed and re-queued', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 4 } }))
    const executor = new ScriptedExecutor()
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, abortGraceMs: 5_000 })

    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls.length === 1)
    h.clock.advance(1_001)
    expect(scheduler.detectStuck().map((r) => r.retryScheduled)).toEqual([true]) // attempt 1 timed_out, in grace

    await scheduler.tick(h.workflowId) // attempt 2 starts while attempt 1 is still tearing down
    await waitFor(() => executor.calls.length === 2)
    executor.calls[1].resolve({ outcome: 'failed', summary: 'flaky' }) // retryable -> re-queued (attemptCount 2)
    await waitFor(() => attempts(h, 'a')[1]?.state === 'failed')
    expect(h.task('a')).toMatchObject({ status: 'ready', attemptCount: 2 })

    // attempt 1 now reports what it was doing when it was torn down
    executor.calls[0].reject(new ForgeErrorImpl('PERMISSION_DENIED', 'wrote outside its worktree'))
    await waitFor(() => attempts(h, 'a')[0].failureClass === 'security_violation')
    await scheduler.whenIdle()

    // The violation is recorded on attempt 1 ... but the task is still queued for attempt 3.
    expect.soft(h.task('a').status).toBe('failed')
    await scheduler.tick(h.workflowId)
    await scheduler.whenIdle()
    expect(executor.calls).toHaveLength(2)
  })

  it('[OK] a late security violation fails AND aborts a newer attempt that is already running (scheduler level)', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 4 } }))
    const executor = new ScriptedExecutor()
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, abortGraceMs: 200 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls.length === 1)
    h.clock.advance(1_001)
    scheduler.detectStuck()
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls.length === 2)

    executor.calls[0].reject(new ForgeErrorImpl('PERMISSION_DENIED', 'wrote outside its worktree'))
    await waitFor(() => executor.calls[1].input.signal.aborted)
    await scheduler.whenIdle()
    expect(attempts(h, 'a').map((x) => [x.state, x.failureClass])).toEqual([
      ['timed_out', 'security_violation'],
      ['failed', 'security_violation'],
    ])
    expect(h.task('a').status).toBe('failed')
    expect((await scheduler.tick(h.workflowId)).dispatched).toEqual([])
  })

  it('[OK] a revoked retry (ready -> failed) blocks dependents and the workflow', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5, fileOwnership: ['a.ts'] })
    h.addTask({ id: 'b', dependencies: ['a'], fileOwnership: ['b.ts'] })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 1_000, maxRetries: 4 } })).set('b')
    const executor = new ScriptedExecutor()
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, abortGraceMs: 2_000 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls.length === 1)
    h.clock.advance(1_001)
    scheduler.detectStuck()
    executor.calls[0].resolve({ outcome: 'failed', summary: 'blocked tool', failureClass: 'security_violation' })
    await scheduler.whenIdle()
    expect(h.task('a').status).toBe('failed')
    const tick = await scheduler.tick(h.workflowId)
    expect(tick.blocked).toEqual(['b'])
    expect(workflowStatus(h)).toBe('blocked')
    expect(executor.calls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Grace-window races
// ---------------------------------------------------------------------------

describe('re-review: grace-window races', () => {
  it('[OK] cancel during the timeout grace window wins: cancelled, never retried, late result ignored', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 20, maxRetries: 4 } }))
    const executor = new ScriptedExecutor()
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, abortGraceMs: 2_000 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls[0]?.input.signal.aborted === true) // local timeout fired; grace running
    expect(attempts(h, 'a')[0].state).toBe('running')

    scheduler.cancelWorkflow(h.workflowId, 'stop')
    executor.calls[0].resolve({ outcome: 'failed', summary: 'late', failureClass: 'security_violation' })
    await scheduler.whenIdle()
    expect(attempts(h, 'a').map((x) => x.state)).toEqual(['cancelled'])
    expect(h.task('a').status).toBe('cancelled')
    expect(executor.calls).toHaveLength(1)
  })

  it('[OK] shutdown during the grace window is bounded by the grace and settles the timeout', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', maxAttempts: 5 })
    h.assignments.set('a', assignment({ budgets: { timeoutMs: 20, maxRetries: 4 } }))
    const executor = new ScriptedExecutor()
    h.approveAndStart()
    const scheduler = h.scheduler({ executor, abortGraceMs: 300 })
    await scheduler.tick(h.workflowId)
    await waitFor(() => executor.calls[0]?.input.signal.aborted === true)
    const started = Date.now()
    expect(await scheduler.shutdown(5_000)).toBe(true)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(attempts(h, 'a')[0]).toMatchObject({ state: 'timed_out', failureClass: 'timeout' })
  })
})

// ---------------------------------------------------------------------------
// Capacity rejection with a null attempt
// ---------------------------------------------------------------------------

describe('re-review: capacity rejection inside the claim transaction', () => {
  it('[OK] a stale snapshot hitting the in-tx cap is skipped cleanly and dispatched once capacity frees', async () => {
    const h = makeHarness()
    h.addTask({ id: 'a', fileOwnership: ['a.ts'] })
    h.executor.defaultBehaviour = { kind: 'manual' }
    h.approveAndStart()

    // second workflow in the same project with a ready task 'x'
    const wf2 = h.context.repositories.workflows.create({ projectId: h.projectId, objective: 'other' })
    h.context.repositories.tasks.create({ id: 'x', workflowId: wf2.id, objective: 'x', taskType: 'coding', fileOwnership: ['x.ts'], maxAttempts: 3 })
    h.context.repositories.workflows.transitionStatus(wf2.id, 'planning', 'awaiting_approval')
    const gate = new FakeApprovalGate()
    gate.approved = true
    new WorkflowStateMachine({ database: h.context.database, repositories: h.context.repositories, approvalGate: gate }).startExecution(wf2.id)
    h.context.repositories.tasks.transitionStatus('x', 'pending', 'ready')

    // Another actor claims 'x' AFTER our snapshot was taken (inside decideDispatch).
    const other = new DispatchLedger({ database: h.context.database, repositories: h.context.repositories, clock: h.clock, globalConcurrency: 10 })
    let otherAttemptId: string | null = null
    const lookup: AssignmentLookup = {
      getActiveAssignment(taskId): ActiveAssignment {
        if (taskId === 'a' && !otherAttemptId) {
          otherAttemptId = other.claim({ taskId: 'x', attempt: 1, assignment: assignment(), leaseOwner: 'other' }).attempt!.id
        }
        return assignment({ assignmentId: `asg-${taskId}` })
      },
    }
    const scheduler = h.scheduler({ assignments: lookup, globalConcurrency: 1 })
    const first = await scheduler.tick(h.workflowId)
    expect(first.dispatched).toEqual([])
    expect(first.skipped).toEqual([expect.objectContaining({ taskId: 'a', reason: 'global_cap', detail: expect.stringContaining('capacity') })])
    expect(h.task('a')).toMatchObject({ status: 'ready', attemptCount: 0 })
    expect(attempts(h, 'a')).toHaveLength(0)
    expect(h.executor.calls).toHaveLength(0)

    other.settle({ attemptId: otherAttemptId!, state: 'cancelled' })
    const second = await scheduler.tick(h.workflowId)
    expect(second.dispatched.map((x) => x.taskId)).toEqual(['a'])
  })
})

// ---------------------------------------------------------------------------
// Worktree release of dirty trees (real git)
// ---------------------------------------------------------------------------

interface GitEnv {
  base: string
  context: ForgeContext
  manager: WorktreeManager
  provisioner: WorktreeManagerProvisioner
  workflowId: string
}
const gitEnvs: GitEnv[] = []

afterEach(async () => {
  while (gitEnvs.length > 0) {
    const env = gitEnvs.pop()!
    disposeForgeContext(env.context)
    await removeDirectoryWithRetry(env.base)
  }
})

async function makeGitEnv(): Promise<GitEnv> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e1-rereview-'))
  const source = path.join(base, 'source')
  await createGitFixture(source)
  const context = createForgeContext(path.join(base, 'user-data'))
  const project = context.repositories.projects.upsert({ name: 'Fixture', path: source })
  const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'release policy' })
  const manager = new WorktreeManager({
    repositories: context.repositories,
    events: context.events,
    logger: context.logger,
    approvals: new ApprovalService(context.repositories, context.events),
    rootDirectory: path.join(base, 'managed'),
    gitTimeoutMs: 10_000,
  })
  const provisioner = WorktreeManagerProvisioner.fromRepositories(manager, context.repositories)
  const env = { base, context, manager, provisioner, workflowId: workflow.id }
  gitEnvs.push(env)
  return env
}

describe('re-review: worktree release never destroys uncommitted work (real git)', () => {
  it('[OK] superseded dirty worktree is retained with its files; superseded clean worktree is removed', async () => {
    const env = await makeGitEnv()
    const repos = env.context.repositories
    repos.tasks.create({ id: 'dirty', workflowId: env.workflowId, objective: 'd', taskType: 'coding', fileOwnership: ['d.txt'], maxAttempts: 2 })
    repos.tasks.create({ id: 'clean', workflowId: env.workflowId, objective: 'c', taskType: 'coding', fileOwnership: ['c.txt'], maxAttempts: 2 })
    repos.workflows.transitionStatus(env.workflowId, 'planning', 'awaiting_approval')
    const gate = new FakeApprovalGate()
    gate.approved = true
    new WorkflowStateMachine({ database: env.context.database, repositories: repos, approvalGate: gate }).startExecution(env.workflowId)

    const seen = new Map<string, number>()
    const executor: TaskExecutor = {
      async start(input) {
        const n = (seen.get(input.taskId) ?? 0) + 1
        seen.set(input.taskId, n)
        if (n === 1 && input.taskId === 'dirty') fs.writeFileSync(path.join(input.worktreePath, 'evidence.txt'), 'agent output\n')
        return n === 1 ? { outcome: 'failed', summary: 'flaky' } : { outcome: 'succeeded', summary: 'ok' }
      },
    }
    // The attempt deadline also covers real `git worktree add` provisioning, so
    // give this retention test a generous budget; it does not test timeouts.
    const lookup: AssignmentLookup = {
      getActiveAssignment: (taskId) => assignment({ assignmentId: `asg-${taskId}`, budgets: { timeoutMs: 45_000 } }),
    }
    const scheduler = new ExecutionScheduler({
      database: env.context.database,
      repositories: repos,
      assignments: lookup,
      executor,
      provisioner: env.provisioner,
      approvalGate: gate,
      autoTick: false,
      backoff: { baseMs: 0, maxMs: 0, factor: 2 },
    })
    try {
      await scheduler.tick(env.workflowId)
      await scheduler.whenIdle()
      await scheduler.tick(env.workflowId) // retries provision new worktrees => first ones superseded
      await scheduler.whenIdle()
    } finally {
      await scheduler.shutdown()
    }

    const [dirty1, dirty2] = repos.dispatch.listByTask('dirty')
    const [clean1] = repos.dispatch.listByTask('clean')
    expect(dirty2.state).toBe('succeeded')
    expect(dirty1.worktreeDisposition).toBe('retained_dirty')
    expect(fs.readFileSync(path.join(dirty1.worktreePath!, 'evidence.txt'), 'utf8')).toBe('agent output\n')
    expect(repos.worktrees.getById(dirty1.worktreeId!)!.status).not.toBe('removed')
    expect(clean1.worktreeDisposition).toBe('released')
    expect(fs.existsSync(clean1.worktreePath!)).toBe(false)
  })
})
