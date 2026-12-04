/**
 * Regression tests for the lead's E2 review decisions (M-1, M-2, m-1, m-2, m-5).
 * Same real harness as executor.test.ts; only the model is scripted.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentToolNarrowingRegistry } from '../../../electron/opencode/forge-tools'
import { DEFAULT_MAX_TOOL_REFUSALS, isProviderQuotaError } from '../../../electron/orchestration/agent-task-executor'
import { ORPHANED_AT_STARTUP, reapOrphanedTaskAgents } from '../../../electron/orchestration/execution-wiring'
import { TaskExecutionError } from '../../../electron/orchestration/ports'
import { createE2Harness, MODEL_A, type E2Harness } from '../../integration/execution/e2-harness'
import { runGit } from '../../integration/git-worktrees/git-fixture'

const harnesses: E2Harness[] = []

async function harness(options: Parameters<typeof createE2Harness>[0] = {}): Promise<E2Harness> {
  const created = await createE2Harness(options)
  harnesses.push(created)
  return created
}

afterEach(async () => {
  vi.restoreAllMocks()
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

function refusalEvents(h: E2Harness, attemptId: string) {
  return h.context.repositories.events
    .listByType('security:tool_rejected')
    .filter((event) => event.payload.attemptId === attemptId)
}

describe('m-5: profile / scope refusals are durable and bounded', () => {
  it('each refusal is a durable security:tool_rejected event with agent, task and attempt ids; below the limit the attempt succeeds', async () => {
    const h = await harness()
    const profile = h.createProfile({ filesystem: { writableGlobs: ['src/api/**'], readOnly: false } })
    h.addTask({ id: 'task-ev', fileOwnership: ['src/**'] })
    h.assign('task-ev', profile.id)
    h.provider.script('task-ev', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/ui/x.ts', content: 'x' })
      await ctx.tool('write_file', { path: 'src/api/ok.ts', content: 'ok' })
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-ev')
    const result = await h.executor.start(input)
    expect(result.outcome).toBe('succeeded')
    const agentId = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!.agentId
    const events = refusalEvents(h, input.attemptId)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'security:tool_rejected',
      agentId,
      taskId: 'task-ev',
      workflowId: h.workflowId,
      payload: expect.objectContaining({ refusal: 'scope', tool: 'write_file', count: 1, attemptId: input.attemptId }),
    })
    expect(String(events[0].payload.detail)).toContain('profile narrowing')
  }, 60_000)

  it(`more than ${DEFAULT_MAX_TOOL_REFUSALS} refusals fail the attempt as security_violation, stop the agent and commit nothing`, async () => {
    const h = await harness()
    h.addTask({ id: 'task-many', fileOwnership: ['src/**'] })
    h.assign('task-many', h.createProfile({ filesystem: { writableGlobs: ['src/api/**'], readOnly: false } }).id)
    let late = ''
    h.provider.script('task-many', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/api/ok.ts', content: 'ok' })
      for (let index = 0; index <= DEFAULT_MAX_TOOL_REFUSALS; index += 1) {
        await ctx.tool('write_file', { path: `src/ui/x${index}.ts`, content: 'x' })
      }
      // The agent was failed at the violation: even an in-scope write is refused now.
      late = (await ctx.tool('write_file', { path: 'src/api/late.ts', content: 'late' })).text
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-many')
    const base = (await runGit(worktreePath, 'rev-parse', 'HEAD')).trim()
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('security_violation')
    expect(error.message).toContain(`More than ${DEFAULT_MAX_TOOL_REFUSALS}`)
    expect(late).toContain('PERMISSION_DENIED')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'api', 'late.ts'))).toBe(false)
    expect((await runGit(worktreePath, 'rev-parse', 'HEAD')).trim()).toBe(base)
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.headCommit).toBeNull()
    const events = refusalEvents(h, input.attemptId)
    expect(events.map((event) => Number(event.payload.count)).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
  }, 60_000)
})

describe('round 2: R-1 scope conflict, R-4 approval CAS, R-6 quota errors', () => {
  it('R-1: profile globs that provably do not overlap task ownership fail as configuration BEFORE any agent is spawned', async () => {
    const h = await harness()
    const task = h.addTask({ id: 'task-noverlap', fileOwnership: ['src/**'] })
    const profile = h.createProfile({ filesystem: { writableGlobs: ['docs/**'], readOnly: false } })
    expect(() => h.assign(task.id, profile.id)).toThrow('Profile writable scope does not overlap task file ownership.')
    // Preserve executor-level coverage for a legacy row created before assignment preflight existed.
    h.context.repositories.taskAssignments.insert({
      id: 'legacy-out-of-scope-assignment',
      workflowId: h.workflowId,
      taskId: task.id,
      profile,
      mode: 'manual',
      source: 'user',
      actor: 'user',
      rationale: 'Executor regression fixture for an assignment predating scope preflight.',
      suggestedRole: 'backend',
    })
    const { input } = await h.prepareAttempt('task-noverlap')
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('configuration')
    expect(error.message).toContain('profile writable scope does not overlap task file ownership')
    expect(error.message).toContain('docs/**')
    expect(h.context.repositories.agents.listByWorkflow(h.workflowId)).toEqual([])
    expect(h.provider.sessions.size).toBe(0)
  }, 60_000)

  it('R-4: a decision is compare-and-set on pending; a losing decision changes nothing and is not re-announced', async () => {
    const h = await harness()
    const pending = h.approvals.requestForCommand({ workflowId: h.workflowId, command: { executable: 'node', args: ['-v'], cwd: h.repo.root } })
    const completed: unknown[] = []
    h.context.events.on('approval:completed', (event) => completed.push(event.payload.status))
    expect(h.approvals.decide(pending.id, 'approved', 'user', null, pending.actionPayloadHash)?.status).toBe('approved')
    // A late rejection and a late cancel both lose: the row and its decider are unchanged.
    expect(h.approvals.decide(pending.id, 'rejected', 'someone-else', 'late')?.status).toBe('approved')
    expect(h.approvals.cancelPending(pending.id, 'late cancel')?.status).toBe('approved')
    expect(h.context.repositories.approvals.decideIfPending(pending.id, 'rejected', 'x', null, pending.actionPayloadHash)).toMatchObject({
      changed: false,
      approval: expect.objectContaining({ status: 'approved', decidedBy: 'user' }),
    })
    expect(completed).toEqual(['approved'])
  }, 30_000)

  it('R-6: a provider quota error fails the attempt as configuration (not retried); nothing committed', async () => {
    const h = await harness()
    h.addTask({ id: 'task-quota', fileOwnership: ['src/**'] })
    h.assign('task-quota', h.createProfile().id)
    h.provider.script('task-quota', async () => {
      throw new Error('Free usage exceeded, subscribe to Go')
    })
    const { input, worktreePath } = await h.prepareAttempt('task-quota')
    const base = (await runGit(worktreePath, 'rev-parse', 'HEAD')).trim()
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('configuration')
    expect(error.message).toContain('quota or billing')
    expect((await runGit(worktreePath, 'rev-parse', 'HEAD')).trim()).toBe(base)
  }, 60_000)

  it.each([
    ['Free usage exceeded, subscribe to Go', true],
    ['429 Too Many Requests: monthly quota exhausted', true],
    ['HTTP 402 Payment Required', true],
    ['insufficient credit balance', true],
    ['429 Too Many Requests', false],
    ['fetch failed: ECONNRESET', false],
    ['upstream model refused the request', false],
  ])('R-6: isProviderQuotaError(%j) => %s', (message, expected) => {
    expect(isProviderQuotaError(message)).toBe(expected)
  })
})

describe('M-2: narrowing fails closed', () => {
  it('a registry mismatch is detected: side effects refused at tool time and the attempt fails', async () => {
    const h = await harness({ executor: { narrowing: new AgentToolNarrowingRegistry() } })
    h.addTask({ id: 'task-mm', fileOwnership: ['src/**'] })
    h.assign('task-mm', h.createProfile().id)
    let write: { isError: boolean; text: string } | null = null
    h.provider.script('task-mm', async (ctx) => {
      write = await ctx.tool('write_file', { path: 'src/inside-task-scope.ts', content: 'x' })
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-mm')
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('security_violation')
    expect(write!.isError).toBe(true)
    expect(fs.existsSync(path.join(worktreePath, 'src', 'inside-task-scope.ts'))).toBe(false)
    expect(refusalEvents(h, input.attemptId)[0]?.payload.refusal).toBe('narrowing_missing')
  }, 60_000)

  it('execution wiring refuses a custom narrowing registry', async () => {
    const h = await harness()
    expect(() => h.services({ narrowing: new AgentToolNarrowingRegistry() } as never)).toThrow(/narrowing/)
  }, 60_000)
})

describe('m-2: an unrecorded commit never stays at the task branch tip', () => {
  it('if the result cannot be recorded, the task branch is reset to the base (guarded), changes kept staged', async () => {
    const h = await harness()
    h.addTask({ id: 'task-rec', fileOwnership: ['src/**'] })
    h.assign('task-rec', h.createProfile().id)
    h.provider.script('task-rec', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/kept.ts', content: 'kept' })
      return 'done'
    })
    const { input, worktreePath, branch } = await h.prepareAttempt('task-rec')
    const base = (await runGit(worktreePath, 'rev-parse', 'HEAD')).trim()
    // The attempt was settled elsewhere between commit and record.
    vi.spyOn(h.context.repositories.dispatch, 'recordAttemptResult').mockReturnValue(false)
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('executor_error')
    expect((await runGit(h.repo.root, 'rev-parse', branch)).trim()).toBe(base)
    expect((await runGit(worktreePath, 'diff', '--cached', '--name-only')).trim()).toBe('src/kept.ts')
    expect((await runGit(h.repo.root, 'rev-parse', 'main')).trim()).toBe(base)
  }, 60_000)
})

describe('M-1: crash-orphaned agents never block a task', () => {
  it('spawn fails a stale task agent (no active attempt) and proceeds', async () => {
    const h = await harness()
    h.addTask({ id: 'task-ghost', fileOwnership: ['src/**'] })
    h.assign('task-ghost', h.createProfile().id)
    const ghost = h.context.repositories.agents.create({
      workflowId: h.workflowId,
      role: 'backend',
      systemInstructions: 'ghost',
      modelConfig: { providerId: 'scripted', modelId: MODEL_A },
      workingDirectory: h.repo.root,
      assignedTaskId: 'task-ghost',
    })
    h.context.repositories.agents.update(ghost.id, { status: 'running' })
    h.provider.script('task-ghost', async () => 'done')
    const { input } = await h.prepareAttempt('task-ghost')
    const result = await h.executor.start(input)
    expect(result.outcome).toBe('succeeded')
    const reaped = h.context.repositories.agents.getById(ghost.id)!
    expect(reaped.status).toBe('failed')
    expect(reaped.failureReason).toContain('stale')
  }, 60_000)

  it('an agent of the ACTIVE attempt is a real conflict and is non-retryable (no retry burned on a loop)', async () => {
    const h = await harness()
    h.addTask({ id: 'task-dup', fileOwnership: ['src/**'] })
    h.assign('task-dup', h.createProfile().id)
    const { input } = await h.prepareAttempt('task-dup')
    const other = h.context.repositories.agents.create({
      workflowId: h.workflowId,
      role: 'backend',
      systemInstructions: 'other',
      modelConfig: { providerId: 'scripted', modelId: MODEL_A },
      workingDirectory: h.repo.root,
      assignedTaskId: 'task-dup',
    })
    h.context.repositories.agents.update(other.id, { status: 'running' })
    h.context.repositories.dispatch.recordAttemptAgent(input.attemptId, { agentId: other.id, modelId: MODEL_A, baseCommit: 'a'.repeat(40) })
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('internal_error')
    expect(h.context.repositories.agents.getById(other.id)?.status).toBe('running')
    h.context.repositories.agents.update(other.id, { status: 'terminated' })
  }, 60_000)

  it('startup reaping fails orphaned task agents, withdraws their pending approvals, and leaves agents of active attempts alone', async () => {
    const h = await harness()
    h.addTask({ id: 't-live', fileOwnership: ['src/a/**'] })
    h.addTask({ id: 't-dead', fileOwnership: ['src/b/**'] })
    const profile = h.createProfile()
    h.assign('t-live', profile.id)
    h.assign('t-dead', profile.id)
    const live = await h.prepareAttempt('t-live')
    const make = (taskId: string, status: 'running' | 'waiting') => {
      const agent = h.context.repositories.agents.create({
        workflowId: h.workflowId,
        role: 'backend',
        systemInstructions: taskId,
        modelConfig: { providerId: 'scripted', modelId: MODEL_A },
        workingDirectory: h.repo.root,
        assignedTaskId: taskId,
      })
      h.context.repositories.agents.update(agent.id, { status })
      return agent
    }
    const liveAgent = make('t-live', 'running')
    h.context.repositories.dispatch.recordAttemptAgent(live.input.attemptId, { agentId: liveAgent.id, modelId: MODEL_A, baseCommit: 'a'.repeat(40) })
    const deadAgent = make('t-dead', 'waiting')
    const approval = h.approvals.requestForCommand({
      workflowId: h.workflowId,
      taskId: 't-dead',
      agentId: deadAgent.id,
      command: { executable: 'node', args: ['--version'], cwd: h.repo.root },
    })

    // R-2: an unlinked agent created by THIS process is never reaped …
    expect(reapOrphanedTaskAgents(h.context, h.approvals)).toEqual([])
    expect(h.context.repositories.agents.getById(deadAgent.id)?.status).toBe('waiting')
    // … only one left over from before process start (simulated start time).
    const afterRestart = { processStartedAt: Date.now() + 60_000 }
    const reaped = reapOrphanedTaskAgents(h.context, h.approvals, afterRestart)
    expect(reaped).toEqual([deadAgent.id])
    expect(h.context.repositories.agents.getById(deadAgent.id)).toMatchObject({ status: 'failed', failureReason: ORPHANED_AT_STARTUP })
    // The agent of the ACTIVE attempt is untouched even after a "restart".
    expect(h.context.repositories.agents.getById(liveAgent.id)?.status).toBe('running')
    expect(h.context.repositories.approvals.getById(approval.id)?.status).toBe('cancelled')
    expect(reapOrphanedTaskAgents(h.context, h.approvals, afterRestart)).toEqual([])
    h.context.repositories.agents.update(liveAgent.id, { status: 'terminated' })
    live.controller.abort()
  }, 60_000)
})
