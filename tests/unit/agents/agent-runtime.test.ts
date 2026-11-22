import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  Approval,
  ExecutionJobView,
  ForgeEvent,
  SpawnAgentRequest,
  StartExecutionRequest,
  StructuredCommand,
  Worktree,
  WorktreeInspection,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { AgentFactory } from '../../../electron/agents/agent-factory'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { resolveRoleProfile } from '../../../electron/agents/agent-prompts/roles'
import { AgentRuntime, type AgentRuntimeConfig } from '../../../electron/agents/agent-runtime'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import type { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import type { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import type { CommandPolicy } from '../../../electron/security/command-policy'
import { FakeProviderAdapter, type FakeProviderBehavior } from '../models/fake-provider'

interface Harness {
  context: ForgeContext
  dir: string
  gateway: ModelGateway
  fake: FakeProviderAdapter
  agentRegistry: AgentRegistry
  runtime: AgentRuntime
  events: ForgeEvent[]
  request(overrides?: Partial<SpawnAgentRequest>): SpawnAgentRequest
}

const harnesses: Harness[] = []

function createHarness(config: AgentRuntimeConfig = {}, behavior: FakeProviderBehavior = {}): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-m3-'))
  const context = createForgeContext(dir)
  context.repositories.projects.upsert({ id: 'project-1', name: 'Test', path: dir })
  context.repositories.workflows.create({ id: 'wf-1', projectId: 'project-1', objective: 'Test workflow' })

  const events: ForgeEvent[] = []
  context.events.on('*', (event) => events.push(event))

  const providers = new ProviderRegistry()
  const gateway = new ModelGateway(
    providers,
    context.repositories.modelSessions,
    context.events,
    context.logger,
    { maxAttempts: 1 }
  )
  const fake = new FakeProviderAdapter('fake', (event) => gateway.ingestProviderEvent(event), behavior)
  providers.register(fake)

  const agentRegistry = new AgentRegistry()
  const factory = new AgentFactory(context.repositories, gateway, context.events, context.logger)
  const runtime = new AgentRuntime(
    context.repositories,
    agentRegistry,
    factory,
    gateway,
    context.events,
    context.logger,
    config
  )

  const harness: Harness = {
    context,
    dir,
    gateway,
    fake,
    agentRegistry,
    runtime,
    events,
    request(overrides = {}) {
      return {
        workflowId: 'wf-1',
        role: 'research',
        objective: 'Inspect the repository',
        workingDirectory: dir,
        modelConfig: { providerId: 'fake', modelId: 'fake/free-model' },
        ...overrides,
      }
    },
  }
  harnesses.push(harness)
  return harness
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!
    await harness.gateway.dispose()
    disposeForgeContext(harness.context)
    fs.rmSync(harness.dir, { recursive: true, force: true })
  }
})

function dynamicProfile(overrides: Record<string, unknown> = {}) {
  const profile = resolveRoleProfile('research')
  const { role: _role, ...rest } = profile
  void _role
  return { ...rest, ...overrides }
}

function testCommand(cwd: string): StructuredCommand {
  return { executable: 'node', args: ['--version'], cwd }
}

function completedJob(id = 'exec-1'): ExecutionJobView {
  return {
    id,
    status: 'completed',
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    startedAt: Date.now(),
    finishedAt: Date.now(),
    worktreeId: null,
  }
}

function worktreeFake(getRoot: () => string, inspectWorktreeId = 'wt-1') {
  const inspected: string[] = []
  const manager = {
    getManagedRoot(): string {
      return fs.realpathSync.native(getRoot())
    },
    async inspect(worktreeId: string): Promise<WorktreeInspection> {
      inspected.push(worktreeId)
      if (worktreeId !== inspectWorktreeId) throw new ForgeErrorImpl('NOT_FOUND', 'Unknown worktree.')
      return {
        worktreeId,
        branch: 'forge/test',
        head: 'a'.repeat(40),
        gitState: 'clean',
        modified: [],
        untracked: [],
        conflicted: [],
        hasChanges: false,
      }
    },
    async create() {
      throw new Error('not used')
    },
    async list() {
      return []
    },
    async getStatus() {
      throw new Error('not used')
    },
    async getDiff() {
      throw new Error('not used')
    },
    async requestCleanup() {
      throw new Error('not used')
    },
  }
  return { manager: manager as unknown as WorktreeManager, inspected }
}

function executionFake(options: { executeError?: ForgeErrorImpl; job?: ExecutionJobView } = {}) {
  const calls: StartExecutionRequest[] = []
  const cancelled: string[] = []
  const service = {
    async execute(request: StartExecutionRequest): Promise<ExecutionJobView> {
      calls.push(request)
      if (options.executeError) throw options.executeError
      return options.job ?? completedJob()
    },
    get(): ExecutionJobView | null {
      return options.job ?? null
    },
    list(): ExecutionJobView[] {
      return []
    },
    cancel(id: string): void {
      cancelled.push(id)
    },
    terminate(): void {},
    dispose(): void {},
  }
  return { service: service as unknown as LocalExecutionService, calls, cancelled }
}

function policyFake(options: { authorizeError?: ForgeErrorImpl; approval?: Approval } = {}) {
  const calls: Array<{ agentId: string; command: StructuredCommand; tool: string; approvalId?: string; worktreeId?: string }> = []
  const policy = {
    authorize(
      agent: { id: string },
      command: StructuredCommand,
      authorizeOptions: { tool: string; approvalId?: string; worktreeId?: string }
    ) {
      calls.push({
        agentId: agent.id,
        command,
        tool: authorizeOptions.tool,
        ...(authorizeOptions.approvalId ? { approvalId: authorizeOptions.approvalId } : {}),
        ...(authorizeOptions.worktreeId ? { worktreeId: authorizeOptions.worktreeId } : {}),
      })
      if (options.authorizeError) throw options.authorizeError
      return {
        cwd: command.cwd,
        command,
        hash: 'test-approval-hash',
        ...(options.approval ? { approval: options.approval } : {}),
      }
    },
  }
  return { policy: policy as unknown as CommandPolicy, calls }
}

function registerWorktree(context: ForgeContext, dir: string, id = 'wt-1'): Worktree {
  const worktreePath = path.join(dir, id)
  fs.mkdirSync(worktreePath, { recursive: true })
  return context.repositories.worktrees.create({
    id,
    workflowId: 'wf-1',
    agentId: null,
    taskId: null,
    sourceRepository: dir,
    path: worktreePath,
    branch: 'forge/test',
    baseCommit: 'a'.repeat(40),
  })
}

describe('AgentRuntime', () => {
  it('spawns an agent with an independent persisted model session', async () => {
    const { runtime, gateway, context, events, request } = createHarness()

    const agent = await runtime.spawn(request({ role: 'frontend' }))

    expect(agent.status).toBe('running')
    expect(agent.modelSessionId).toBeTruthy()
    const session = gateway.getSession(agent.modelSessionId!)
    expect(session?.agentId).toBe(agent.id)
    expect(session?.workflowId).toBe('wf-1')
    expect(context.repositories.agents.getById(agent.id)?.modelSessionId).toBe(agent.modelSessionId)

    const types = events.map((event) => event.type)
    expect(types).toContain('model:session-created')
    expect(types).toContain('agent:created')
    expect(types).toContain('agent:started')
  })

  it('enforces global concurrency limits', async () => {
    const { runtime, request } = createHarness({ maxConcurrentAgents: 1 })

    await runtime.spawn(request())
    await expect(runtime.spawn(request())).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('enforces recursion limits before creating any session', async () => {
    const { runtime, request, gateway } = createHarness()

    await expect(
      runtime.spawn(
        request({
          parentAgentId: 'missing-parent',
          dynamicProfile: dynamicProfile({
            executionLimits: { timeoutMs: 1000, tokenBudget: 100, maxRetries: 1, maxRecursionDepth: 1 },
          }),
        })
      )
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(gateway.listSessions()).toHaveLength(0)
  })

  it('records real provider usage and completes execution', async () => {
    const { runtime, fake, context, request } = createHarness({}, {
      onPrompt: (options, provider) => {
        provider.emitUsage(options.sessionId, {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        })
      },
    })

    const agent = await runtime.spawn(request())
    const completed = await runtime.execute(agent.id, 'Do the task')

    expect(completed.status).toBe('completed')
    expect(completed.tokensUsed).toBe(15)
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('completed')
    expect(fake.submitCalls).toHaveLength(1)
    expect(fake.submitCalls[0]).toMatchObject({ agentId: agent.id, prompt: 'Do the task' })
  })

  it('fails an agent that exceeds its token budget', async () => {
    const { runtime, context, request } = createHarness({}, {
      onPrompt: (options, provider) => {
        provider.emitUsage(options.sessionId, {
          inputTokens: 50,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        })
      },
    })

    const agent = await runtime.spawn(
      request({
        dynamicProfile: dynamicProfile({
          executionLimits: { timeoutMs: 1000, tokenBudget: 10, maxRetries: 1, maxRecursionDepth: 1 },
        }),
      })
    )

    await expect(runtime.execute(agent.id, 'Exceed budget')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('failed')
    expect(context.repositories.agents.getById(agent.id)?.failureReason).toContain('Token budget exceeded')
  })

  it('detects stale running agents during sweeps', async () => {
    const { runtime, agentRegistry, request } = createHarness({ heartbeatTimeoutMs: 1000 })

    const agent = await runtime.spawn(request())
    const current = agentRegistry.require(agent.id)
    agentRegistry.register({ ...current, heartbeatAt: 0 })

    const stale = runtime.sweepStale()

    expect(stale.map((item) => item.id)).toContain(agent.id)
    expect(agentRegistry.require(agent.id).status).toBe('failed')
  })
})

describe('AgentRuntime worktree and command execution', () => {
  it('assigns an inspected worktree and scopes the agent to it', async () => {
    let managedRoot = ''
    const worktrees = worktreeFake(() => managedRoot)
    const { runtime, context, agentRegistry, events, request, dir } = createHarness({
      worktreeManager: worktrees.manager,
    })
    managedRoot = dir
    const agent = await runtime.spawn(request())
    const record = registerWorktree(context, dir)

    const updated = await runtime.assignWorktree(agent.id, record.id)
    const canonical = fs.realpathSync.native(record.path)

    expect(worktrees.inspected).toEqual([record.id])
    expect(updated.worktreeId).toBe(record.id)
    expect(updated.workingDirectory).toBe(canonical)
    expect(updated.filesystemPermissions.roots).toEqual([canonical])
    expect(context.repositories.agents.getById(agent.id)).toMatchObject({
      worktreeId: record.id,
      workingDirectory: canonical,
    })
    expect(agentRegistry.require(agent.id).worktreeId).toBe(record.id)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'agent:updated',
        agentId: agent.id,
        payload: expect.objectContaining({ worktreeId: record.id, workingDirectory: canonical }),
      })
    )
  })

  it('rejects an unverified or unusable worktree', async () => {
    let managedRoot = ''
    const worktrees = worktreeFake(() => managedRoot)
    const { runtime, context, request, dir } = createHarness({ worktreeManager: worktrees.manager })
    const otherRoot = path.join(dir, 'other-root')
    fs.mkdirSync(otherRoot, { recursive: true })
    managedRoot = otherRoot
    const agent = await runtime.spawn(request())
    const record = registerWorktree(context, dir)

    await expect(runtime.assignWorktree(agent.id, record.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(context.repositories.agents.getById(agent.id)?.worktreeId).toBeNull()
  })

  it('runs an authorized command with workflow, task, agent and worktree context', async () => {
    let managedRoot = ''
    const worktrees = worktreeFake(() => managedRoot)
    const approval = { id: 'appr-1' } as Approval
    const executions = executionFake()
    const policy = policyFake({ approval })
    const { runtime, context, request, dir } = createHarness({
      worktreeManager: worktrees.manager,
      executionService: executions.service,
      commandPolicy: policy.policy,
    })
    managedRoot = dir
    const agent = await runtime.spawn(request())
    const record = registerWorktree(context, dir)
    await runtime.assignWorktree(agent.id, record.id)
    const heartbeat = vi.spyOn(runtime, 'heartbeat')

    const job = await runtime.runCommand(agent.id, testCommand(dir), {
      tool: 'run_tests',
      timeoutMs: 1_234,
      approvalId: approval.id,
    })

    expect(job.id).toBe('exec-1')
    expect(policy.calls).toEqual([
      { agentId: agent.id, command: testCommand(dir), tool: 'run_tests', approvalId: approval.id, worktreeId: record.id },
    ])
    expect(executions.calls).toHaveLength(1)
    expect(executions.calls[0]).toMatchObject({
      workflowId: 'wf-1',
      taskId: null,
      agentId: agent.id,
      worktreeId: record.id,
      kind: 'test',
      tool: 'run_tests',
      timeoutMs: 1_234,
      approvalId: approval.id,
    })
    expect(heartbeat).toHaveBeenCalledWith(agent.id)
  })

  it('keeps the agent heartbeat alive while a long command is in flight', async () => {
    let resolveJob!: (job: ExecutionJobView) => void
    const pendingJob = new Promise<ExecutionJobView>((resolve) => {
      resolveJob = resolve
    })
    const executions = {
      async execute(): Promise<ExecutionJobView> {
        return pendingJob
      },
      get: () => null,
      list: () => [],
      cancel: () => {},
      terminate: () => {},
      dispose: () => {},
    } as unknown as LocalExecutionService
    const { runtime, dir, request } = createHarness({
      heartbeatTimeoutMs: 4_000,
      executionService: executions,
      commandPolicy: policyFake().policy,
    })
    const agent = await runtime.spawn(request())
    const heartbeat = vi.spyOn(runtime, 'heartbeat')

    vi.useFakeTimers()
    try {
      const running = runtime.runCommand(agent.id, testCommand(dir))
      expect(heartbeat).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(2_000)
      expect(heartbeat).toHaveBeenCalledTimes(2)

      resolveJob(completedJob())
      await expect(running).resolves.toMatchObject({ id: 'exec-1', status: 'completed' })
      expect(heartbeat).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('propagates APPROVAL_REQUIRED without starting an execution and fails the agent', async () => {
    const approvalError = new ForgeErrorImpl('APPROVAL_REQUIRED', 'Command requires approval.', {
      approvalId: 'appr-2',
    })
    const executions = executionFake()
    const policy = policyFake({ authorizeError: approvalError })
    const { runtime, context, request, dir } = createHarness({
      executionService: executions.service,
      commandPolicy: policy.policy,
    })
    const agent = await runtime.spawn(request())

    await expect(runtime.runCommand(agent.id, testCommand(dir))).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { approvalId: 'appr-2' },
    })

    expect(executions.calls).toHaveLength(0)
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('failed')
    expect(context.repositories.agents.getById(agent.id)?.failureReason).toContain('approval')
  })

  it('fails the agent when execution rejects', async () => {
    const executions = executionFake({ executeError: new ForgeErrorImpl('INTERNAL', 'Command exited 1.') })
    const { runtime, context, request, dir } = createHarness({
      executionService: executions.service,
      commandPolicy: policyFake().policy,
    })
    const agent = await runtime.spawn(request())

    await expect(runtime.runCommand(agent.id, testCommand(dir))).rejects.toMatchObject({ code: 'INTERNAL' })
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('failed')
  })

  it('delegates cancellation to the execution service', () => {
    const executions = executionFake()
    const { runtime } = createHarness({
      executionService: executions.service,
      commandPolicy: policyFake().policy,
    })

    runtime.cancelExecution('exec-9')

    expect(executions.cancelled).toEqual(['exec-9'])
  })

  it('reports NOT_FOUND for new methods when optional services are absent', async () => {
    const { runtime, request, dir } = createHarness()
    const agent = await runtime.spawn(request())

    await expect(runtime.assignWorktree(agent.id, 'wt-1')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(runtime.runCommand(agent.id, testCommand(dir))).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(() => runtime.cancelExecution('exec-1')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
  })
})
