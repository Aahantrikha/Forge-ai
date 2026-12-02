/**
 * Independent QA, round 2 (E2 fixes @ b72e43a): regression hunting around the
 * fixes for M-1 (orphan reaping), M-2 (fail-closed narrowing + conservative
 * glob intersection), m-1 (cancelPending), m-3 (waiting sweep), m-5 (refusal
 * counter). Real git / SQLite / mediator / tool server; only the model is scripted.
 *
 * Tests prefixed "ASSESS:" document behaviour that is a judgement call for
 * the lead (they pass and pin the current behaviour); "DEFECT:" tests assert
 * the expected behaviour and fail when it is missing.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { intersectGlobLists, isWritableUnderNarrowing } from '../../../electron/opencode/forge-tools'
import { computeEffectivePermissions } from '../../../electron/orchestration/agent-task-executor'
import { createE2Harness, waitUntil, type E2Harness } from '../../integration/execution/e2-harness'

const harnesses: E2Harness[] = []

async function harness(options: Parameters<typeof createE2Harness>[0] = {}): Promise<E2Harness> {
  const created = await createE2Harness(options)
  harnesses.push(created)
  return created
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose()
})

function matches(glob: string, file: string): boolean {
  return isWritableUnderNarrowing(file, { allowedTools: [], readOnly: false, writableGlobSets: [[glob]] })
}

describe('M-1 / m-3 regressions: reaping and sweeping never kill a live agent', () => {
  it('sweepStale does not fail a waiting agent that a live executor is driving (approval pending, heartbeat timeout 150ms)', async () => {
    const h = await harness({ runtime: { heartbeatTimeoutMs: 150 } })
    h.addTask({ id: 'task-sweep', fileOwnership: ['src/**'] })
    h.assign('task-sweep', h.createProfile().id)
    const command = { executable: 'node', args: ['-e', "require('fs').writeFileSync('src/swept.txt','ok')"] }
    let agentId = ''
    h.provider.script('task-sweep', async (ctx) => {
      agentId = ctx.agentId
      if (ctx.round === 0) {
        await ctx.tool('run_command', command)
        return 'waiting'
      }
      const approvalId = /approvalId "([^"]+)": APPROVED/.exec(ctx.prompt)?.[1]
      await ctx.tool('run_command', { ...command, approvalId })
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-sweep')
    const running = h.executor.start(input)
    await waitUntil(() => h.context.repositories.tasks.getById('task-sweep')?.status === 'awaiting_approval', 20_000, 'awaiting')
    // Wait well past the heartbeat timeout, sweeping like main.ts does.
    const started = Date.now()
    while (Date.now() - started < 1_200) {
      h.runtime.sweepStale()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(h.context.repositories.agents.getById(agentId)?.status).toBe('waiting')
    const [approval] = h.context.repositories.approvals.listByWorkflow(h.workflowId)
    h.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)
    const result = await running
    expect(result.outcome).toBe('succeeded')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual(['src/swept.txt'])
  }, 60_000)

  it('re-running the wiring (and its startup reaping) mid-attempt leaves the active attempt and its agent alone', async () => {
    const h = await harness()
    h.addTask({ id: 'task-live', fileOwnership: ['src/**'] })
    h.assign('task-live', h.createProfile().id)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.provider.script('task-live', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/live.ts', content: 'live' })
      await gate
      expect((await ctx.tool('write_file', { path: 'src/after.ts', content: 'after' })).isError).toBe(false)
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-live')
    const running = h.executor.start(input)
    await waitUntil(() => h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.agentId != null, 20_000, 'agent linked')
    const agentId = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!.agentId!
    // NB: the harness's own claim used lease owner 'e2-test'; recovery would
    // abandon it as a dead owner, so only the reaper is exercised here.
    const { reapOrphanedTaskAgents } = await import('../../../electron/orchestration/execution-wiring')
    const reaped = reapOrphanedTaskAgents(h.context, h.approvals)
    expect(reaped).toEqual([])
    expect(h.context.repositories.agents.getById(agentId)?.status).toBe('running')
    release()
    const result = await running
    expect(result.outcome).toBe('succeeded')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual(['src/after.ts', 'src/live.ts'])
  }, 60_000)

  // ADJUSTED per lead decision R-2: the reaper now skips unlinked agents
  // created at/after process start (a live legacy agent:spawn agent) and only
  // reaps them when they predate the process (crash leftovers).
  it('ASSESS (R-2): the reaper skips a live legacy agent of this process; reaps it only if older than process start', async () => {
    const h = await harness()
    h.addTask({ id: 'task-legacy', fileOwnership: ['src/**'] })
    const legacy = h.context.repositories.agents.create({
      workflowId: h.workflowId,
      role: 'backend',
      systemInstructions: 'legacy agent spawned through the agent:spawn IPC path',
      modelConfig: { providerId: 'scripted', modelId: 'scripted/model-a' },
      workingDirectory: h.repo.root,
      assignedTaskId: 'task-legacy',
    })
    h.context.repositories.agents.update(legacy.id, { status: 'running', heartbeatAt: Date.now() })
    const { reapOrphanedTaskAgents } = await import('../../../electron/orchestration/execution-wiring')
    expect(reapOrphanedTaskAgents(h.context, h.approvals)).toEqual([])
    expect(h.context.repositories.agents.getById(legacy.id)?.status).toBe('running')
    // As a crash leftover (created before this process started) it IS reaped.
    expect(reapOrphanedTaskAgents(h.context, h.approvals, { processStartedAt: Date.now() + 60_000 })).toEqual([legacy.id])
    expect(h.context.repositories.agents.getById(legacy.id)?.status).toBe('failed')
    // createExecutionServices documents that it runs once at startup, before any spawn.
  }, 30_000)
})

describe('M-2 regression: conservative glob intersection', () => {
  const globs = ['**', 'src/**', 'src/api/**', 'src/*.ts', 'src/api/*.ts', '**/*.ts', '**/*.test.ts', 'docs/**', 'src/', 'src/api/x.ts', 'src/a?.ts']
  const files = [
    'src/a.ts', 'src/ab.ts', 'src/a1.ts', 'src/api/x.ts', 'src/api/y.ts', 'src/api/deep/z.ts', 'src/ui/v.ts',
    'src/a.test.ts', 'src/api/x.test.ts', 'docs/g.md', 'README.md', 'x.ts', 'src/', 'srcx/a.ts', 'src/api.ts',
  ]

  it('is never WIDER than the true intersection (exhaustive over a glob/path matrix)', () => {
    const widenings: string[] = []
    for (const a of globs) {
      for (const b of globs) {
        const result = intersectGlobLists([a], [b])
        for (const file of files) {
          const allowed = result.some((glob) => matches(glob, file))
          if (allowed && !(matches(a, file) && matches(b, file))) widenings.push(`${a} ∩ ${b} allows ${file}`)
        }
      }
    }
    expect(widenings).toEqual([])
  })

  // The runtime can enforce overlapping sets directly, even when their
  // intersection cannot be represented as one glob expression.
  it('ASSESS (R-1): unrepresentable overlaps remain writable only inside both scopes; disjoint prefixes conflict', () => {
    const lost: string[] = []
    for (const a of globs) {
      for (const b of globs) {
        const result = intersectGlobLists([a], [b])
        const truly = files.filter((file) => matches(a, file) && matches(b, file))
        if (truly.length > 0 && result.length === 0) lost.push(`${a} ∩ ${b}`)
        // Nothing the true intersection contains in this sample is lost for the proven shapes.
        if (/^[^*?]+\/\*\*$/.test(a) && /^\*\*\/[^/]+$/.test(b)) {
          for (const file of truly) expect(result.some((glob) => matches(glob, file)), `${a} ∩ ${b} loses ${file}`).toBe(true)
        }
      }
    }
    expect(lost).not.toContain('src/** ∩ **/*.test.ts')
    expect(lost).not.toContain('src/** ∩ **/*.ts')
    expect(lost).not.toContain('src/api/** ∩ **/*.ts')
    const permissions = computeEffectivePermissions(
      { toolPermissions: ['read_file', 'write_file'], filesystem: { writableGlobs: ['**/*.test.ts'], readOnly: false } },
      { fileOwnership: ['src/**'] }
    )
    expect(permissions.writableOwnership).toEqual(['src/**'])
    expect(permissions.narrowing.writableGlobSets).toEqual([['src/**'], ['**/*.test.ts']])
    expect(permissions.writableScopeConflict).toBeNull()
    expect(isWritableUnderNarrowing('src/a.test.ts', permissions.narrowing)).toBe(true)
    expect(isWritableUnderNarrowing('src/a.js', permissions.narrowing)).toBe(false)
    // Unrepresentable pairs with a sampled real intersection are not misreported as disjoint.
    for (const pair of lost) {
      const [task, profile] = pair.split(' ∩ ')
      if (!files.some((file) => matches(task, file) && matches(profile, file))) continue
      const conflict = computeEffectivePermissions(
        { toolPermissions: ['write_file'], filesystem: { writableGlobs: [profile], readOnly: false } },
        { fileOwnership: [task] }
      ).writableScopeConflict
      expect(conflict, pair).toBeNull()
    }
    expect(computeEffectivePermissions(
      { toolPermissions: ['write_file'], filesystem: { writableGlobs: ['docs/**'], readOnly: false } },
      { fileOwnership: ['src/**'] }
    ).writableScopeConflict).not.toBeNull()
  })

  it('ASSESS (R-1, end to end): a tester profile (**/*.test.ts) on a src/** task writes src/a.test.ts and Forge commits it', async () => {
    const h = await harness()
    const profile = h.createProfile({ role: 'qa', filesystem: { writableGlobs: ['**/*.test.ts'], readOnly: false } })
    h.addTask({ id: 'task-tester', fileOwnership: ['src/**'] })
    h.assign('task-tester', profile.id)
    let write: { isError: boolean; text: string } | null = null
    h.provider.script('task-tester', async (ctx) => {
      write = await ctx.tool('write_file', { path: 'src/a.test.ts', content: 'test' })
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-tester')
    const result = await h.executor.start(input)
    expect(write!.isError).toBe(false)
    expect(result.outcome).toBe('succeeded')
    expect(h.provider.prompts[0].prompt).not.toContain('No file is writable for this task.')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual(['src/a.test.ts'])
  }, 60_000)
})

describe('m-1 regression: cancelPending only touches pending approvals', () => {
  it('approved / rejected / consumed / expired / cancelled approvals are never changed', async () => {
    const h = await harness()
    const command = { executable: 'node', args: ['-v'], cwd: h.repo.root }
    const make = () => h.approvals.requestForCommand({ workflowId: h.workflowId, command })
    const approved = make()
    h.approvals.decide(approved.id, 'approved', 'user', null, approved.actionPayloadHash)
    const rejected = make()
    h.approvals.decide(rejected.id, 'rejected', 'user', null, rejected.actionPayloadHash)
    const consumed = make()
    h.approvals.decide(consumed.id, 'approved', 'user', null, consumed.actionPayloadHash)
    expect(h.context.repositories.approvals.consume(consumed.id, consumed.actionPayloadHash)?.status).toBe('consumed')
    const expired = h.approvals.requestForCommand({ workflowId: h.workflowId, command, expiresAt: Date.now() - 1 })
    h.context.repositories.approvals.expirePastDue(Date.now())
    expect(h.context.repositories.approvals.getById(expired.id)?.status).toBe('expired')
    const pending = make()

    const before = new Map(
      [approved, rejected, consumed, expired].map((a) => [a.id, h.context.repositories.approvals.getById(a.id)!])
    )
    for (const id of [...before.keys(), pending.id]) h.approvals.cancelPending(id, 'review test')
    for (const [id, snapshot] of before) {
      const after = h.context.repositories.approvals.getById(id)!
      expect({ id, status: after.status, decidedBy: after.decidedBy, note: after.decisionNote }).toEqual({
        id,
        status: snapshot.status,
        decidedBy: snapshot.decidedBy,
        note: snapshot.decisionNote,
      })
    }
    expect(h.context.repositories.approvals.getById(pending.id)?.status).toBe('cancelled')
    // Cancelling twice is a no-op.
    const again = h.approvals.cancelPending(pending.id, 'second')
    expect(again?.decisionNote).toBe('review test')
  }, 30_000)
})

describe('m-5 regression: refusal threshold', () => {
  it('ASSESS: exactly 5 refusals still SUCCEED (implementer chose "> 5"; the lead asked for failure "after 5 refusals")', async () => {
    const h = await harness()
    const profile = h.createProfile({ filesystem: { writableGlobs: ['src/api/**'], readOnly: false } })
    h.addTask({ id: 'task-five', fileOwnership: ['src/**'] })
    h.assign('task-five', profile.id)
    const refused: boolean[] = []
    h.provider.script('task-five', async (ctx) => {
      for (let index = 0; index < 5; index += 1) {
        refused.push((await ctx.tool('write_file', { path: `src/ui/r${index}.ts`, content: 'x' })).isError)
      }
      expect((await ctx.tool('write_file', { path: 'src/api/ok.ts', content: 'ok' })).isError).toBe(false)
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-five')
    const result = await h.executor.start(input)
    expect(refused).toEqual([true, true, true, true, true])
    expect(result.outcome).toBe('succeeded')
    const events = h.context.repositories.events
      .listByType('security:tool_rejected')
      .filter((event) => event.payload.attemptId === input.attemptId)
    expect(events).toHaveLength(5)
    expect(fs.existsSync(path.join(h.context.repositories.dispatch.getById(input.attemptId)!.worktreePath!, 'src', 'ui'))).toBe(false)
  }, 60_000)
})

