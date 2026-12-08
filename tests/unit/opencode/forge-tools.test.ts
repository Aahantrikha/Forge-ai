import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionJobView, StructuredCommand, ToolName } from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { AgentToolNarrowingRegistry, ForgeToolExecutor, isProtectedPath, normalizeRelativePath } from '../../../electron/opencode/forge-tools'
import type { ForgeToolName } from '../../../electron/opencode/execution-profiles'
import type { SessionBinding } from '../../../electron/opencode/permission-mediator'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { withTempContext } from '../../helpers'

const CODING: ToolName[] = ['read_file', 'search_codebase', 'list_directory', 'edit_file', 'write_file', 'execute_command']
const cleanup: string[] = []

afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    // Remove links first so cleanup can never follow one out of the sandbox.
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (entry.isSymbolicLink()) fs.rmSync(path.join(dir, entry.name), { force: true })
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  cleanup.push(dir)
  return dir
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) out[path.relative(dir, full)] = '<link>'
      else if (entry.isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

interface Harness {
  root: string
  outside: string
  run: (tool: ForgeToolName, args: unknown) => Promise<string>
  commands: StructuredCommand[]
  setAgent: (patch: { status?: string; tools?: ToolName[]; ownership?: string[] }) => void
  context: ForgeContext
  worktreeId: string
  attemptId: string | null
}

function withWorker<T>(
  fn: (harness: Harness) => Promise<T>,
  options: { tools?: ToolName[]; ownership?: string[]; attemptBound?: boolean; noAuditCallback?: boolean; requireCommandApproval?: boolean } = {}
): Promise<T> {
  return withAsyncContext(async (context) => {
    const root = tempDir('forge-tools-root-')
    const outside = tempDir('forge-tools-outside-')
    fs.mkdirSync(path.join(root, 'src'))
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'alpha\nbeta\n')
    fs.writeFileSync(path.join(root, 'README.md'), 'readme\n')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET')

    context.repositories.projects.upsert({ id: 'p1', name: 'P', path: root })
    context.repositories.workflows.create({ id: 'w1', projectId: 'p1', objective: 'test' })
    // Worker side effects require an assigned worktree whose real path is the tool root.
    const worktree = context.repositories.worktrees.create({
      workflowId: 'w1',
      sourceRepository: root,
      path: root,
      branch: 'forge/w1/backend',
      baseCommit: 'abc123',
    })
    const agent = context.repositories.agents.create({
      id: 'agent-1',
      workflowId: 'w1',
      role: 'backend',
      systemInstructions: 'x',
      modelConfig: { providerId: 'opencode', modelId: 'opencode/big-pickle' },
      worktreeId: worktree.id,
      availableTools: options.tools ?? CODING,
      filesystemPermissions: { roots: [root], writableOwnership: options.ownership ?? ['src/**'] },
      workingDirectory: root,
    })
    let attemptId: string | null = null
    let taskId: string | null = null
    const narrowing = new AgentToolNarrowingRegistry()
    if (options.attemptBound) {
      const profile = context.repositories.agentProfiles.create('audit-coder', {
        name: 'Audit Coder', role: 'backend', specialization: 'audit fixture',
        systemInstructions: 'Use Forge tools.', skills: [], model: null,
        toolPermissions: ['write_file', 'edit_file', 'run_command'],
        filesystem: { writableGlobs: ['src/**'], readOnly: false },
        budgets: { tokenBudget: 1_000, timeoutMs: 30_000, maxRetries: 1 },
        maxConcurrentInstances: 1,
      }, false)
      const task = context.repositories.tasks.create({
        workflowId: 'w1', objective: 'Audit tool calls', taskType: 'coding',
        acceptanceCriteria: ['The write is recorded'], fileOwnership: ['src/**'],
        dependencies: [], maxAttempts: 1,
      })
      taskId = task.id
      context.repositories.taskAssignments.insert({
        id: 'audit-assignment', workflowId: 'w1', taskId,
        profile, mode: 'manual', source: 'user', actor: 'test',
        rationale: 'audit fixture', suggestedRole: null,
      })
      const at = Date.now()
      const attempt = context.repositories.dispatch.insertClaimed({
        workflowId: 'w1', taskId, attempt: 1, assignmentId: 'audit-assignment',
        profileId: profile.id, profileVersion: profile.version,
        leaseOwner: 'test', leaseExpiresAt: at + 30_000,
        timeoutMs: 30_000, maxAttempts: 1, deadlineAt: at + 30_000,
      })
      attemptId = attempt.id
      context.repositories.dispatch.recordAttemptAgent(attempt.id, {
        agentId: agent.id, modelId: 'opencode/big-pickle', baseCommit: 'a'.repeat(40),
      })
      context.repositories.agents.update(agent.id, { assignedTaskId: taskId })
      narrowing.set(agent.id, { allowedTools: ['write_file', 'edit_file', 'run_command'], readOnly: false, writableGlobSets: [['src/**']] })
    }
    const commands: StructuredCommand[] = []
    const executor = new ForgeToolExecutor({
      repositories: context.repositories,
      narrowing,
      ...(options.attemptBound && !options.noAuditCallback ? {
        recordToolAudit: (record) => context.events.emit({
          type: 'agent:tool_audit', workflowId: record.workflowId, taskId: record.taskId,
          agentId: record.agentId, correlationId: record.attemptId,
          payload: {
            callId: record.callId, tool: record.tool, status: record.status, path: record.path,
            commandLabel: record.commandLabel,
            approvalId: record.approvalId, failureCode: record.failureCode,
          },
        }),
      } : {}),
      getCommandRunner: () => async (_agentId, command, requestOptions): Promise<ExecutionJobView> => {
        commands.push(command)
        if (options.requireCommandApproval && !requestOptions.approvalId) {
          const approvalId = command.args.includes('TOP_SECRET_SAMPLE') ? 'approval-secret-2' : 'approval-command-1'
          throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'Approval required.', { approvalId })
        }
        return { id: 'job', status: 'completed', exitCode: 0, stdout: 'ok', stderr: '', startedAt: 1, finishedAt: 2, worktreeId: null }
      },
    })
    const binding: SessionBinding = {
      providerSessionId: 'ses_w',
      profile: 'worker',
      directory: outside,
      toolRoot: null,
      agentId: agent.id,
      workflowId: 'w1',
      taskId,
    }
    return fn({
      root,
      outside,
      commands,
      context,
      worktreeId: worktree.id,
      attemptId,
      run: (tool, args) => executor.execute(tool, args, binding),
      setAgent: (patch) => {
        context.repositories.agents.update(agent.id, {
          ...(patch.status ? { status: patch.status as never } : {}),
          ...(patch.tools ? { availableTools: patch.tools } : {}),
          ...(patch.ownership ? { filesystemPermissions: { roots: [root], writableOwnership: patch.ownership } } : {}),
        })
      },
    })
  })
}

/** Like withTempContext, but keeps the database open until the async body settles. */
async function withAsyncContext<T>(fn: (context: ForgeContext) => Promise<T>): Promise<T> {
  const dir = tempDir('forge-tools-db-')
  const context = createForgeContext(dir)
  try {
    return await fn(context)
  } finally {
    disposeForgeContext(context)
  }
}

function chatExecutor(root: string) {
  return withTempContext((context) => {
    const executor = new ForgeToolExecutor({ repositories: context.repositories, getCommandRunner: () => null })
    const make = (profile: SessionBinding['profile']): SessionBinding => ({
      providerSessionId: `ses_${profile}`,
      profile,
      directory: root,
      toolRoot: profile === 'chat' ? root : null,
      agentId: null,
      workflowId: null,
      taskId: null,
    })
    return { run: (profile: SessionBinding['profile'], tool: ForgeToolName, args: unknown) => executor.execute(tool, args, make(profile)) }
  })
}

describe('attempt-bound side-effect audit', () => {
  it('records a successful Forge write with one matched start and terminal event', () =>
    withWorker(async ({ root, run, context, attemptId }) => {
      await run('write_file', { path: 'src/audit.ts', content: 'HELLO' })
      await expect(run('write_file', { path: 'README.md', content: 'OUT OF SCOPE' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(fs.readFileSync(path.join(root, 'src', 'audit.ts'), 'utf8')).toBe('HELLO')
      const attempt = context.repositories.dispatch.getById(attemptId!)!
      const events = context.repositories.events.listToolAudit('w1', attempt.taskId, attemptId!)
      expect(events).toHaveLength(4)
      expect(events.slice(0, 2).map((event) => event.payload)).toEqual([
        expect.objectContaining({ tool: 'write_file', status: 'started', path: 'src/audit.ts' }),
        expect.objectContaining({ tool: 'write_file', status: 'completed', path: 'src/audit.ts' }),
      ])
      expect(events[0].payload.callId).toBe(events[1].payload.callId)
      expect(events.slice(2).map((event) => event.payload)).toEqual([
        expect.objectContaining({ tool: 'write_file', status: 'started', path: 'README.md', failureCode: null }),
        expect.objectContaining({ tool: 'write_file', status: 'failed', path: 'README.md', failureCode: null, approvalId: null }),
      ])
    }, { attemptBound: true }))

  it('refuses an attempt-bound write before touching disk when durable audit is unavailable', () =>
    withWorker(async ({ root, run, context, attemptId }) => {
      await expect(run('write_file', { path: 'src/audit.ts', content: 'HELLO' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(fs.existsSync(path.join(root, 'src', 'audit.ts'))).toBe(false)
      const attempt = context.repositories.dispatch.getById(attemptId!)!
      expect(context.repositories.events.listToolAudit('w1', attempt.taskId, attemptId!)).toEqual([])
    }, { attemptBound: true, noAuditCallback: true }))

  it('links an approval-request retry and redacts non-allowlisted command text', () =>
    withWorker(async ({ run, context, attemptId }) => {
      await expect(run('run_command', { executable: 'node', args: ['check.cjs'] })).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
      await run('run_command', { executable: 'node', args: ['check.cjs'], approvalId: 'approval-command-1' })
      const attempt = context.repositories.dispatch.getById(attemptId!)!
      const events = context.repositories.events.listToolAudit('w1', attempt.taskId, attemptId!)
      expect(events).toHaveLength(4)
      const payloads = events.map((event) => event.payload)
      expect(payloads[0]).toMatchObject({ tool: 'run_command', status: 'started', commandLabel: 'node check.cjs', approvalId: null })
      expect(payloads[1]).toMatchObject({ tool: 'run_command', status: 'failed', failureCode: 'APPROVAL_REQUIRED', approvalId: 'approval-command-1' })
      expect(payloads[1].commandLabel).toBe('node check.cjs')
      expect(payloads[2].approvalId).toBe('approval-command-1')
      expect(payloads[3]).toMatchObject({ status: 'completed', approvalId: 'approval-command-1', failureCode: null })
      await expect(run('run_command', { executable: 'node', args: ['-e', 'TOP_SECRET_SAMPLE'] })).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
      const allEvents = context.repositories.events.listToolAudit('w1', attempt.taskId, attemptId!)
      const redactedAttempt = allEvents.slice(-2).map((event) => event.payload)
      expect(redactedAttempt).toMatchObject([
        { status: 'started', commandLabel: null },
        { status: 'failed', commandLabel: null, approvalId: 'approval-secret-2', failureCode: 'APPROVAL_REQUIRED' },
      ])
      expect(JSON.stringify(redactedAttempt)).not.toContain('TOP_SECRET_SAMPLE')
      expect(JSON.stringify(allEvents)).not.toContain('commandFingerprint')
    }, { attemptBound: true, requireCommandApproval: true }))
})

describe('path normalization', () => {
  it.each([
    'C:\\Windows\\system32\\x',
    'c:/x',
    'C:x',
    '/etc/passwd',
    '\\\\server\\share\\x',
    'src/a.ts:stream',
    'src/a.ts.',
    'src/a.ts ',
    'src/NUL',
    'con.txt',
    'a\0b',
    '',
  ])('refuses %j before touching the filesystem', (input) => {
    expect(() => normalizeRelativePath(input)).toThrow()
  })

  it('accepts both separators and collapses redundant segments', () => {
    expect(normalizeRelativePath('./src//lib\\x.ts')).toBe(['src', 'lib', 'x.ts'].join(path.sep))
    expect(normalizeRelativePath('.')).toBe('.')
  })

  it.each(['.env', '.env.local', 'config/.ENV', '.git/config', 'a/.git/hooks/pre-commit', 'keys/server.pem', 'id_rsa'])(
    'treats %s as protected',
    (input) => expect(isProtectedPath(input)).toBe(true)
  )

  it.each(['.env.example', 'src/environment.ts', '.gitignore', 'src/git.ts'])('does not over-block %s', (input) =>
    expect(isProtectedPath(input)).toBe(false)
  )
})

describe('worker communication', () => {
  it('pages all messages in the authenticated worker inbox', () =>
    withWorker(async ({ run, context, root }) => {
      context.repositories.agents.create({
        id: 'page-sender', workflowId: 'w1', role: 'reviewer', systemInstructions: '',
        modelConfig: { providerId: 'opencode', modelId: 'test' }, workingDirectory: root,
      })
      for (let i = 0; i < 51; i++) {
        context.repositories.messages.create({
          workflowId: 'w1', senderId: 'page-sender', receiverId: 'agent-1',
          type: 'handoff', content: `Handoff ${i}`,
        })
      }
      const first = JSON.parse(await run('read_messages', { cursor: 0 }))
      expect(first.messages).toHaveLength(50)
      expect(first.hasMore).toBe(true)
      const second = JSON.parse(await run('read_messages', { cursor: first.cursor }))
      expect(second.messages.map((message: { content: string }) => message.content)).toEqual(['Handoff 50'])
      expect(second.hasMore).toBe(false)
    }, { tools: ['read_messages'] }))

  it('delivers an unaddressed message to workers on other tasks in the same workflow', () =>
    withWorker(async ({ run, context, root }) => {
      const senderTask = context.repositories.tasks.create({ workflowId: 'w1', objective: 'Sender task', taskType: 'coding' })
      const receiverTask = context.repositories.tasks.create({ workflowId: 'w1', objective: 'Receiver task', taskType: 'coding' })
      context.repositories.agents.update('agent-1', { assignedTaskId: senderTask.id })
      context.repositories.agents.create({
        id: 'agent-2', workflowId: 'w1', role: 'reviewer', systemInstructions: 'review',
        modelConfig: { providerId: 'opencode', modelId: 'test' },
        assignedTaskId: receiverTask.id, availableTools: ['read_messages'], workingDirectory: root,
      })
      await run('send_message', { type: 'handoff', content: 'Coordinate the integration.' })
      const receiverExecutor = new ForgeToolExecutor({ repositories: context.repositories, getCommandRunner: () => null })
      const received = await receiverExecutor.execute('read_messages', {}, {
        providerSessionId: 'ses_receiver', profile: 'worker', directory: root, toolRoot: null,
        agentId: 'agent-2', workflowId: 'w1', taskId: receiverTask.id,
      })
      expect(JSON.parse(received).messages).toEqual([expect.objectContaining({
        senderId: 'agent-1', receiverId: null, taskId: senderTask.id, content: 'Coordinate the integration.',
      })])
      expect(context.repositories.messages.listByTask('w1', senderTask.id)).toEqual([
        expect.objectContaining({ content: 'Coordinate the integration.' }),
      ])
    }, { tools: ['send_message', 'read_messages'] }))

  it('records messages from the authenticated worker and refuses caller-supplied identity or cross-workflow receivers', () =>
    withWorker(async ({ run, context }) => {
      context.repositories.workflows.create({ id: 'w2', projectId: 'p1', objective: 'other' })
      context.repositories.agents.create({
        id: 'agent-2',
        workflowId: 'w1',
        role: 'reviewer',
        systemInstructions: 'review',
        modelConfig: { providerId: 'opencode', modelId: 'test' },
        workingDirectory: context.repositories.projects.getById('p1')!.path,
      })
      context.repositories.agents.create({
        id: 'agent-3',
        workflowId: 'w1',
        role: 'frontend',
        systemInstructions: 'frontend',
        modelConfig: { providerId: 'opencode', modelId: 'test' },
        workingDirectory: context.repositories.projects.getById('p1')!.path,
      })
      context.repositories.agents.create({
        id: 'agent-outside-workflow',
        workflowId: 'w2',
        role: 'reviewer',
        systemInstructions: 'review',
        modelConfig: { providerId: 'opencode', modelId: 'test' },
        workingDirectory: context.repositories.projects.getById('p1')!.path,
      })

      const result = await run('send_message', { receiverId: 'agent-2', type: 'handoff', content: 'Review the parser results.' })
      expect(result).toContain('Message recorded')
      const messages = context.repositories.messages.listByWorkflow('w1')
      expect(messages[0]).toMatchObject({ senderId: 'agent-1', receiverId: 'agent-2', type: 'handoff' })
      await expect(run('send_message', { senderId: 'agent-2', receiverId: 'agent-2', type: 'question', content: 'spoof' })).rejects.toThrow()
      await expect(run('send_message', { receiverId: 'agent-outside-workflow', type: 'question', content: 'cross workflow' })).rejects.toThrow()
      const receiverExecutor = new ForgeToolExecutor({ repositories: context.repositories, getCommandRunner: () => null })
      const received = await receiverExecutor.execute('read_messages', {}, {
        providerSessionId: 'ses_receiver',
        profile: 'worker',
        directory: context.repositories.projects.getById('p1')!.path,
        toolRoot: null,
        agentId: 'agent-2',
        workflowId: 'w1',
        taskId: null,
      })
      expect(JSON.parse(received).messages).toEqual([expect.objectContaining({ senderId: 'agent-1', receiverId: 'agent-2', content: 'Review the parser results.' })])
      const privateToOther = await receiverExecutor.execute('read_messages', {}, {
        providerSessionId: 'ses_other',
        profile: 'worker',
        directory: context.repositories.projects.getById('p1')!.path,
        toolRoot: null,
        agentId: 'agent-3',
        workflowId: 'w1',
        taskId: null,
      })
      expect(JSON.parse(privateToOther).messages).toEqual([])
      context.repositories.messages.closeInbox('agent-2')
      await expect(run('send_message', { receiverId: 'agent-2', type: 'handoff', content: 'After final poll.' }))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      context.repositories.agents.update('agent-3', { status: 'completed' })
      await expect(run('send_message', { receiverId: 'agent-3', type: 'handoff', content: 'Too late.' }))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(context.repositories.messages.listByWorkflow('w1')).toHaveLength(1)
    })
  )
})

describe('worker file creation and modification', () => {
  it('creates a new owned file and reports it', () =>
    withWorker(async ({ root, run }) => {
      const result = await run('write_file', { path: 'src/new/file.ts', content: 'NEW' })
      expect(result).toContain('Created src/new/file.ts')
      expect(fs.readFileSync(path.join(root, 'src', 'new', 'file.ts'), 'utf8')).toBe('NEW')
    }))

  it('refuses to overwrite unless explicitly asked, leaving the file unchanged', () =>
    withWorker(async ({ root, run }) => {
      await expect(run('write_file', { path: 'src/a.ts', content: 'REPLACED' })).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('alpha\nbeta\n')
      await run('write_file', { path: 'src/a.ts', content: 'REPLACED', overwrite: true })
      expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('REPLACED')
    }))

  it('edits exactly one occurrence and refuses ambiguous or missing matches', () =>
    withWorker(async ({ root, run }) => {
      await run('edit_file', { path: 'src/a.ts', oldText: 'beta', newText: 'GAMMA' })
      expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('alpha\nGAMMA\n')
      await expect(run('edit_file', { path: 'src/a.ts', oldText: 'a', newText: 'b' })).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(run('edit_file', { path: 'src/a.ts', oldText: 'zzz', newText: 'b' })).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(run('edit_file', { path: 'src/missing.ts', oldText: 'a', newText: 'b' })).rejects.toThrow()
      expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('alpha\nGAMMA\n')
    }))

  it('enforces writableOwnership for create, overwrite and edit', () =>
    withWorker(async ({ root, run }) => {
      const before = snapshot(root)
      await expect(run('write_file', { path: 'docs/x.md', content: 'X' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(run('write_file', { path: 'README.md', content: 'X', overwrite: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(run('edit_file', { path: 'README.md', oldText: 'readme', newText: 'X' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(run('write_file', { path: 'package.json', content: '{}' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(snapshot(root)).toEqual(before)
    }))

  it('enforces the role tool list', () =>
    withWorker(
      async ({ root, run }) => {
        const before = snapshot(root)
        await expect(run('write_file', { path: 'src/x.ts', content: 'X' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await expect(run('edit_file', { path: 'src/a.ts', oldText: 'beta', newText: 'X' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        expect(await run('read_file', { path: 'src/a.ts' })).toContain('alpha')
        expect(snapshot(root)).toEqual(before)
      },
      { tools: ['read_file', 'search_codebase', 'list_directory'] }
    ))

  it('never writes protected paths even when ownership would allow it', () =>
    withWorker(
      async ({ root, run }) => {
        fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true })
        const before = snapshot(root)
        for (const target of ['.git/hooks/pre-commit', '.env', 'src/.env.local', 'src/key.pem']) {
          await expect(run('write_file', { path: target, content: 'X' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        }
        expect(snapshot(root)).toEqual(before)
      },
      { ownership: ['**'] }
    ))

  it('stops a failed or terminated agent from using tools', () =>
    withWorker(async ({ root, run, setAgent }) => {
      setAgent({ status: 'terminated' })
      const before = snapshot(root)
      await expect(run('write_file', { path: 'src/x.ts', content: 'X' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(run('read_file', { path: 'src/a.ts' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(snapshot(root)).toEqual(before)
    }))
})

describe('real-path validation', () => {
  const ATTEMPTS = (outside: string) => [
    path.join(outside, 'abs.txt'),
    path.join(outside, 'abs.txt').replace(/\\/g, '/'),
    path.join(outside, 'abs.txt').toUpperCase(),
    '../escape.txt',
    'src/../../escape.txt',
    'src\\..\\..\\escape.txt',
    '..\\..\\..\\..\\Windows\\Temp\\forge-escape.txt',
  ]

  it('refuses absolute, traversal, case-variant and alternate-separator escapes with no side effect', () =>
    withWorker(
      async ({ root, outside, run }) => {
        const beforeRoot = snapshot(root)
        const beforeOutside = snapshot(outside)
        const parent = path.dirname(root)
        const parentBefore = fs.readdirSync(parent).filter((name) => name.includes('escape'))
        for (const target of ATTEMPTS(outside)) {
          await expect(run('write_file', { path: target, content: 'PWNED', overwrite: true })).rejects.toThrow()
          await expect(run('read_file', { path: target })).rejects.toThrow()
        }
        expect(snapshot(root)).toEqual(beforeRoot)
        expect(snapshot(outside)).toEqual(beforeOutside)
        expect(fs.readdirSync(parent).filter((name) => name.includes('escape'))).toEqual(parentBefore)
      },
      { ownership: ['**'] }
    ))

  it('refuses to read, list, search, create, overwrite or edit through a junction that leaves the root', () =>
    withWorker(
      async ({ root, outside, run }) => {
        fs.symlinkSync(outside, path.join(root, 'src', 'jlink'), 'junction')
        const beforeOutside = snapshot(outside)
        await expect(run('write_file', { path: 'src/jlink/new.txt', content: 'PWNED' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await expect(run('write_file', { path: 'src/jlink/secret.txt', content: 'PWNED', overwrite: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await expect(run('edit_file', { path: 'src/jlink/secret.txt', oldText: 'OUTSIDE', newText: 'PWNED' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await expect(run('read_file', { path: 'src/jlink/secret.txt' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await expect(run('list_directory', { path: 'src/jlink' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        expect(await run('search_codebase', { query: 'OUTSIDE-SECRET' })).toBe('No matches.')
        expect(await run('list_directory', { path: 'src' })).toContain('jlink (link, not followed)')
        expect(snapshot(outside)).toEqual(beforeOutside)
      },
      { ownership: ['**'] }
    ))

  it('refuses a file symlink that points outside the root', (testContext) =>
    withWorker(
      async ({ root, outside, run }) => {
        try {
          fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'src', 'slink.txt'), 'file')
        } catch (error) {
          // Creating file symlinks on Windows needs elevation or Developer Mode.
          // It must show as skipped, never as passed.
          if ((error as NodeJS.ErrnoException).code === 'EPERM') testContext.skip()
          throw error
        }
        await expect(run('read_file', { path: 'src/slink.txt' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await expect(run('write_file', { path: 'src/slink.txt', content: 'PWNED', overwrite: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('OUTSIDE-SECRET')
      },
      { ownership: ['**'] }
    ))

  it('treats case variants inside the root as the same real file', () =>
    withWorker(async ({ root, run }) => {
      if (process.platform !== 'win32') return
      await run('write_file', { path: 'SRC/A.TS', content: 'CASE', overwrite: true })
      expect(fs.readdirSync(path.join(root, 'src'))).toEqual(['a.ts'])
      expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('CASE')
    }))
})

describe('commands', () => {
  it('routes run_command through the injected runner with a root-contained cwd', () =>
    withWorker(async ({ root, run, commands }) => {
      const output = await run('run_command', { executable: 'node', args: ['-v'], cwd: 'src' })
      expect(output).toContain('status: completed')
      expect(commands).toEqual([{ executable: 'node', args: ['-v'], cwd: path.join(root, 'src') }])
    }))

  it('refuses an absolute or escaping cwd and malformed args without running anything', () =>
    withWorker(async ({ outside, run, commands }) => {
      await expect(run('run_command', { executable: 'node', cwd: outside })).rejects.toThrow()
      await expect(run('run_command', { executable: 'node', args: 'rm -rf' })).rejects.toThrow()
      await expect(run('run_command', { executable: 'node', args: [1] })).rejects.toThrow()
      expect(commands).toEqual([])
    }))
})

describe('worktree confinement (M5.2-G audit regression)', () => {
  const SIDE_EFFECTS: Array<[ForgeToolName, unknown]> = [
    ['write_file', { path: 'src/new.ts', content: 'X' }],
    ['write_file', { path: 'src/a.ts', content: 'X', overwrite: true }],
    ['edit_file', { path: 'src/a.ts', oldText: 'beta', newText: 'X' }],
    ['run_command', { executable: 'node', args: ['-v'] }],
  ]

  async function expectNoSideEffects(
    harness: Harness,
    message: RegExp
  ): Promise<void> {
    const before = snapshot(harness.root)
    for (const [tool, args] of SIDE_EFFECTS) {
      await expect(harness.run(tool, args)).rejects.toThrow(message)
    }
    expect(snapshot(harness.root)).toEqual(before)
    expect(harness.commands).toEqual([])
  }

  it('refuses writes and commands for an agent with no assigned worktree, but still allows reads', () =>
    withWorker(async (harness) => {
      harness.context.repositories.agents.update('agent-1', { worktreeId: null })
      await expectNoSideEffects(harness, /assigned worktree/)
      expect(await harness.run('read_file', { path: 'src/a.ts' })).toContain('alpha')
    }))

  it('refuses writes and commands when the worktree is removed or in error', () =>
    withWorker(async (harness) => {
      harness.context.repositories.worktrees.update(harness.worktreeId, { status: 'removed' })
      await expectNoSideEffects(harness, /not available/)
      harness.context.repositories.worktrees.update(harness.worktreeId, { status: 'error' })
      await expectNoSideEffects(harness, /not available/)
    }))

  it("refuses writes and commands in another workflow's or agent's worktree", () =>
    withWorker(async (harness) => {
      const repos = harness.context.repositories
      repos.workflows.create({ id: 'w2', projectId: 'p1', objective: 'other' })
      // Worktree paths are unique: replace the agent's record with foreign ones at the same path.
      repos.agents.update('agent-1', { worktreeId: null })
      repos.worktrees.delete(harness.worktreeId)
      const foreign = repos.worktrees.create({
        workflowId: 'w2',
        sourceRepository: harness.root,
        path: harness.root,
        branch: 'forge/w2/x',
        baseCommit: 'abc123',
      })
      repos.agents.update('agent-1', { worktreeId: foreign.id })
      await expectNoSideEffects(harness, /not owned/)

      repos.agents.create({
        id: 'agent-2',
        workflowId: 'w1',
        role: 'backend',
        systemInstructions: 'x',
        modelConfig: { providerId: 'opencode', modelId: 'opencode/big-pickle' },
        availableTools: CODING,
        filesystemPermissions: { roots: [harness.root], writableOwnership: ['src/**'] },
        workingDirectory: harness.root,
      })
      repos.agents.update('agent-1', { worktreeId: null })
      repos.worktrees.delete(foreign.id)
      const other = repos.worktrees.create({
        workflowId: 'w1',
        agentId: 'agent-2',
        sourceRepository: harness.root,
        path: harness.root,
        branch: 'forge/w1/agent-2',
        baseCommit: 'abc123',
      })
      repos.agents.update('agent-1', { worktreeId: other.id })
      await expectNoSideEffects(harness, /not owned/)
    }))

  it("refuses writes when the agent's root is not its worktree (for example the user repository)", () =>
    withWorker(async (harness) => {
      const elsewhere = tempDir('forge-tools-wt-')
      const repos = harness.context.repositories
      const worktree = repos.worktrees.create({
        workflowId: 'w1',
        sourceRepository: harness.root,
        path: elsewhere,
        branch: 'forge/w1/elsewhere',
        baseCommit: 'abc123',
      })
      repos.agents.update('agent-1', { worktreeId: worktree.id })
      await expectNoSideEffects(harness, /not its assigned worktree/)
      expect(fs.readdirSync(elsewhere)).toEqual([])
    }))

  it('refuses to write through a hard link, leaving the linked file outside unchanged', () =>
    withWorker(async ({ root, outside, run }) => {
      fs.linkSync(path.join(outside, 'secret.txt'), path.join(root, 'src', 'hard.txt'))
      await expect(run('write_file', { path: 'src/hard.txt', content: 'PWNED', overwrite: true })).rejects.toThrow(/hard links/)
      const edit = run('edit_file', { path: 'src/hard.txt', oldText: 'OUTSIDE', newText: 'PWNED' })
      await expect(edit).rejects.toThrow(/hard links/)
      // Refused before reading: the outside content never reaches the error shown to the model.
      await expect(edit).rejects.not.toThrow(/OUTSIDE-SECRET/)
      // A mismatching oldText must not reveal content either (refusal comes first, not "not found").
      await expect(run('edit_file', { path: 'src/hard.txt', oldText: 'zzz', newText: 'x' })).rejects.toThrow(/hard links/)
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('OUTSIDE-SECRET')
    }))

  it('refuses to read a hard link to an outside file without exposing its content', () =>
    withWorker(async ({ root, outside, run }) => {
      fs.linkSync(path.join(outside, 'secret.txt'), path.join(root, 'src', 'hard.txt'))
      await expect(run('read_file', { path: 'src/hard.txt' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('OUTSIDE-SECRET')
    }))

  it('refuses a read handle that no longer matches the authorized path', () =>
    withWorker(async ({ root, outside, run }) => {
      const authorized = path.join(root, 'src', 'authorized.txt')
      const secret = path.join(outside, 'secret.txt')
      fs.writeFileSync(authorized, 'INSIDE')
      fs.writeFileSync(secret, 'OUTSIDE-SECRET')
      const outsideHandle = fs.openSync(secret, 'r')
      const realOpenSync = fs.openSync
      vi.spyOn(fs, 'openSync').mockImplementation((requestedPath, flags, mode) => {
        const requested = path.resolve(String(requestedPath))
        const expected = path.resolve(authorized)
        if (process.platform === 'win32' ? requested.toLowerCase() === expected.toLowerCase() : requested === expected) {
          return outsideHandle
        }
        return realOpenSync(requestedPath, flags, mode)
      })
      try {
        await expect(run('read_file', { path: 'src/authorized.txt' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      } finally {
        vi.restoreAllMocks()
      }
      expect(fs.readFileSync(secret, 'utf8')).toBe('OUTSIDE-SECRET')
    }))

  it('skips hard links to outside files during code search', () =>
    withWorker(async ({ root, outside, run }) => {
      fs.linkSync(path.join(outside, 'secret.txt'), path.join(root, 'src', 'hard.txt'))
      expect(await run('search_codebase', { query: 'OUTSIDE-SECRET' })).toBe('No matches.')
    }))

  it('skips a search handle that no longer matches the authorized path', () =>
    withWorker(async ({ root, outside, run }) => {
      fs.writeFileSync(path.join(root, 'src', 'authorized.txt'), 'INSIDE-ONLY')
      const secret = path.join(outside, 'secret.txt')
      fs.writeFileSync(secret, 'OUTSIDE-SECRET')
      const outsideHandle = fs.openSync(secret, 'r')
      const authorized = path.join(root, 'README.md')
      const realOpenSync = fs.openSync
      vi.spyOn(fs, 'openSync').mockImplementation((requestedPath, flags, mode) => {
        const requested = path.resolve(String(requestedPath))
        const expected = path.resolve(authorized)
        if (process.platform === 'win32' ? requested.toLowerCase() === expected.toLowerCase() : requested === expected) {
          return outsideHandle
        }
        return realOpenSync(requestedPath, flags, mode)
      })
      try {
        expect(await run('search_codebase', { query: 'OUTSIDE-SECRET' })).toBe('No matches.')
      } finally {
        vi.restoreAllMocks()
      }
    }))
})

describe('chat and planner profiles', () => {
  it('lets chat read, list and search inside its root only', async () => {
    const root = tempDir('forge-chat-')
    const outside = tempDir('forge-chat-out-')
    fs.writeFileSync(path.join(root, 'note.txt'), 'hello needle')
    fs.writeFileSync(path.join(root, '.env'), 'TOKEN=1')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'S')
    const chat = chatExecutor(root)
    expect(await chat.run('chat', 'read_file', { path: 'note.txt' })).toContain('hello needle')
    expect(await chat.run('chat', 'list_directory', {})).toContain('note.txt')
    expect(await chat.run('chat', 'search_codebase', { query: 'needle' })).toContain('note.txt:1')
    expect(await chat.run('chat', 'search_codebase', { query: 'TOKEN' })).toBe('No matches.')
    await expect(chat.run('chat', 'read_file', { path: '.env' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(chat.run('chat', 'read_file', { path: path.join(outside, 'secret.txt') })).rejects.toThrow()
    await expect(chat.run('chat', 'read_file', { path: '../' + path.basename(outside) + '/secret.txt' })).rejects.toThrow()
  })

  it('does not let chat read or search an in-root hard link to outside content', async () => {
    const root = tempDir('forge-chat-hardlink-')
    const outside = tempDir('forge-chat-hardlink-out-')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET')
    fs.linkSync(path.join(outside, 'secret.txt'), path.join(root, 'linked.txt'))
    const chat = chatExecutor(root)
    await expect(chat.run('chat', 'read_file', { path: 'linked.txt' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(await chat.run('chat', 'search_codebase', { query: 'OUTSIDE-SECRET' })).toBe('No matches.')
  })

  it('gives chat no way to create, edit or execute', async () => {
    const root = tempDir('forge-chat-')
    const chat = chatExecutor(root)
    for (const [tool, args] of [
      ['write_file', { path: 'x.txt', content: 'X' }],
      ['edit_file', { path: 'x.txt', oldText: 'a', newText: 'b' }],
      ['run_command', { executable: 'node' }],
    ] as Array<[ForgeToolName, unknown]>) {
      await expect(chat.run('chat', tool, args)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('gives the planner no tool at all', async () => {
    const root = tempDir('forge-plan-')
    fs.writeFileSync(path.join(root, 'note.txt'), 'x')
    const planner = chatExecutor(root)
    for (const tool of ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file', 'run_command'] as ForgeToolName[]) {
      await expect(planner.run('planner', tool, { path: 'note.txt', content: 'Y', query: 'x', executable: 'node' })).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
    }
    expect(fs.readFileSync(path.join(root, 'note.txt'), 'utf8')).toBe('x')
  })
})
