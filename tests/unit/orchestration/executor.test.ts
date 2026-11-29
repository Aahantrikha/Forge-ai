import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskExecutionError, TaskExecutionResultSchema } from '../../../electron/orchestration/ports'
import { createE2Harness, MODEL_A, waitUntil, type E2Harness } from '../../integration/execution/e2-harness'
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

async function head(cwd: string): Promise<string> {
  return (await runGit(cwd, 'rev-parse', 'HEAD')).trim()
}

async function rejection(promise: Promise<unknown>): Promise<TaskExecutionError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof TaskExecutionError) return error
    throw new Error(`expected TaskExecutionError, got ${String(error)}`)
  }
  throw new Error('expected a rejection')
}

describe('AgentTaskExecutor: run lifecycle and Forge-owned commit', () => {
  it('delivers a message that arrives during a model turn before committing', async () => {
    const h = await harness()
    const profile = h.createProfile({ toolPermissions: ['read_file', 'write_file', 'read_messages'] })
    h.addTask({ id: 'task-handoff', fileOwnership: ['src/**'] })
    h.assign('task-handoff', profile.id)
    h.provider.script('task-handoff', async (ctx) => {
      if (ctx.round === 0) {
        const sender = h.context.repositories.agents.create({
          id: 'handoff-sender', workflowId: h.workflowId, role: 'backend', systemInstructions: '',
          modelConfig: { providerId: 'scripted', modelId: MODEL_A },
          assignedTaskId: 'task-handoff', workingDirectory: h.repo.root,
        })
        h.context.repositories.messages.create({
          workflowId: h.workflowId, taskId: 'task-handoff', senderId: sender.id,
          receiverId: ctx.agentId, type: 'handoff', content: 'Finish the parser before committing.',
        })
        return 'First turn finished.'
      }
      expect(ctx.prompt).toContain('Call forge_read_messages')
      const inbox = h.context.repositories.messages.listVisibleToAgent(ctx.agentId, h.workflowId, 'task-handoff')
      expect(inbox.map((message) => message.content)).toContain('Finish the parser before committing.')
      return 'Handled the handoff.'
    })
    const { input } = await h.prepareAttempt('task-handoff')
    const result = await h.executor.start(input)
    expect(h.provider.prompts).toHaveLength(2)
    expect(result.summary).toContain('Handled the handoff.')
  }, 60_000)

  it('pages every handoff when more than 50 messages arrive in one turn', async () => {
    const h = await harness()
    const profile = h.createProfile({ toolPermissions: ['read_file', 'read_messages'] })
    h.addTask({ id: 'task-overflow', fileOwnership: ['src/**'] })
    h.assign('task-overflow', profile.id)
    const sender = h.context.repositories.agents.create({
      id: 'overflow-sender', workflowId: h.workflowId, role: 'backend', systemInstructions: '',
      modelConfig: { providerId: 'scripted', modelId: MODEL_A },
      assignedTaskId: 'task-overflow', workingDirectory: h.repo.root,
    })
    h.provider.script('task-overflow', async (ctx) => {
      if (ctx.round === 0) {
        for (let i = 0; i < 51; i++) {
          h.context.repositories.messages.create({
            workflowId: h.workflowId, senderId: sender.id, receiverId: ctx.agentId,
            taskId: 'task-overflow', type: 'handoff', content: `Message ${i}`,
          })
        }
        return 'First turn finished.'
      }
      expect(ctx.prompt).toContain('forge_read_messages with cursor')
      if (ctx.round === 1) {
        const first = h.context.repositories.messages.listVisiblePage(ctx.agentId, h.workflowId, 0)
        expect(first.messages).toHaveLength(50)
        expect(first.hasMore).toBe(true)
        const second = h.context.repositories.messages.listVisiblePage(ctx.agentId, h.workflowId, first.cursor)
        expect(second.messages).toHaveLength(1)
        expect(second.messages[0].content).toBe('Message 50')
        expect(second.hasMore).toBe(false)
      }
      return 'Handled the handoffs.'
    })
    const { input } = await h.prepareAttempt('task-overflow')
    const result = await h.executor.start(input)
    expect(result.summary).toContain('Handled the handoffs.')
    expect(h.provider.prompts).toHaveLength(3)
  }, 60_000)

  it('keeps the agent usable for many tool calls until the terminal event, then commits on the task branch', async () => {
    const h = await harness()
    const profile = h.createProfile({ systemInstructions: 'SNAPSHOT-INSTRUCTIONS-1' })
    h.addTask({ id: 'task-a', fileOwnership: ['src/**'] })
    h.assign('task-a', profile.id)
    let worktreeAtFirstPrompt: string | null | undefined
    h.provider.script('task-a', async (ctx) => {
      worktreeAtFirstPrompt = h.context.repositories.agents.getById(ctx.agentId)?.worktreeId
      const read = await ctx.tool('read_file', { path: 'src/app.ts' })
      expect(read.isError).toBe(false)
      expect(read.text).toContain('export const app = 1')
      const write = await ctx.tool('write_file', { path: 'src/feature.ts', content: 'export const feature = true\n' })
      expect(write).toMatchObject({ granted: true, isError: false })
      const edit = await ctx.tool('edit_file', { path: 'src/app.ts', oldText: 'app = 1', newText: 'app = 2' })
      expect(edit.isError).toBe(false)
      return 'Added the feature and bumped app.'
    })

    const { input, worktreePath, branch } = await h.prepareAttempt('task-a')
    const base = await head(worktreePath)
    const result = await h.executor.start(input)

    // Exactly E1's strict result shape.
    expect(Object.keys(result).sort()).toEqual(['outcome', 'summary'])
    expect(TaskExecutionResultSchema.parse(result)).toEqual(result)
    expect(result.outcome).toBe('succeeded')
    expect(result.summary).toContain('Committed 2 file(s)')
    expect(result.summary).toContain('Added the feature and bumped app.')

    const facts = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!
    expect(facts.baseCommit).toBe(base)
    expect(facts.headCommit).toBe(await head(worktreePath))
    expect(facts.headCommit).not.toBe(base)
    expect(facts.changedFiles).toEqual(['src/app.ts', 'src/feature.ts'])
    expect(facts.modelId).toBe(MODEL_A)
    expect((await runGit(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()).toBe(branch)
    expect((await runGit(worktreePath, 'status', '--porcelain')).trim()).toBe('')
    const message = await runGit(worktreePath, 'log', '-1', '--format=%an%n%B')
    expect(message).toContain('Forge AI')
    expect(message).toContain('Forge-Task: task-a')
    expect(message).toContain(`Forge-Attempt: 1 (${input.attemptId})`)
    expect(message).toContain(`Forge-Profile: ${profile.id}@${profile.version}`)
    expect(message).toContain(`Forge-Agent: ${facts.agentId}`)
    expect(message).toContain(`Forge-Model: ${MODEL_A}`)
    // The user's repository itself is untouched.
    expect(fs.existsSync(path.join(h.repo.root, 'src', 'feature.ts'))).toBe(false)

    const agent = h.context.repositories.agents.getById(facts.agentId!)!
    expect(agent.status).toBe('completed')
    expect(agent.assignedTaskId).toBe('task-a')
    expect(agent.role).toBe(profile.role)
    expect(worktreeAtFirstPrompt).toBe(agent.worktreeId)
    expect(worktreeAtFirstPrompt).toBeTruthy()
    expect(h.narrowing.get(agent.id)).toBeNull()
    expect(h.provider.prompts).toHaveLength(1)
    expect(h.provider.prompts[0].prompt.startsWith('SNAPSHOT-INSTRUCTIONS-1')).toBe(true)
    expect(h.provider.prompts[0].modelId).toBe(MODEL_A)
  }, 60_000)

  it('no changes => succeeded with head = base and no files', async () => {
    const h = await harness()
    h.addTask({ id: 'task-noop', fileOwnership: ['src/**'] })
    h.assign('task-noop', h.createProfile().id)
    h.provider.script('task-noop', async () => 'Nothing needed.')
    const { input, worktreePath } = await h.prepareAttempt('task-noop')
    const base = await head(worktreePath)
    const result = await h.executor.start(input)
    expect(result).toEqual({ outcome: 'succeeded', summary: expect.stringContaining('No changes') })
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)).toMatchObject({ baseCommit: base, headCommit: base, changedFiles: [] })
    expect(await head(worktreePath)).toBe(base)
  }, 60_000)
})

describe('AgentTaskExecutor: main-process permission narrowing', () => {
  it('a profile that lacks write_file cannot write even if the model calls it', async () => {
    const h = await harness()
    const profile = h.createProfile({ toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'edit_file'] })
    h.addTask({ id: 'task-nw', fileOwnership: ['src/**'] })
    h.assign('task-nw', profile.id)
    let text = ''
    h.provider.script('task-nw', async (ctx) => {
      const first = await ctx.tool('write_file', { path: 'src/new.ts', content: 'X' })
      text = first.text
      expect(first).toMatchObject({ granted: true, isError: true })
      return 'tried'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-nw')
    const result = await h.executor.start(input)
    expect(text).toContain('not permitted by this agent')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'new.ts'))).toBe(false)
    expect(result.outcome).toBe('succeeded')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual([])
    const agent = h.context.repositories.agents.getById(h.context.repositories.dispatch.getAttemptResult(input.attemptId)!.agentId!)!
    expect(agent.availableTools).toEqual(['read_file', 'list_directory', 'search_codebase', 'edit_file'])
  }, 60_000)

  // Review M-2 (updated expectation): a lost narrowing entry used to fail OPEN.
  // It now fails CLOSED: side effects are refused and the attempt fails.
  it('a task agent whose narrowing entry is lost cannot write; the attempt fails as a security violation', async () => {
    const h = await harness()
    h.addTask({ id: 'task-lost', fileOwnership: ['src/**'] })
    h.assign('task-lost', h.createProfile().id)
    let text = ''
    h.provider.script('task-lost', async (ctx) => {
      h.narrowing.delete(ctx.agentId)
      text = (await ctx.tool('write_file', { path: 'src/new2.ts', content: 'X' })).text
      return 'tried'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-lost')
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('security_violation')
    expect(text).toContain('no profile narrowing in force')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'new2.ts'))).toBe(false)
  }, 60_000)

  it('a readOnly profile can neither write, edit nor run commands', async () => {
    const h = await harness()
    const profile = h.createProfile({
      role: 'reviewer',
      toolPermissions: ['read_file', 'list_directory', 'search_codebase'],
      filesystem: { writableGlobs: [], readOnly: true },
    })
    h.addTask({ id: 'task-ro', fileOwnership: ['src/**'] })
    h.assign('task-ro', profile.id)
    const results: Array<{ isError: boolean; text: string }> = []
    h.provider.script('task-ro', async (ctx) => {
      results.push(await ctx.tool('write_file', { path: 'src/x.ts', content: 'X' }))
      results.push(await ctx.tool('edit_file', { path: 'src/app.ts', oldText: 'app = 1', newText: 'app = 9' }))
      results.push(await ctx.tool('run_command', { executable: 'node', args: ['-e', "require('fs').writeFileSync('src/y.ts','Y')"] }))
      return 'reviewed'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-ro')
    const original = fs.readFileSync(path.join(worktreePath, 'src', 'app.ts'), 'utf8')
    const result = await h.executor.start(input)
    expect(results.map((entry) => entry.isError)).toEqual([true, true, true])
    for (const entry of results) expect(entry.text).toContain('PERMISSION_DENIED')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'x.ts'))).toBe(false)
    expect(fs.existsSync(path.join(worktreePath, 'src', 'y.ts'))).toBe(false)
    expect(fs.readFileSync(path.join(worktreePath, 'src', 'app.ts'), 'utf8')).toBe(original)
    expect(h.context.repositories.approvals.listByWorkflow(h.workflowId)).toEqual([])
    expect(h.context.repositories.executions.listByWorkflow(h.workflowId)).toEqual([])
    expect(result.outcome).toBe('succeeded')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual([])
  }, 60_000)

  it('.git is never writable, even with ** ownership and ** profile globs', async () => {
    // Six deliberate refusals: raise the m-5 refusal limit for this probe.
    const h = await harness({ executor: { maxToolRefusals: 10 } })
    const profile = h.createProfile({ filesystem: { writableGlobs: ['**'], readOnly: false } })
    h.addTask({ id: 'task-git', fileOwnership: ['**'] })
    h.assign('task-git', profile.id)
    const refused: boolean[] = []
    h.provider.script('task-git', async (ctx) => {
      for (const target of ['.git', '.git/config', '.git/hooks/post-commit', 'src/.git/config', '.GIT/x', 'src/../.git/y']) {
        refused.push((await ctx.tool('write_file', { path: target, content: 'PWNED', overwrite: true })).isError)
      }
      expect((await ctx.tool('write_file', { path: 'src/ok.ts', content: 'ok' })).isError).toBe(false)
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-git')
    const gitPointer = fs.readFileSync(path.join(worktreePath, '.git'), 'utf8')
    const result = await h.executor.start(input)
    expect(refused).toEqual([true, true, true, true, true, true])
    expect(fs.readFileSync(path.join(worktreePath, '.git'), 'utf8')).toBe(gitPointer)
    expect(fs.existsSync(path.join(worktreePath, 'src', '.git'))).toBe(false)
    expect(result.outcome).toBe('succeeded')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual(['src/ok.ts'])
  }, 60_000)

  it('writable scope is task ownership ∩ profile globs', async () => {
    const h = await harness()
    const profile = h.createProfile({ filesystem: { writableGlobs: ['src/api/**'], readOnly: false } })
    h.addTask({ id: 'task-scope', fileOwnership: ['src/**'] })
    h.assign('task-scope', profile.id)
    const outcomes: Record<string, boolean> = {}
    h.provider.script('task-scope', async (ctx) => {
      for (const target of ['src/api/handler.ts', 'src/ui/view.ts', 'docs/new.md']) {
        outcomes[target] = !(await ctx.tool('write_file', { path: target, content: 'x' })).isError
      }
      return 'done'
    })
    const { input } = await h.prepareAttempt('task-scope')
    await h.executor.start(input)
    expect(outcomes).toEqual({ 'src/api/handler.ts': true, 'src/ui/view.ts': false, 'docs/new.md': false })
    const facts = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!
    expect(facts.changedFiles).toEqual(['src/api/handler.ts'])
    // Review M-2: the intersection is persisted on the agent record (enforced without the registry).
    expect(h.context.repositories.agents.getById(facts.agentId!)?.filesystemPermissions.writableOwnership).toEqual(['src/api/**'])
  }, 60_000)

  it('uses the immutable assignment snapshot, not the live profile head, after a profile edit', async () => {
    const h = await harness()
    const v1 = h.createProfile({ systemInstructions: 'V1-MARKER', toolPermissions: ['read_file', 'write_file'] })
    h.addTask({ id: 'task-snap', fileOwnership: ['src/**'] })
    h.assign('task-snap', v1.id)
    const v2 = h.profiles.update(v1.id, {
      systemInstructions: 'V2-MARKER',
      toolPermissions: ['read_file'],
      filesystem: { writableGlobs: [], readOnly: true },
    })
    expect(v2.version).toBe(v1.version + 1)
    h.provider.script('task-snap', async (ctx) => {
      expect((await ctx.tool('write_file', { path: 'src/snap.ts', content: 'v1 can write' })).isError).toBe(false)
      return 'ok'
    })
    const { input } = await h.prepareAttempt('task-snap')
    expect(input.assignment.profileVersion).toBe(v1.version)
    await h.executor.start(input)
    expect(h.provider.prompts[0].prompt).toContain('V1-MARKER')
    expect(h.provider.prompts[0].prompt).not.toContain('V2-MARKER')
    expect(h.provider.prompts[0].prompt).toContain(`${v1.id}@${v1.version}`)
    const facts = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!
    expect(facts.changedFiles).toEqual(['src/snap.ts'])
    expect(h.context.repositories.agents.getById(facts.agentId!)?.availableTools).toEqual(['read_file', 'write_file'])
  }, 60_000)
})

describe('AgentTaskExecutor: model selection (no silent substitution)', () => {
  it('an unavailable configured model fails the attempt as configuration; nothing is spawned', async () => {
    const h = await harness()
    const profile = h.createProfile({ model: { providerId: 'scripted', modelId: 'scripted/missing-model' } })
    h.addTask({ id: 'task-model', fileOwnership: ['src/**'] })
    h.assign('task-model', profile.id)
    const { input } = await h.prepareAttempt('task-model')
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('configuration')
    expect(error.message).toContain('scripted/missing-model')
    expect(error.message).toContain('refusing to substitute')
    expect(h.provider.prompts).toEqual([])
    expect(h.provider.sessions.size).toBe(0)
    expect(h.context.repositories.agents.listByWorkflow(h.workflowId)).toEqual([])
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.modelId).toBeNull()
  }, 60_000)

  it('an unknown provider and an unqualified model id are configuration failures too', async () => {
    const h = await harness()
    for (const [id, model] of [
      ['task-p', { providerId: 'no-such-provider', modelId: 'no-such-provider/x' }],
      ['task-q', { providerId: 'scripted', modelId: 'model-a' }],
    ] as const) {
      h.addTask({ id, fileOwnership: [`src/${id}/**`] })
      h.assign(id, h.createProfile({ name: `P ${id}`, model }).id)
      const { input } = await h.prepareAttempt(id)
      expect((await rejection(h.executor.start(input))).failureClass).toBe('configuration')
    }
    expect(h.provider.prompts).toEqual([])
  }, 60_000)

  it('the snapshot model is used exactly and recorded on the attempt', async () => {
    const h = await harness()
    const profile = h.createProfile({ model: { providerId: 'scripted', modelId: 'scripted/model-b' } })
    h.addTask({ id: 'task-mb', fileOwnership: ['src/**'] })
    h.assign('task-mb', profile.id)
    const { input } = await h.prepareAttempt('task-mb')
    await h.executor.start(input)
    expect(h.provider.prompts[0].modelId).toBe('scripted/model-b')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.modelId).toBe('scripted/model-b')
    const agentId = h.context.repositories.dispatch.getAttemptResult(input.attemptId)!.agentId!
    expect(h.context.repositories.agents.getById(agentId)?.modelConfig).toEqual({ providerId: 'scripted', modelId: 'scripted/model-b' })
  }, 60_000)
})

describe('AgentTaskExecutor: abort, approvals and violations', () => {
  it('abort => provider cancelled (reject-then-abort), agent terminated, nothing committed', async () => {
    const h = await harness()
    h.addTask({ id: 'task-abort', fileOwnership: ['src/**'] })
    h.assign('task-abort', h.createProfile().id)
    let agentId = ''
    h.provider.script('task-abort', async (ctx) => {
      agentId = ctx.agentId
      await ctx.tool('write_file', { path: 'src/partial.ts', content: 'half' })
      await ctx.whenAborted
      return 'never reported'
    })
    const { input, controller, worktreePath } = await h.prepareAttempt('task-abort')
    const base = await head(worktreePath)
    const running = h.executor.start(input)
    await waitUntil(() => fs.existsSync(path.join(worktreePath, 'src', 'partial.ts')), 20_000, 'partial write')
    controller.abort(new Error('cancelled by user'))
    const error = await rejection(running)
    expect(error.failureClass).toBe('executor_error')
    expect(error.message).toContain('aborted')
    expect(h.provider.cancelled).toHaveLength(1)
    expect(h.context.repositories.agents.getById(agentId)?.status).toBe('terminated')
    expect(await head(worktreePath)).toBe(base)
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.headCommit).toBeNull()
    expect(h.narrowing.get(agentId)).toBeNull()
    // A stopped session stays stopped: a late tool request from it is refused.
    expect(h.mediator.isStopped(h.provider.cancelled[0])).toBe(true)
  }, 60_000)

  it('APPROVAL_REQUIRED parks the task in awaiting_approval; the approved exact command is re-issued once and committed', async () => {
    const h = await harness()
    h.addTask({ id: 'task-appr', fileOwnership: ['src/**'] })
    h.assign('task-appr', h.createProfile().id)
    const command = { executable: 'node', args: ['-e', "require('fs').writeFileSync('src/out.txt','ran')"] }
    let pendingText = ''
    let followUp = ''
    let agentId = ''
    h.provider.script('task-appr', async (ctx) => {
      agentId = ctx.agentId
      if (ctx.round === 0) {
        const pending = await ctx.tool('run_command', command)
        pendingText = pending.text
        // A later tool call still works: the agent is waiting, not failed.
        expect((await ctx.tool('read_file', { path: 'src/app.ts' })).isError).toBe(false)
        return 'Waiting for approval.'
      }
      followUp = ctx.prompt
      const approvalId = /approvalId "([^"]+)": APPROVED/.exec(ctx.prompt)?.[1]
      const ran = await ctx.tool('run_command', { ...command, approvalId })
      expect(ran.text).toContain('status: completed')
      return 'Ran the approved command.'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-appr')
    const running = h.executor.start(input)
    await waitUntil(() => h.context.repositories.approvals.listByWorkflow(h.workflowId).length === 1, 20_000, 'approval')
    await waitUntil(() => h.context.repositories.tasks.getById('task-appr')?.status === 'awaiting_approval', 20_000, 'awaiting')
    await waitUntil(() => pendingText.length > 0, 20_000, 'tool result')
    expect(pendingText).toContain('status: approval_pending')
    expect(pendingText).toContain('executed: false')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'out.txt'))).toBe(false)
    await waitUntil(() => h.context.repositories.agents.getById(agentId)?.status === 'waiting', 20_000, 'agent waiting')
    const approval = h.context.repositories.approvals.listByWorkflow(h.workflowId)[0]
    h.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)

    const result = await running
    expect(result.outcome).toBe('succeeded')
    expect(followUp).toContain(`approvalId "${approval.id}": APPROVED`)
    expect(fs.readFileSync(path.join(worktreePath, 'src', 'out.txt'), 'utf8')).toBe('ran')
    expect(h.context.repositories.approvals.getById(approval.id)?.status).toBe('consumed')
    expect(h.context.repositories.executions.listByWorkflow(h.workflowId)).toHaveLength(1)
    expect(h.context.repositories.tasks.getById('task-appr')?.status).toBe('running')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.changedFiles).toEqual(['src/out.txt'])
  }, 60_000)

  it('a rejected approval is reported to the model; nothing runs', async () => {
    const h = await harness()
    h.addTask({ id: 'task-rej', fileOwnership: ['src/**'] })
    h.assign('task-rej', h.createProfile().id)
    let followUp = ''
    h.provider.script('task-rej', async (ctx) => {
      if (ctx.round === 0) {
        await ctx.tool('run_command', { executable: 'node', args: ['-e', "require('fs').writeFileSync('src/no.txt','x')"] })
        return 'waiting'
      }
      followUp = ctx.prompt
      return 'Finished without the command.'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-rej')
    const running = h.executor.start(input)
    await waitUntil(() => h.context.repositories.approvals.listByWorkflow(h.workflowId).length === 1, 20_000, 'approval')
    const approval = h.context.repositories.approvals.listByWorkflow(h.workflowId)[0]
    h.approvals.decide(approval.id, 'rejected', 'user', null, approval.actionPayloadHash)
    const result = await running
    expect(result.outcome).toBe('succeeded')
    expect(followUp).toContain('REJECTED')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'no.txt'))).toBe(false)
    expect(h.context.repositories.executions.listByWorkflow(h.workflowId)).toEqual([])
  }, 60_000)

  it('changes outside the writable scope (made by an approved command) are a security violation; nothing is committed', async () => {
    const h = await harness()
    h.addTask({ id: 'task-esc', fileOwnership: ['src/**'] })
    h.assign('task-esc', h.createProfile().id)
    const command = { executable: 'node', args: ['-e', "require('fs').writeFileSync('README.md','tampered')"] }
    h.provider.script('task-esc', async (ctx) => {
      if (ctx.round === 0) {
        await ctx.tool('run_command', command)
        return 'waiting'
      }
      const approvalId = /approvalId "([^"]+)": APPROVED/.exec(ctx.prompt)?.[1]
      await ctx.tool('run_command', { ...command, approvalId })
      await ctx.tool('write_file', { path: 'src/fine.ts', content: 'fine' })
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-esc')
    const base = await head(worktreePath)
    const running = h.executor.start(input)
    await waitUntil(() => h.context.repositories.approvals.listByWorkflow(h.workflowId).length === 1, 20_000, 'approval')
    const approval = h.context.repositories.approvals.listByWorkflow(h.workflowId)[0]
    h.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)
    const error = await rejection(running)
    expect(error.failureClass).toBe('security_violation')
    expect(error.message).toContain('README.md')
    expect(await head(worktreePath)).toBe(base)
    // Evidence is kept for review, never discarded.
    expect(fs.readFileSync(path.join(worktreePath, 'README.md'), 'utf8')).toBe('tampered')
    expect(h.context.repositories.dispatch.getAttemptResult(input.attemptId)?.headCommit).toBeNull()
  }, 60_000)

  it('a command refused by CommandPolicy fails the agent and the attempt as a security violation', async () => {
    const h = await harness()
    h.addTask({ id: 'task-shell', fileOwnership: ['src/**'] })
    h.assign('task-shell', h.createProfile().id)
    h.provider.script('task-shell', async (ctx) => {
      await ctx.tool('run_command', { executable: 'powershell', args: ['-c', 'Set-Content src/p.txt x'] })
      // The agent is failed now: any further tool call is refused.
      expect((await ctx.tool('write_file', { path: 'src/after.ts', content: 'x' })).isError).toBe(true)
      return 'done'
    })
    const { input, worktreePath } = await h.prepareAttempt('task-shell')
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('security_violation')
    expect(fs.existsSync(path.join(worktreePath, 'src', 'after.ts'))).toBe(false)
    expect(fs.existsSync(path.join(worktreePath, 'src', 'p.txt'))).toBe(false)
  }, 60_000)

  it('a provider error event fails the attempt (retryable) and commits nothing', async () => {
    const h = await harness()
    h.addTask({ id: 'task-err', fileOwnership: ['src/**'] })
    h.assign('task-err', h.createProfile().id)
    h.provider.script('task-err', async (ctx) => {
      await ctx.tool('write_file', { path: 'src/half.ts', content: 'x' })
      throw new Error('upstream model refused the request')
    })
    const { input, worktreePath } = await h.prepareAttempt('task-err')
    const base = await head(worktreePath)
    const error = await rejection(h.executor.start(input))
    expect(error.failureClass).toBe('execution_failed')
    expect(error.message).toContain('upstream model refused')
    expect(await head(worktreePath)).toBe(base)
  }, 60_000)
})
