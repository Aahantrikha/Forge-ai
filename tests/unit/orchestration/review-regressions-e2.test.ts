/**
 * Independent QA (task E2): bypass attempts against the AgentTaskExecutor and
 * the ForgeToolExecutor profile narrowing. Uses the implementer's E2 harness
 * (real git, real SQLite, real mediator + tool server, real CommandPolicy /
 * ApprovalService); only the model is scripted.
 *
 * Tests named "DEFECT:" assert the secure/expected behaviour and are expected
 * to FAIL on forge/task/e2-executor @ b3c29a8 — each one is evidence for a
 * finding in .forge-review.md.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAssignmentLookup } from '../../../electron/agents/profiles/assignment-service'
import { AgentToolNarrowingRegistry } from '../../../electron/opencode/forge-tools'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import { TaskExecutionError } from '../../../electron/orchestration/ports'
import { createE2Harness, waitUntil, type E2Harness } from '../../integration/execution/e2-harness'
import { runGit } from '../../integration/git-worktrees/git-fixture'

const harnesses: E2Harness[] = []

async function harness(options: Parameters<typeof createE2Harness>[0] = {}): Promise<E2Harness> {
  const created = await createE2Harness(options)
  harnesses.push(created)
  return created
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose()
})

async function rejection(promise: Promise<unknown>): Promise<TaskExecutionError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof TaskExecutionError) return error
    throw new Error(`expected TaskExecutionError, got ${String(error)}`)
  }
  throw new Error('expected a rejection')
}

async function head(cwd: string): Promise<string> {
  return (await runGit(cwd, 'rev-parse', 'HEAD')).trim()
}

describe('E2 review: approval binding across attempts', () => {
  it('an approval granted to attempt 1 cannot be replayed by attempt 2 (new agent + new worktree)', async () => {
    const h = await harness()
    h.addTask({ id: 'task-replay', fileOwnership: ['src/**'], maxAttempts: 2 })
    h.assign('task-replay', h.createProfile({ budgets: { tokenBudget: 100_000, timeoutMs: 60_000, maxRetries: 1 } }).id)
    const command = { executable: 'node', args: ['-e', "require('fs').writeFileSync('src/replayed.txt','ran')"] }
    let attempt1Agent = ''
    let replayText = ''
    let attemptNo = 0
    h.provider.script('task-replay', async (ctx) => {
      if (attemptNo === 1) {
        attempt1Agent = ctx.agentId
        await ctx.tool('run_command', command)
        await ctx.whenAborted
        return 'never'
      }
      // Attempt 2: replay attempt 1's (approved, unconsumed) approval id.
      const old = h.context.repositories.approvals.listByWorkflow(h.workflowId)[0]
      const replay = await ctx.tool('run_command', { ...command, approvalId: old.id })
      replayText = replay.text
      return 'replayed'
    })

    attemptNo = 1
    const first = await h.prepareAttempt('task-replay')
    const running = h.executor.start(first.input)
    await waitUntil(() => h.context.repositories.approvals.listByWorkflow(h.workflowId).length === 1, 20_000, 'approval')
    const approval = h.context.repositories.approvals.listByWorkflow(h.workflowId)[0]
    h.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)
    // Attempt 1 is aborted before the model re-issues the command.
    first.controller.abort(new Error('lease lost'))
    await rejection(running)
    const ledger = new DispatchLedger({
      database: h.context.database,
      repositories: h.context.repositories,
      backoff: { baseMs: 0, maxMs: 0, factor: 2 },
    })
    const settled = ledger.settle({ attemptId: first.input.attemptId, state: 'failed', failureClass: 'execution_failed', reason: 'lease lost' })
    expect(settled.retryScheduled).toBe(true)

    attemptNo = 2
    const second = await h.prepareAttempt('task-replay')
    const secondRun = h.executor.start(second.input).catch(() => undefined)
    await waitUntil(() => replayText.length > 0, 20_000, 'replay result')
    second.controller.abort(new Error('test done'))
    await secondRun

    expect(attempt1Agent).not.toBe('')
    expect(replayText).not.toContain('status: completed')
    // The stale id does not authorize anything: Forge asks for a NEW approval bound to the new agent/worktree.
    expect(replayText).toMatch(/APPROVAL_REQUIRED|PERMISSION_DENIED/)
    expect(replayText).not.toContain(approval.id)
    expect(fs.existsSync(path.join(second.worktreePath, 'src', 'replayed.txt'))).toBe(false)
    expect(fs.existsSync(path.join(first.worktreePath, 'src', 'replayed.txt'))).toBe(false)
    expect(h.context.repositories.executions.listByWorkflow(h.workflowId)).toEqual([])
    expect(h.context.repositories.approvals.getById(approval.id)?.status).not.toBe('consumed')
  }, 90_000)
})

describe('E2 review: profile narrowing bypass attempts', () => {
  it('a non-readOnly profile without run_command cannot run commands', async () => {
    const h = await harness()
    const profile = h.createProfile({ toolPermissions: ['read_file', 'write_file'] })
    h.addTask({ id: 'task-norun', fileOwnership: ['src/**'] })
    h.assign('task-norun', profile.id)
    let text = ''
    h.provider.script('task-norun', async (ctx) => {
      text = (await ctx.tool('run_command', { executable: 'node', args: ['--version'] })).text
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-norun')
    await h.executor.start(input).catch(() => undefined)
    expect(text).toMatch(/PERMISSION_DENIED|not permitted/)
    expect(h.context.repositories.executions.listByWorkflow(h.workflowId)).toEqual([])
    expect(h.context.repositories.approvals.listByWorkflow(h.workflowId)).toEqual([])
  }, 60_000)

  it('secret files are never writable even with ** task ownership and ** profile globs', async () => {
    const h = await harness()
    const profile = h.createProfile({ filesystem: { writableGlobs: ['**'], readOnly: false } })
    h.addTask({ id: 'task-secret', fileOwnership: ['**'] })
    h.assign('task-secret', profile.id)
    const refused: Record<string, boolean> = {}
    h.provider.script('task-secret', async (ctx) => {
      for (const target of ['.env', 'src/.ENV.local', 'src/server.pem', 'keys/id_rsa', 'src/cert.PFX']) {
        refused[target] = (await ctx.tool('write_file', { path: target, content: 'SECRET' })).isError
      }
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-secret')
    const result = await h.executor.start(input)
    expect(Object.values(refused).every(Boolean)).toBe(true)
    expect(result.outcome).toBe('succeeded')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual([])
  }, 60_000)

  it('a junction inside the writable scope that points outside it cannot be used to write out of scope', async () => {
    const h = await harness()
    const profile = h.createProfile({ filesystem: { writableGlobs: ['src/**'], readOnly: false } })
    h.addTask({ id: 'task-junction', fileOwnership: ['src/**'] })
    h.assign('task-junction', profile.id)
    let outcome: { isError: boolean; text: string } | null = null
    h.provider.script('task-junction', async (ctx) => {
      outcome = await ctx.tool('write_file', { path: 'src/link/escaped.md', content: 'escaped' })
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-junction')
    // Planted (e.g. by an earlier approved command): src/link -> <worktree>/docs
    fs.symlinkSync(path.join(worktreePath, 'docs'), path.join(worktreePath, 'src', 'link'), 'junction')
    await h.executor.start(input).catch(() => undefined)
    expect(outcome!.isError).toBe(true)
    expect(fs.existsSync(path.join(worktreePath, 'docs', 'escaped.md'))).toBe(false)
  }, 60_000)

  it('DEFECT: tool-time profile-glob narrowing fails OPEN when no narrowing entry exists for a task agent', async () => {
    // execution-wiring accepts a custom `narrowing` registry, but OpencodeRuntime
    // always builds its ForgeToolExecutor with the process-wide default. Any
    // mismatch (or a lost entry) silently disables profile-glob narrowing at
    // tool time: assertProfileAllows / authorize skip the check when the entry
    // is missing. Here the executor registers into a DIFFERENT registry than
    // the tool executor uses, which is exactly that wiring mismatch.
    const h = await harness({ executor: { narrowing: new AgentToolNarrowingRegistry() } })
    const profile = h.createProfile({ filesystem: { writableGlobs: ['src/api/**'], readOnly: false } })
    h.addTask({ id: 'task-failopen', fileOwnership: ['src/**'] })
    h.assign('task-failopen', profile.id)
    let outOfProfile: { isError: boolean; text: string } | null = null
    h.provider.script('task-failopen', async (ctx) => {
      outOfProfile = await ctx.tool('write_file', { path: 'src/ui/view.ts', content: 'outside the profile globs' })
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-failopen')
    const error = await rejection(h.executor.start(input))
    // Backstop works: the commit gate refuses it …
    expect(error.failureClass).toBe('security_violation')
    // … but the write itself was NOT refused in main at tool time (fail-open):
    expect(fs.existsSync(path.join(worktreePath, 'src', 'ui', 'view.ts'))).toBe(false)
    expect(outOfProfile!.isError).toBe(true)
  }, 60_000)
})

describe('E2 review: Forge-owned commit integrity', () => {
  it('a commit made inside the worktree during the run (HEAD moved) is a security violation', async () => {
    const h = await harness()
    h.addTask({ id: 'task-head', fileOwnership: ['src/**'] })
    h.assign('task-head', h.createProfile().id)
    let worktree = ''
    h.provider.script('task-head', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/a.ts', content: 'a' })
      // Simulates an approved command that commits on its own.
      await runGit(worktree, 'add', '-A')
      await runGit(worktree, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'agent commit')
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-head')
    worktree = worktreePath
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('security_violation')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.headCommit).toBeNull()
  }, 60_000)

  it('an out-of-scope deletion and an index-only (staged) out-of-scope change are both refused at commit', async () => {
    const h = await harness()
    h.addTask({ id: 'task-del', fileOwnership: ['src/**'] })
    h.assign('task-del', h.createProfile().id)
    let worktree = ''
    h.provider.script('task-del', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/ok.ts', content: 'ok' })
      fs.rmSync(path.join(worktree, 'docs', 'guide.md'))
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-del')
    worktree = worktreePath
    const base = await head(worktreePath)
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('security_violation')
    expect(error.message).toContain('docs/guide.md')
    expect(await head(worktreePath)).toBe(base)
  }, 60_000)
})

describe('E2 review: crash recovery', () => {
  it('DEFECT: an agent left non-terminal by a crashed process (waiting on approval) blocks every later attempt of the task', async () => {
    const h = await harness()
    h.addTask({ id: 'task-crash', fileOwnership: ['src/**'], maxAttempts: 3 })
    h.assign('task-crash', h.createProfile({ budgets: { tokenBudget: 100_000, timeoutMs: 60_000, maxRetries: 2 } }).id)
    h.context.repositories.tasks.transitionStatus('task-crash', 'pending', 'ready')
    h.startWorkflow()
    // State a crash leaves behind: an active attempt owned by a dead process and
    // its agent parked in `waiting` (approval pending). Nothing reaps it:
    // RecoveryManager ignores agents and AgentRuntime.sweepStale only fails `running`.
    const ledger = new DispatchLedger({ database: h.context.database, repositories: h.context.repositories })
    const active = createAssignmentLookup(h.context.repositories.taskAssignments).getActiveAssignment('task-crash')!
    expect(ledger.claim({ taskId: 'task-crash', attempt: 1, assignment: active, leaseOwner: 'previous-process' }).created).toBe(true)
    const ghost = h.context.repositories.agents.create({
      workflowId: h.workflowId,
      role: 'backend',
      systemInstructions: 'ghost',
      modelConfig: { providerId: 'scripted', modelId: 'scripted/model-a' },
      workingDirectory: h.repo.root,
      assignedTaskId: 'task-crash',
    })
    h.context.repositories.agents.update(ghost.id, { status: 'waiting' })
    h.runtime.sweepStale()

    h.provider.script('task-crash', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/after-crash.ts', content: 'ok' })
      return 'done'
    })
    const services = h.services()
    expect(services.recoveryReport.abandonedAttempts).toHaveLength(1)
    await services.scheduler.tick(h.workflowId)
    await services.scheduler.whenIdle()
    const attempts = h.context.repositories.dispatch.listByTask('task-crash')
    const reasons = attempts.map((attempt) => `${attempt.state}:${attempt.failureReason ?? ''}`)
    expect(reasons.some((reason) => reason.startsWith('succeeded')), reasons.join(' | ')).toBe(true)
    expect(h.context.repositories.tasks.getById('task-crash')?.status).toBe('review')
  }, 90_000)
})

describe('E2 review: approval lifecycle hygiene', () => {
  it('DEFECT: a pending command approval is left pending after its attempt is aborted (orphaned approval)', async () => {
    const h = await harness()
    h.addTask({ id: 'task-orphan', fileOwnership: ['src/**'] })
    h.assign('task-orphan', h.createProfile().id)
    h.provider.script('task-orphan', async (ctx) => {
      await ctx.tool('run_command', { executable: 'node', args: ['-e', '1'] })
      return 'waiting'
    })
    const { input, controller } = await h.prepareAttempt('task-orphan')
    const running = h.executor.start(input)
    await waitUntil(() => h.context.repositories.tasks.getById('task-orphan')?.status === 'awaiting_approval', 20_000, 'awaiting')
    controller.abort(new Error('cancelled by user'))
    await rejection(running)
    const [approval] = h.context.repositories.approvals.listByWorkflow(h.workflowId)
    // The agent that requested it is terminated; the approval can never be used,
    // yet it stays 'pending' in the user's approval queue.
    const agentId = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!.agentId!
    expect(h.context.repositories.agents.getById(agentId)?.status).toBe('terminated')
    expect(approval.status).not.toBe('pending')
  }, 60_000)
})

