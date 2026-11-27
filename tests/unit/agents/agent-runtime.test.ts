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
import { ApprovalService } from '../../../electron/security/approval-service'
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

  // E2 / finding 12: execute() used to complete the agent as soon as the
  // prompt was ACCEPTED, so every later Forge tool call was refused. A run now
  // completes only on the provider's terminal event, so these tests emit it.
  it('records real provider usage and completes execution on the terminal event', async () => {
    const { runtime, fake, context, request } = createHarness({}, {
      onPrompt: (options, provider) => {
        provider.emitUsage(options.sessionId, {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        })
        provider.emitDone(options.sessionId)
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

  it('keeps the agent running after the prompt is accepted, until the terminal event (finding 12)', async () => {
    let sessionId = ''
    const { runtime, fake, context, request } = createHarness({}, {
      onPrompt: (options) => {
        sessionId = options.sessionId
      },
    })
    const agent = await runtime.spawn(request())

    const execution = runtime.execute(agent.id, 'Do the task')
    await vi.waitFor(() => expect(fake.submitCalls).toHaveLength(1))
    // The prompt was accepted; the agent is still running and may still use tools.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('running')

    fake.emitText(sessionId, 'all done')
    fake.emitDone(sessionId)
    await expect(execution).resolves.toMatchObject({ status: 'completed' })

    const ran = await runtime.spawn(request())
    const run = runtime.run(ran.id, 'Second agent')
    await vi.waitFor(() => expect(fake.submitCalls).toHaveLength(2))
    fake.emitText(sessionId, 'partial ')
    fake.emitText(sessionId, 'text')
    fake.emitDone(sessionId)
    await expect(run).resolves.toMatchObject({ text: 'partial text', truncated: false })
    // run() never completes the agent by itself; the caller decides.
    expect(context.repositories.agents.getById(ran.id)?.status).toBe('running')
  })

  it('fails the agent on a provider error event and on the run timeout (cancelling through the provider)', async () => {
    const { runtime, fake, context, request } = createHarness({}, {
      onPrompt: (options, provider) => {
        if (options.prompt === 'error') provider.emitError(options.sessionId, 'model refused')
      },
    })
    const errored = await runtime.spawn(request())
    await expect(runtime.run(errored.id, 'error')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(context.repositories.agents.getById(errored.id)?.status).toBe('failed')

    const slow = await runtime.spawn(request())
    await expect(runtime.run(slow.id, 'never ends', { timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(context.repositories.agents.getById(slow.id)?.status).toBe('failed')
    expect(fake.cancelCalls.length).toBeGreaterThanOrEqual(1)
  })

  it('aborting a run cancels it through the provider and leaves the teardown to the caller', async () => {
    const { runtime, fake, context, request } = createHarness()
    const agent = await runtime.spawn(request())
    const controller = new AbortController()
    const run = runtime.run(agent.id, 'long task', { signal: controller.signal })
    await vi.waitFor(() => expect(fake.submitCalls).toHaveLength(1))
    controller.abort(new Error('cancelled by test'))
    await expect(run).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(fake.cancelCalls).toHaveLength(1)
    // Not failed: the aborting caller (AgentTaskExecutor) terminates it.
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('running')
  })

  it('stops an in-flight run whose live usage exceeds the token budget', async () => {
    const { runtime, fake, context, request } = createHarness({ runWatchdogMs: 20 }, {
      onPrompt: (options, provider) => {
        provider.emitUsage(options.sessionId, { inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
      },
    })
    const agent = await runtime.spawn(
      request({
        dynamicProfile: dynamicProfile({
          executionLimits: { timeoutMs: 60_000, tokenBudget: 10, maxRetries: 1, maxRecursionDepth: 1 },
        }),
      })
    )
    await expect(runtime.run(agent.id, 'burn tokens')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      details: expect.objectContaining({ budget: 10 }),
    })
    expect(fake.cancelCalls).toHaveLength(1)
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('failed')
    expect(context.repositories.agents.getById(agent.id)?.failureReason).toContain('Token budget exceeded')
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
        provider.emitDone(options.sessionId)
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

  // Review m-3: an agent left `waiting` by the legacy execute() IPC path (or a
  // crashed executor) must not stay waiting forever.
  it('sweeps waiting agents nobody drives: no pending approval, or idle past the approval TTL', async () => {
    const { runtime, agentRegistry, context, request } = createHarness({ heartbeatTimeoutMs: 1_000, approvalWaitTtlMs: 60_000, maxConcurrentPerWorkflow: 10 })
    const approvals = new ApprovalService(context.repositories, context.events)
    const park = async (heartbeatAgoMs: number, withApproval: boolean) => {
      const agent = await runtime.spawn(request())
      runtime.wait(agent.id)
      if (withApproval) {
        approvals.requestForCommand({ workflowId: 'wf-1', agentId: agent.id, command: testCommand(context.repositories.projects.getById('project-1')!.path) })
      }
      agentRegistry.register({ ...agentRegistry.require(agent.id), heartbeatAt: Date.now() - heartbeatAgoMs })
      return agent.id
    }
    const noApproval = await park(5_000, false)
    const pendingRecent = await park(5_000, true)
    const pendingPastTtl = await park(120_000, true)
    const fresh = await park(10, false)

    const swept = runtime.sweepStale().map((agent) => agent.id)

    expect(swept.sort()).toEqual([noApproval, pendingPastTtl].sort())
    expect(context.repositories.agents.getById(noApproval)?.failureReason).toContain('no pending approval')
    expect(context.repositories.agents.getById(pendingPastTtl)?.failureReason).toContain('approval TTL')
    expect(context.repositories.agents.getById(pendingRecent)?.status).toBe('waiting')
    expect(context.repositories.agents.getById(fresh)?.status).toBe('waiting')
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

  // E2 / finding 12 (updated expectation, justified): APPROVAL_REQUIRED used
  // to FAIL the agent, so an approved command could never be run by it. It
  // now moves the agent to `waiting` and notifies listeners (the task
  // executor moves the task to awaiting_approval). What is unchanged and still
  // asserted: the error still propagates (the tool call gets the structured
  // approval-pending result), nothing is executed, and CommandPolicy decides.
  it('propagates APPROVAL_REQUIRED without starting an execution and parks the agent in waiting', async () => {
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
    const notices: unknown[] = []
    const failures: unknown[] = []
    runtime.onApprovalRequired((notice) => notices.push(notice))
    runtime.onCommandFailed((notice) => failures.push(notice))

    await expect(runtime.runCommand(agent.id, testCommand(dir))).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { approvalId: 'appr-2' },
    })

    expect(executions.calls).toHaveLength(0)
    expect(policy.calls).toHaveLength(1)
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('waiting')
    expect(context.repositories.agents.getById(agent.id)?.failureReason).toBeNull()
    expect(notices).toEqual([{ agentId: agent.id, workflowId: 'wf-1', taskId: null, approvalId: 'appr-2' }])
    expect(failures).toEqual([])
  })

  it('still fails the agent on an APPROVAL_REQUIRED error that carries no valid approval id', async () => {
    const executions = executionFake()
    const policy = policyFake({ authorizeError: new ForgeErrorImpl('APPROVAL_REQUIRED', 'Command requires approval.') })
    const { runtime, context, request, dir } = createHarness({
      executionService: executions.service,
      commandPolicy: policy.policy,
    })
    const agent = await runtime.spawn(request())
    await expect(runtime.runCommand(agent.id, testCommand(dir))).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('failed')
  })

  it('an approved re-issue from a waiting agent runs the command with the approval id', async () => {
    let calls = 0
    const executions = executionFake()
    const policy = {
      authorize(_agent: unknown, command: StructuredCommand, options: { approvalId?: string }) {
        calls += 1
        if (!options.approvalId) {
          throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'needs approval', { approvalId: 'appr-9' })
        }
        return { cwd: command.cwd, command, hash: 'h', approval: { id: options.approvalId } as Approval }
      },
    } as unknown as CommandPolicy
    const { runtime, context, request, dir } = createHarness({ executionService: executions.service, commandPolicy: policy })
    const agent = await runtime.spawn(request())

    await expect(runtime.runCommand(agent.id, testCommand(dir))).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
    expect(context.repositories.agents.getById(agent.id)?.status).toBe('waiting')
    await expect(runtime.runCommand(agent.id, testCommand(dir), { approvalId: 'appr-9' })).resolves.toMatchObject({
      status: 'completed',
    })
    expect(calls).toBe(2)
    expect(executions.calls).toHaveLength(1)
    expect(executions.calls[0]).toMatchObject({ approvalId: 'appr-9' })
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
