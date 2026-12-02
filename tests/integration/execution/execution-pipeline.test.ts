/**
 * E2 integration: scheduler -> provisioner (real git worktree) -> AgentTaskExecutor
 * -> scripted model calling Forge tools through the real mediator + tool server
 * -> Forge-owned commit -> ledger settle. Temp git repo + temp DB.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAssignmentLookup } from '../../../electron/agents/profiles/assignment-service'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import { WorktreeManagerProvisioner } from '../../../electron/orchestration/ports'
import { createE2Harness, waitUntil, type E2Harness } from './e2-harness'
import { runGit } from '../git-worktrees/git-fixture'

const harnesses: E2Harness[] = []

async function harness(): Promise<E2Harness> {
  const created = await createE2Harness()
  harnesses.push(created)
  return created
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose()
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('E2 execution pipeline (scheduler -> executor -> worktree -> commit)', () => {
  it('runs an assigned task end to end and commits the agent change on the task branch', async () => {
    const h = await harness()
    const profile = h.createProfile()
    h.addTask({ id: 'task-1', objective: 'Add the greeting module', fileOwnership: ['src/**'] })
    h.assign('task-1', profile.id)
    h.provider.script('task-1', async (ctx) => {
      expect((await ctx.tool('write_file', { path: 'src/greeting.ts', content: 'export const hi = "hi"\n' })).isError).toBe(false)
      return 'Added src/greeting.ts.'
    })

    const services = h.services()
    expect(services.recoveryReport.abandonedAttempts).toEqual([])
    await services.scheduler.startExecution(h.workflowId)
    await services.scheduler.whenIdle()

    const task = h.context.repositories.tasks.getById('task-1')!
    expect(task.status).toBe('review')
    expect(task.resultSummary).toContain('Committed 1 file(s)')
    const [attempt] = h.context.repositories.dispatch.listByTask('task-1')
    expect(attempt.state).toBe('succeeded')
    const facts = h.context.repositories.dispatch.getAttemptResult(attempt.id)!
    expect(facts.changedFiles).toEqual(['src/greeting.ts'])
    const worktree = h.context.repositories.worktrees.getById(attempt.worktreeId!)!
    // The commit lives on the task branch of the user's repository, not on main.
    expect((await runGit(h.repo.root, 'rev-parse', worktree.branch)).trim()).toBe(facts.headCommit)
    expect((await runGit(h.repo.root, 'rev-parse', 'main')).trim()).toBe(facts.baseCommit)
    expect(await runGit(h.repo.root, 'show', `${worktree.branch}:src/greeting.ts`)).toContain('export const hi')
    expect(fs.existsSync(path.join(h.repo.root, 'src', 'greeting.ts'))).toBe(false)
  }, 90_000)

  it('runs two independent tasks concurrently in two worktrees; both make progress through the serialized mediator', async () => {
    const h = await harness()
    const profile = h.createProfile()
    h.addTask({ id: 'task-a', fileOwnership: ['src/a/**'] })
    h.addTask({ id: 'task-b', fileOwnership: ['src/b/**'] })
    h.assign('task-a', profile.id)
    h.assign('task-b', profile.id)
    const started = new Set<string>()
    const timeline: string[] = []
    const both = deferred()
    for (const [id, dir] of [
      ['task-a', 'a'],
      ['task-b', 'b'],
    ] as const) {
      h.provider.script(id, async (ctx) => {
        expect((await ctx.tool('write_file', { path: `src/${dir}/one.ts`, content: dir })).isError).toBe(false)
        timeline.push(`${id}:one`)
        started.add(id)
        if (started.size === 2) both.resolve()
        // Neither finishes until the other has also made progress: proves overlap.
        await Promise.race([both.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no overlap')), 20_000))])
        for (let index = 0; index < 3; index += 1) {
          expect((await ctx.tool('write_file', { path: `src/${dir}/more${index}.ts`, content: `${dir}${index}` })).isError).toBe(false)
          timeline.push(`${id}:more${index}`)
        }
        return `${id} done`
      })
    }

    const services = h.services()
    const tick = await services.scheduler.startExecution(h.workflowId)
    expect(tick.dispatched.map((attempt) => attempt.taskId).sort()).toEqual(['task-a', 'task-b'])
    await services.scheduler.whenIdle()

    expect(h.context.repositories.tasks.getById('task-a')?.status).toBe('review')
    expect(h.context.repositories.tasks.getById('task-b')?.status).toBe('review')
    const [a] = h.context.repositories.dispatch.listByTask('task-a')
    const [b] = h.context.repositories.dispatch.listByTask('task-b')
    expect(a.worktreeId).not.toBe(b.worktreeId)
    expect(a.worktreePath).not.toBe(b.worktreePath)
    const factsA = h.context.repositories.dispatch.getAttemptResult(a.id)!
    const factsB = h.context.repositories.dispatch.getAttemptResult(b.id)!
    expect(factsA.changedFiles).toEqual(['src/a/more0.ts', 'src/a/more1.ts', 'src/a/more2.ts', 'src/a/one.ts'])
    expect(factsB.changedFiles).toEqual(['src/b/more0.ts', 'src/b/more1.ts', 'src/b/more2.ts', 'src/b/one.ts'])
    expect(factsA.agentId).not.toBe(factsB.agentId)
    // Both agents were in flight at the same time: each one's first write precedes the other's last.
    expect(timeline.indexOf('task-a:one')).toBeLessThan(timeline.indexOf('task-b:more2'))
    expect(timeline.indexOf('task-b:one')).toBeLessThan(timeline.indexOf('task-a:more2'))
    expect(timeline).toHaveLength(8)
  }, 120_000)

  it('a dependent task waits until its dependency is verified (completed), then runs', async () => {
    const h = await harness()
    const profile = h.createProfile()
    h.addTask({ id: 'dep-a', fileOwnership: ['src/a/**'] })
    h.addTask({ id: 'dep-b', fileOwnership: ['src/b/**'], dependencies: ['dep-a'] })
    h.assign('dep-a', profile.id)
    h.assign('dep-b', profile.id)
    const releaseA = deferred()
    h.provider.script('dep-a', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/a/x.ts', content: 'a' })
      await releaseA.promise
      return 'a done'
    })
    h.provider.script('dep-b', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/b/x.ts', content: 'b' })
      return 'b done'
    })

    const services = h.services()
    const first = await services.scheduler.startExecution(h.workflowId)
    expect(first.dispatched.map((attempt) => attempt.taskId)).toEqual(['dep-a'])
    await waitUntil(() => h.provider.prompts.length === 1, 20_000, 'dep-a prompted')
    expect(h.context.repositories.dispatch.listByTask('dep-b')).toEqual([])
    expect(h.context.repositories.tasks.getById('dep-b')?.status).toBe('pending')

    releaseA.resolve()
    await services.scheduler.whenIdle()
    expect(h.context.repositories.tasks.getById('dep-a')?.status).toBe('review')
    // Review is not completion: the dependent still waits.
    await services.scheduler.tick(h.workflowId)
    expect(h.context.repositories.dispatch.listByTask('dep-b')).toEqual([])

    const worktreeCount = h.context.repositories.worktrees.listActive().length
    const provisioner = WorktreeManagerProvisioner.fromRepositories(h.worktreeManager, h.context.repositories)
    await expect(provisioner.provision(h.workflowId, 'dep-b', 'coding')).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(h.context.repositories.worktrees.listActive()).toHaveLength(worktreeCount)

    // This scheduler-only test doesn't install the full verification pipeline;
    // seed the durable passed-verification record it requires before the
    // dependent can consume dep-a's output.
    const [attemptA] = h.context.repositories.dispatch.listByTask('dep-a')
    const resultA = h.context.repositories.dispatch.getAttemptResult(attemptA.id)!
    const verification = h.context.repositories.verification.startRun({
      workflowId: h.workflowId,
      taskId: 'dep-a',
      attemptId: attemptA.id,
      integrationRunId: null,
      scope: 'task',
      worktreePath: attemptA.worktreePath!,
      baseCommit: resultA.baseCommit!,
      headCommit: resultA.headCommit!,
      implementerAgentId: resultA.agentId,
    })
    h.context.repositories.verification.updateRun(verification.id, { status: 'passed', finishedAt: Date.now() })
    services.scheduler.tasks.completeReview('dep-a')
    const next = await services.scheduler.tick(h.workflowId)
    expect(next.dispatched.map((attempt) => attempt.taskId)).toEqual(['dep-b'])
    await services.scheduler.whenIdle()
    expect(h.context.repositories.tasks.getById('dep-b')?.status).toBe('review')
    const [attemptB] = h.context.repositories.dispatch.listByTask('dep-b')
    expect(h.context.repositories.dispatch.getAttemptResult(attemptB.id)?.changedFiles).toEqual(['src/b/x.ts'])
  }, 120_000)

  it('a retry uses a NEW agent instance and a NEW model session (never resumes the old one)', async () => {
    const h = await harness()
    const profile = h.createProfile({ budgets: { tokenBudget: 100_000, timeoutMs: 60_000, maxRetries: 1 } })
    h.addTask({ id: 'task-retry', fileOwnership: ['src/**'], maxAttempts: 2 })
    h.assign('task-retry', profile.id)
    let runs = 0
    h.provider.script('task-retry', async (ctx) => {
      runs += 1
      if (runs === 1) throw new Error('transient model failure')
      await ctx.tool('write_file', { path: 'src/second.ts', content: '2' })
      return 'second attempt done'
    })
    const services = h.services()
    await services.scheduler.startExecution(h.workflowId)
    await waitUntil(() => h.context.repositories.dispatch.listByTask('task-retry').length === 2, 30_000, 'retry dispatched')
    await services.scheduler.whenIdle()

    const [first, second] = h.context.repositories.dispatch.listByTask('task-retry')
    expect(first.state).toBe('failed')
    expect(first.failureClass).toBe('execution_failed')
    expect(second.state).toBe('succeeded')
    const factsFirst = h.context.repositories.dispatch.getAttemptResult(first.id)!
    const factsSecond = h.context.repositories.dispatch.getAttemptResult(second.id)!
    expect(factsFirst.agentId).not.toBe(factsSecond.agentId)
    const agentFirst = h.context.repositories.agents.getById(factsFirst.agentId!)!
    const agentSecond = h.context.repositories.agents.getById(factsSecond.agentId!)!
    expect(agentFirst.modelSessionId).not.toBe(agentSecond.modelSessionId)
    expect(['failed', 'terminated']).toContain(agentFirst.status)
    expect(agentSecond.status).toBe('completed')
    expect(new Set(h.provider.prompts.map((prompt) => prompt.sessionId)).size).toBe(2)
    expect(factsSecond.changedFiles).toEqual(['src/second.ts'])
  }, 120_000)

  it('cancelling a running task aborts the agent run and commits nothing', async () => {
    const h = await harness()
    h.addTask({ id: 'task-cancel', fileOwnership: ['src/**'] })
    h.assign('task-cancel', h.createProfile().id)
    h.provider.script('task-cancel', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/wip.ts', content: 'wip' })
      await ctx.whenAborted
      return 'unreachable'
    })
    const services = h.services()
    await services.scheduler.startExecution(h.workflowId)
    await waitUntil(() => h.context.repositories.dispatch.getAttemptResult(h.context.repositories.dispatch.listByTask('task-cancel')[0]?.id ?? '')?.agentId != null, 20_000, 'agent')
    const [attempt] = h.context.repositories.dispatch.listByTask('task-cancel')
    await waitUntil(() => fs.existsSync(path.join(attempt.worktreePath!, 'src', 'wip.ts')), 20_000, 'wip write')
    await services.scheduler.cancelTask('task-cancel', 'user cancelled')
    await services.scheduler.whenIdle()

    const settled = h.context.repositories.dispatch.getById(attempt.id)!
    expect(settled.state).toBe('cancelled')
    expect(h.context.repositories.tasks.getById('task-cancel')?.status).toBe('cancelled')
    const facts = h.context.repositories.dispatch.getAttemptResult(attempt.id)!
    expect(facts.headCommit).toBeNull()
    expect((await runGit(attempt.worktreePath!, 'rev-parse', 'HEAD')).trim()).toBe(facts.baseCommit)
    expect(h.context.repositories.agents.getById(facts.agentId!)?.status).toBe('terminated')
    expect(h.provider.cancelled).toHaveLength(1)
  }, 90_000)

  it('wiring runs startup recovery before the scheduler exists and requires the plan approval gate', async () => {
    const h = await harness()
    h.addTask({ id: 'task-stale', fileOwnership: ['src/**'], maxAttempts: 2 })
    h.assign('task-stale', h.createProfile({ budgets: { tokenBudget: 100_000, timeoutMs: 60_000, maxRetries: 1 } }).id)
    h.context.repositories.tasks.transitionStatus('task-stale', 'pending', 'ready')
    h.startWorkflow()
    // An attempt left active by a previous process (dead lease owner).
    const ledger = new DispatchLedger({ database: h.context.database, repositories: h.context.repositories })
    const active = createAssignmentLookup(h.context.repositories.taskAssignments).getActiveAssignment('task-stale')!
    const stale = ledger.claim({ taskId: 'task-stale', attempt: 1, assignment: active, leaseOwner: 'previous-process' })
    expect(stale.created).toBe(true)

    h.provider.script('task-stale', async () => 'recovered and re-run')
    const services = h.services()
    expect(services.recoveryReport.abandonedAttempts).toEqual([stale.attempt!.id])
    expect(h.context.repositories.dispatch.getById(stale.attempt!.id)?.state).toBe('abandoned')
    await services.scheduler.tick(h.workflowId)
    await services.scheduler.whenIdle()
    expect(h.context.repositories.dispatch.listByTask('task-stale').map((attempt) => attempt.state)).toEqual(['abandoned', 'succeeded'])

    expect(() =>
      h.services({ planApprovalGate: undefined as never })
    ).toThrow(/plan approval gate/)
  }, 90_000)
})
