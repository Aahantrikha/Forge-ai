import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { TypedEventBus } from '../../../electron/coordination/event-bus'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import type { Repositories } from '../../../electron/persistence/repositories'
import type { Agent, Approval, StructuredCommand, Workflow } from '../../../src/shared/domain'
import { ForgeErrorImpl, type ForgeErrorCode } from '../../../src/shared/errors'
import { withTempContext } from '../../helpers'

interface Fixture {
  base: string
  root: string
  worktreePath: string
  outsideFile: string
  workflow: Workflow
  agent: Agent
  repositories: Repositories
  events: TypedEventBus
  approvals: ApprovalService
  policy: CommandPolicy
}

function withFixture(fn: (fixture: Fixture) => void): void {
  withTempContext(({ repositories, events }, base) => {
    const root = path.join(base, 'workspace')
    const worktreePath = path.join(root, 'wt')
    const outsideFile = path.join(base, 'outside.txt')
    fs.mkdirSync(worktreePath, { recursive: true })
    fs.writeFileSync(outsideFile, 'secret', 'utf8')
    fs.writeFileSync(path.join(root, 'not-a-dir.txt'), 'file', 'utf8')

    const project = repositories.projects.upsert({ name: 'Demo', path: root })
    const workflow = repositories.workflows.create({ projectId: project.id, objective: 'Policy tests', baseBranch: 'main' })
    const task = repositories.tasks.create({
      workflowId: workflow.id,
      objective: 'Run a command',
      taskType: 'coding',
      acceptanceCriteria: [],
      fileOwnership: ['wt/**'],
    })
    const worktree = repositories.worktrees.create({
      workflowId: workflow.id,
      taskId: task.id,
      sourceRepository: root,
      path: worktreePath,
      branch: 'forge/policy-test',
      baseCommit: 'abc123',
    })
    const agent = repositories.agents.create({
      workflowId: workflow.id,
      role: 'qa',
      systemInstructions: 'Run commands',
      modelConfig: { providerId: 'opencode', modelId: 'test-model' },
      worktreeId: worktree.id,
      assignedTaskId: task.id,
      availableTools: ['read_file', 'execute_command', 'run_tests'],
      filesystemPermissions: { roots: [root], writableOwnership: ['wt/**'] },
      workingDirectory: root,
    })
    const approvals = new ApprovalService(repositories, events)
    const policy = new CommandPolicy(approvals)
    fn({ base, root, worktreePath, outsideFile, workflow, agent, repositories, events, approvals, policy })
  })
}

function command(cwd: string, args: string[] = ['-e', 'process.stdout.write("ok")']): StructuredCommand {
  return { executable: process.execPath, args, cwd }
}

function scopeFor(
  fixture: Fixture,
  tool: 'execute_command' | 'run_tests' = 'execute_command',
  worktreeId: string | null = fixture.agent.worktreeId ?? null
) {
  return {
    workflowId: fixture.workflow.id,
    taskId: fixture.agent.assignedTaskId,
    agentId: fixture.agent.id,
    worktreeId,
    tool,
  }
}

function authorizedCommand(target: StructuredCommand): StructuredCommand {
  return { ...target, cwd: fs.realpathSync.native(target.cwd) }
}

function hashFor(
  fixture: Fixture,
  target: StructuredCommand,
  tool: 'execute_command' | 'run_tests' = 'execute_command',
  worktreeId: string | null = fixture.agent.worktreeId ?? null
): string {
  return fixture.approvals.hashCommand(authorizedCommand(target), scopeFor(fixture, tool, worktreeId))
}

function approve(fixture: Fixture, target: StructuredCommand, tool: 'execute_command' | 'run_tests' = 'execute_command'): Approval {
  const approval = fixture.approvals.requestForCommand({
    workflowId: fixture.workflow.id,
    taskId: fixture.agent.assignedTaskId,
    agentId: fixture.agent.id,
    command: authorizedCommand(target),
    scope: scopeFor(fixture, tool),
    requestedBy: 'user',
  })
  fixture.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)
  return approval
}

function expectError(code: ForgeErrorCode, run: () => unknown): ForgeErrorImpl {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeErrorImpl)
    expect((error as ForgeErrorImpl).code).toBe(code)
    return error as ForgeErrorImpl
  }
  throw new Error(`Expected ${code}`)
}

function withShimmedPath<T>(shimDirectory: string, run: () => T): T {
  const original = process.env.PATH
  process.env.PATH = `${shimDirectory}${path.delimiter}${original ?? ''}`
  try {
    return run()
  } finally {
    if (original === undefined) delete process.env.PATH
    else process.env.PATH = original
  }
}

describe('ApprovalService', () => {
  it('hashes the exact command and binds decisions to that hash', () => {
    withFixture((fixture) => {
      const first = command(fixture.worktreePath)
      const reorder = { ...first, env: { B: '2', A: '1' } }
      const reorderedAgain = { ...first, env: { A: '1', B: '2' } }

      expect(fixture.approvals.hashCommand(reorder)).toBe(fixture.approvals.hashCommand(reorderedAgain))
      expect(hashFor(fixture, first)).not.toBe(hashFor(fixture, { ...first, args: ['--version'] }))
      expect(hashFor(fixture, first)).not.toBe(hashFor(fixture, command(fixture.root)))
      expect(hashFor(fixture, first, 'run_tests')).not.toBe(hashFor(fixture, first, 'execute_command'))
      expect(hashFor(fixture, first, 'execute_command', 'other-worktree')).not.toBe(hashFor(fixture, first))

      const approval = fixture.approvals.requestForCommand({
        workflowId: fixture.workflow.id,
        taskId: fixture.agent.assignedTaskId,
        agentId: fixture.agent.id,
        command: authorizedCommand(first),
        scope: scopeFor(fixture),
        requestedBy: 'user',
      })
      expect(approval).toMatchObject({
        actionType: 'command_execution',
        status: 'pending',
        actionPayloadHash: hashFor(fixture, first),
      })
      expect(approval.proposedCommand).toContain('node.exe')
      expect(fixture.approvals.isApproved(approval.id, hashFor(fixture, first))).toBe(false)
      expect(fixture.repositories.events.listByWorkflow(fixture.workflow.id).map((event) => event.type)).toContain(
        'approval:required'
      )

      fixture.approvals.decide(approval.id, 'approved', 'user', 'Allowed')
      expect(fixture.approvals.isApproved(approval.id, hashFor(fixture, first))).toBe(true)
      expect(fixture.approvals.isApproved(approval.id, hashFor(fixture, { ...first, args: ['--version'] }))).toBe(false)
      expect(fixture.approvals.isApproved(approval.id, hashFor(fixture, first, 'run_tests'))).toBe(false)
      expect(fixture.approvals.isApproved(undefined, hashFor(fixture, first))).toBe(false)

      expect(fixture.approvals.consume(approval.id, hashFor(fixture, first))?.status).toBe('consumed')
      expect(fixture.approvals.isApproved(approval.id, hashFor(fixture, first))).toBe(false)
      expect(fixture.approvals.consume(approval.id, hashFor(fixture, first))).toBeNull()

      const types = fixture.repositories.events.listByWorkflow(fixture.workflow.id).map((event) => event.type)
      expect(types.filter((type) => type === 'approval:completed')).toHaveLength(1)
      fixture.approvals.decide(approval.id, 'rejected', 'user')
      expect(types.filter((type) => type === 'approval:completed')).toHaveLength(1)
    })
  })

  it('refuses to decide an approval that expired while awaiting human review', () => {
    withFixture((fixture) => {
      const approval = fixture.approvals.requestForCommand({
        workflowId: fixture.workflow.id,
        taskId: fixture.agent.assignedTaskId,
        agentId: fixture.agent.id,
        command: authorizedCommand(command(fixture.worktreePath)),
        scope: scopeFor(fixture),
        expiresAt: Date.now() - 1,
      })

      expect(fixture.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)).toBeNull()
      expect(fixture.repositories.approvals.getById(approval.id)?.status).toBe('pending')
    })
  })
})

describe('CommandPolicy', () => {
  it('authorizes an approved command and returns the resolved worktree directory', () => {
    withFixture((fixture) => {
      const target = command(fixture.worktreePath)
      const approval = approve(fixture, target)

      const result = fixture.policy.authorize(fixture.agent, target, {
        tool: 'execute_command',
        approvalId: approval.id,
        worktreeId: fixture.agent.worktreeId!,
      })

      expect(result.cwd).toBe(fs.realpathSync.native(fixture.worktreePath))
      expect(result.approval).toMatchObject({ id: approval.id, status: 'approved' })
    })
  })

  it('creates a pending approval and throws APPROVAL_REQUIRED for sensitive tools', () => {
    withFixture((fixture) => {
      const target = command(fixture.worktreePath)
      const error = expectError('APPROVAL_REQUIRED', () =>
        fixture.policy.authorize(fixture.agent, target, { tool: 'execute_command' })
      )
      const approvalId = error.details?.approvalId as string
      expect(fixture.repositories.approvals.getById(approvalId)).toMatchObject({
        status: 'pending',
        actionPayloadHash: hashFor(fixture, target),
      })
      expect(fixture.repositories.events.listByWorkflow(fixture.workflow.id).map((event) => event.type)).toContain(
        'approval:required'
      )
    })
  })

  it('enforces role permissions through the shared tool registry', () => {
    withFixture((fixture) => {
      const restricted = { ...fixture.agent, availableTools: ['read_file'] }
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(restricted, command(fixture.worktreePath), { tool: 'execute_command' })
      )
      expect(fixture.repositories.approvals.listPending()).toHaveLength(0)
    })
  })

  it('rejects shells, metacharacters and executables outside the allowlist', () => {
    withFixture((fixture) => {
      const target = command(fixture.worktreePath)
      expectError('INVALID_ARGUMENT', () =>
        fixture.policy.authorize(fixture.agent, { ...target, executable: 'node;echo pwned' }, { tool: 'run_tests' })
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, { ...target, executable: 'powershell.exe' }, { tool: 'run_tests' })
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, { ...target, executable: 'format.com' }, { tool: 'run_tests' })
      )
      expectError('INVALID_ARGUMENT', () =>
        fixture.policy.authorize(fixture.agent, { ...target, executable: './node' }, { tool: 'run_tests' })
      )

      const custom = new CommandPolicy(fixture.approvals, undefined, ['git'])
      expectError('PERMISSION_DENIED', () =>
        custom.authorize(fixture.agent, target, { tool: 'run_tests' })
      )
    })
  })

  it('rejects absolute executables from writable roots and untrusted paths', () => {
    withFixture((fixture) => {
      const target = command(fixture.worktreePath)
      const writableExecutable = path.join(fixture.worktreePath, 'node.exe')
      const untrustedExecutable = path.join(fixture.base, 'node.exe')
      fs.writeFileSync(writableExecutable, '', 'utf8')
      fs.writeFileSync(untrustedExecutable, '', 'utf8')

      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, { ...target, executable: writableExecutable }, { tool: 'run_tests' })
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, { ...target, executable: untrustedExecutable }, { tool: 'run_tests' })
      )
    })
  })

  it('rejects bare executable names that resolve inside agent-writable roots', () => {
    withFixture((fixture) => {
      const shimDirectory = path.join(fixture.worktreePath, 'node_modules', '.bin')
      fs.mkdirSync(shimDirectory, { recursive: true })
      fs.writeFileSync(path.join(shimDirectory, process.platform === 'win32' ? 'node.exe' : 'node'), '', 'utf8')
      const target = { ...command(fixture.worktreePath), executable: 'node' }

      withShimmedPath(shimDirectory, () => {
        expectError('PERMISSION_DENIED', () =>
          fixture.policy.authorize(fixture.agent, target, { tool: 'run_tests' })
        )
      })
    })
  })

  it('resolves bare executables before hashing so the approval binds the real binary', () => {
    withFixture((fixture) => {
      const target = { ...command(fixture.worktreePath), executable: 'node' }
      const pendingError = expectError('APPROVAL_REQUIRED', () =>
        fixture.policy.authorize(fixture.agent, target, { tool: 'execute_command' })
      )
      const approval = fixture.repositories.approvals.getById(pendingError.details?.approvalId as string)!
      fixture.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)

      const result = fixture.policy.authorize(fixture.agent, target, {
        tool: 'execute_command',
        approvalId: approval.id,
        worktreeId: fixture.agent.worktreeId!,
      })

      expect(path.isAbsolute(result.command.executable)).toBe(true)
      expect(result.command.cwd).toBe(fs.realpathSync.native(fixture.worktreePath))
      expect(result.hash).toBe(approval.actionPayloadHash)
    })
  })

  it('rejects invalid, escaped and out-of-worktree working directories', () => {
    withFixture((fixture) => {
      const target = command(fixture.worktreePath)
      const options = { tool: 'execute_command' as const }

      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, command(path.join(fixture.root, 'not-a-dir.txt')), options)
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, command(fixture.base), options)
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, command(fixture.root), { ...options, worktreeId: fixture.agent.worktreeId! })
      )
      expectError('NOT_FOUND', () =>
        fixture.policy.authorize(fixture.agent, target, { ...options, worktreeId: 'missing-worktree' })
      )
    })
  })

  it('validates path-like arguments against the working directory', () => {
    withFixture((fixture) => {
      const options = { tool: 'execute_command' as const }
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(
          fixture.agent,
          command(fixture.worktreePath, [path.relative(fixture.worktreePath, fixture.outsideFile)]),
          options
        )
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, command(fixture.worktreePath, [fixture.outsideFile]), options)
      )
      expectError('PERMISSION_DENIED', () =>
        fixture.policy.authorize(fixture.agent, command(fixture.worktreePath, [`--config=${fixture.outsideFile}`]), options)
      )

      const inside = path.join(fixture.worktreePath, 'package.json')
      fs.writeFileSync(inside, '{}', 'utf8')
      // A valid in-directory argument passes path checks and stops at the approval gate.
      expectError('APPROVAL_REQUIRED', () =>
        fixture.policy.authorize(fixture.agent, command(fixture.worktreePath, ['package.json']), options)
      )
    })
  })
})
