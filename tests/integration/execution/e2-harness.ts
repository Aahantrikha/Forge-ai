/**
 * Shared harness for E2 (agent task execution) tests.
 *
 * Real: temp git repository, WorktreeManager (real `git worktree`), SQLite
 * database, AgentProfileService / AssignmentService (immutable snapshots),
 * ModelGateway, AgentFactory, AgentRuntime, CommandPolicy, ApprovalService,
 * LocalExecutionService, PermissionMediator, the loopback ForgeToolServer
 * (called over HTTP with its bearer token, exactly as OpenCode calls it),
 * ForgeToolExecutor with profile narrowing, the AgentTaskExecutor and the E1
 * scheduler.
 *
 * Fake: only the model. A ScriptedProvider plays the model's part: for each
 * prompt it runs a per-task script that requests Forge tool permissions from
 * the mediator, calls the granted tools through the tool server, and then
 * emits the terminal `done` event (or an error). No fabricated success: every
 * file change and commit asserted by the tests is real.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentAuthStatus, AgentCapabilities, AgentModel } from '../../../src/shared/agent'
import type {
  AgentProfile,
  AgentProfileDefinition,
  Task,
  TaskAssignment,
} from '../../../src/shared/domain'
import { AgentFactory } from '../../../electron/agents/agent-factory'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { AgentRuntime } from '../../../electron/agents/agent-runtime'
import { AgentProfileService } from '../../../electron/agents/profiles/agent-profile-service'
import { AssignmentService, createAssignmentLookup } from '../../../electron/agents/profiles/assignment-service'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { ModelGateway } from '../../../electron/models/model-gateway'
import type {
  ProviderAdapter,
  ProviderCreateSessionOptions,
  ProviderEventSink,
  ProviderSession,
  ProviderSubmitPromptOptions,
} from '../../../electron/models/provider-adapter'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import type { ForgeToolName } from '../../../electron/opencode/execution-profiles'
import { ForgeToolExecutor, sharedAgentToolNarrowing, type AgentToolNarrowingRegistry } from '../../../electron/opencode/forge-tools'
import { ForgeToolServer } from '../../../electron/opencode/forge-tool-server'
import type { PermissionReply } from '../../../electron/opencode/opencode-client'
import { PermissionMediator, type MediatorClient, type SecurityRecord } from '../../../electron/opencode/permission-mediator'
import { AgentTaskExecutor, type AgentTaskExecutorOptions } from '../../../electron/orchestration/agent-task-executor'
import { DispatchLedger } from '../../../electron/orchestration/dispatch-ledger'
import { createExecutionServices, type ExecutionServices, type ExecutionWiringDeps } from '../../../electron/orchestration/execution-wiring'
import { WorktreeManagerProvisioner, type TaskExecutionInput } from '../../../electron/orchestration/ports'
import { WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import { createGitFixture, removeDirectoryWithRetry, type GitFixture } from '../git-worktrees/git-fixture'

export const PROVIDER_ID = 'scripted'
export const MODEL_A = 'scripted/model-a'

export interface ToolCallResult {
  granted: boolean
  isError: boolean
  text: string
}

export interface ScriptContext {
  prompt: string
  /** 0 for the first prompt of a session, 1 for the first follow-up, … */
  round: number
  taskId: string
  agentId: string
  sessionId: string
  tool(name: ForgeToolName, args: Record<string, unknown>): Promise<ToolCallResult>
  aborted(): boolean
  /** Resolves when the session is cancelled (reject-then-abort). */
  whenAborted: Promise<void>
}

/** Returns the model's final text; throwing emits a provider error event. */
export type Script = (context: ScriptContext) => Promise<string | void>

class FakeOpencodeClient implements MediatorClient {
  readonly calls: string[] = []

  async replyPermission(id: string, reply: PermissionReply): Promise<number> {
    this.calls.push(`${reply}:${id}:200`)
    return 200
  }

  async listPendingPermissions(): Promise<unknown[]> {
    return []
  }

  async abortSession(sessionId: string): Promise<void> {
    this.calls.push(`abort:${sessionId}`)
  }
}

interface SessionState {
  id: string
  agentId: string | null
  taskId: string | null
  rounds: number
  aborted: boolean
  abort: () => void
  whenAborted: Promise<void>
}

let requestCounter = 0

/** Plays the model. Tool calls take the same mediator -> tool server path as OpenCode's. */
export class ScriptedProvider implements ProviderAdapter {
  readonly id = PROVIDER_ID
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    toolEvents: true,
    cancellation: true,
    fileChanges: true,
    sessionResumption: false,
    modelSelection: true,
  }
  availableModels = [MODEL_A, 'scripted/model-b']
  readonly prompts: Array<{ sessionId: string; taskId: string | null; agentId: string | null; prompt: string; modelId?: string }> = []
  readonly cancelled: string[] = []
  readonly sessions = new Map<string, SessionState>()
  private readonly scripts = new Map<string, Script>()
  private counter = 0
  private onEvent: ProviderEventSink = () => undefined

  constructor(
    private readonly mediator: PermissionMediator,
    private readonly client: FakeOpencodeClient,
    private readonly sessionDirectory: string,
    private readonly toolEndpoint: () => { url: string; token: string }
  ) {}

  bind(sink: ProviderEventSink): void {
    this.onEvent = sink
  }

  script(taskId: string, script: Script): void {
    this.scripts.set(taskId, script)
  }

  async checkAuth(): Promise<AgentAuthStatus> {
    return { agentId: 'opencode', providerId: this.id, state: 'authenticated', connectedProviders: [this.id], loginMethod: 'none' }
  }

  async listModels(): Promise<AgentModel[]> {
    return this.availableModels.map((id) => ({ id, name: id, providerId: this.id, isFree: true, cost: { input: 0, output: 0 } }))
  }

  async createSession(options: ProviderCreateSessionOptions): Promise<ProviderSession> {
    if (options.executionProfile !== 'worker' || !options.agentId) throw new Error('scripted provider only serves worker agents')
    this.counter += 1
    const id = `ses_scripted_${this.counter}_${Date.now()}`
    let abort!: () => void
    const whenAborted = new Promise<void>((resolve) => {
      abort = resolve
    })
    this.sessions.set(id, { id, agentId: options.agentId, taskId: options.taskId ?? null, rounds: 0, aborted: false, abort, whenAborted })
    this.mediator.registerSession({
      providerSessionId: id,
      profile: 'worker',
      directory: this.sessionDirectory,
      toolRoot: null,
      agentId: options.agentId,
      workflowId: options.workflowId ?? null,
      taskId: options.taskId ?? null,
    })
    return {
      id,
      agentId: 'opencode',
      providerId: this.id,
      workspacePath: options.workspacePath,
      modelId: options.modelId ?? MODEL_A,
      createdAt: Date.now(),
    }
  }

  async submitPrompt(options: ProviderSubmitPromptOptions): Promise<void> {
    const session = this.sessions.get(options.sessionId)
    if (!session) throw new Error(`unknown session ${options.sessionId}`)
    if (this.mediator.isPoisoned(session.id)) throw new Error('session poisoned')
    this.prompts.push({ sessionId: session.id, taskId: session.taskId, agentId: session.agentId, prompt: options.prompt, modelId: options.modelId })
    // As OpencodeAdapter.submitPrompt: a new run lifts a previous stop.
    this.mediator.resumeSession(session.id)
    const round = session.rounds
    session.rounds += 1
    const script = (session.taskId ? this.scripts.get(session.taskId) : undefined) ?? (async () => 'nothing to do')
    // promptAsync semantics: accepted now, the run continues in the background.
    void Promise.resolve()
      .then(() =>
        script({
          prompt: options.prompt,
          round,
          taskId: session.taskId ?? '',
          agentId: session.agentId ?? '',
          sessionId: session.id,
          tool: (name, args) => this.callTool(session, name, args),
          aborted: () => session.aborted,
          whenAborted: session.whenAborted,
        })
      )
      .then(
        (text) => {
          if (session.aborted) return
          if (text) this.onEvent({ type: 'text_delta', sessionId: session.id, providerId: this.id, messageId: 'm', delta: text })
          this.onEvent({ type: 'done', sessionId: session.id, providerId: this.id })
        },
        (error: unknown) => {
          if (session.aborted) return
          this.onEvent({ type: 'error', sessionId: session.id, providerId: this.id, error: error instanceof Error ? error.message : String(error) })
        }
      )
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelled.push(sessionId)
    const session = this.sessions.get(sessionId)
    if (session) {
      session.aborted = true
      session.abort()
    }
    // As OpencodeAdapter.cancel: reject pending requests first, then abort.
    await this.mediator.abortSession(sessionId)
    this.onEvent({ type: 'status', sessionId, providerId: this.id, status: 'aborted' })
  }

  async dispose(): Promise<void> {
    return
  }

  /** permission request -> mediator decision -> MCP call over HTTP (exactly OpenCode's order). */
  private async callTool(session: SessionState, name: ForgeToolName, args: Record<string, unknown>): Promise<ToolCallResult> {
    if (session.aborted) return { granted: false, isError: true, text: 'aborted' }
    requestCounter += 1
    const requestId = `per${requestCounter}x${Date.now()}`
    const decided = this.mediator.handleRequest(
      { id: requestId, sessionID: session.id, permission: `forge_${name}`, patterns: ['*'] },
      this.sessionDirectory
    )
    const replied = await waitForValue(() => this.client.calls.find((call) => call.includes(`:${requestId}:`)) ?? null, 30_000)
    if (!replied || !replied.startsWith('once:')) {
      await decided
      return { granted: false, isError: true, text: replied ?? 'no decision' }
    }
    const endpoint = this.toolEndpoint()
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const body = (await response.json()) as { result?: { isError: boolean; content: Array<{ text: string }> } }
    await decided
    return { granted: true, isError: body.result?.isError ?? true, text: body.result?.content[0]?.text ?? '' }
  }
}

async function waitForValue<T>(read: () => T | null, timeoutMs: number): Promise<T | null> {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) return null
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitUntil timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export function definition(overrides: Partial<AgentProfileDefinition> = {}): AgentProfileDefinition {
  return {
    name: 'E2 Coder',
    role: 'backend',
    specialization: 'tests',
    systemInstructions: 'You are a careful engineer.',
    skills: [],
    model: null,
    toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file', 'run_command'],
    filesystem: { writableGlobs: [], readOnly: false },
    budgets: { tokenBudget: 100_000, timeoutMs: 60_000, maxRetries: 0 },
    maxConcurrentInstances: 4,
    ...overrides,
  }
}

export interface E2Harness {
  base: string
  repo: GitFixture
  context: ForgeContext
  profiles: AgentProfileService
  assignments: AssignmentService
  approvals: ApprovalService
  worktreeManager: WorktreeManager
  gateway: ModelGateway
  runtime: AgentRuntime
  provider: ScriptedProvider
  mediator: PermissionMediator
  narrowing: AgentToolNarrowingRegistry
  security: SecurityRecord[]
  executor: AgentTaskExecutor
  workflowId: string
  gate: { approved: boolean; isApproved(workflowId: string): boolean }
  addTask(input: { id: string; objective?: string; fileOwnership: string[]; dependencies?: string[]; maxAttempts?: number }): Task
  createProfile(overrides?: Partial<AgentProfileDefinition>): AgentProfile
  assign(taskId: string, profileId: string, version?: number): TaskAssignment
  startWorkflow(): void
  /** Claims + provisions a real worktree + marks running, exactly as the scheduler does. */
  prepareAttempt(taskId: string): Promise<{ input: TaskExecutionInput; controller: AbortController; worktreePath: string; branch: string }>
  services(overrides?: Partial<ExecutionWiringDeps>): ExecutionServices
  dispose(): Promise<void>
}

export async function createE2Harness(
  options: { executor?: Partial<AgentTaskExecutorOptions>; runtime?: { maxConcurrentPerWorkflow?: number; heartbeatTimeoutMs?: number } } = {}
): Promise<E2Harness> {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2-')))
  const repo = await createGitFixture(path.join(base, 'repo'))
  repo.writeFile('src/app.ts', 'export const app = 1\n')
  repo.writeFile('docs/guide.md', '# guide\n')
  await repo.commit('seed sources')
  const sessionDirectory = path.join(base, 'sessions')
  fs.mkdirSync(sessionDirectory)

  const context = createForgeContext(path.join(base, 'userdata'))
  const repos = context.repositories
  const project = repos.projects.upsert({ name: 'E2', path: repo.root })
  const workflow = repos.workflows.create({ projectId: project.id, objective: 'E2 execution' })
  repos.workflows.transitionStatus(workflow.id, 'planning', 'awaiting_approval')

  const profiles = new AgentProfileService({ database: context.database, repositories: repos })
  const assignments = new AssignmentService({ database: context.database, repositories: repos })
  const approvals = new ApprovalService(repos, context.events)
  const policy = new CommandPolicy(approvals)
  const worktreeManager = new WorktreeManager({
    repositories: repos,
    events: context.events,
    logger: context.logger,
    approvals,
    rootDirectory: path.join(base, 'worktrees'),
  })
  const execution = new LocalExecutionService({
    repositories: repos,
    events: context.events,
    logger: context.logger,
    approvals,
    policy,
    artifactDirectory: path.join(base, 'artifacts'),
    defaultTimeoutMs: 20_000,
  })

  const security: SecurityRecord[] = []
  const client = new FakeOpencodeClient()
  const mediator = new PermissionMediator({
    getClient: () => client,
    record: (record) => security.push(record),
    onViolation: () => undefined,
    ticketArrivalMs: 5_000,
    ticketMaxHoldMs: 60_000,
  })
  // As in production: ONE process-wide registry, read by the tool executor and
  // written by the task executor (a test may still inject a mismatching one).
  const narrowing = sharedAgentToolNarrowing
  let runtimeRef: AgentRuntime | null = null
  const toolExecutor = new ForgeToolExecutor({
    repositories: repos,
    recordToolAudit: (record) => context.events.emit({
      type: 'agent:tool_audit', workflowId: record.workflowId, taskId: record.taskId,
      agentId: record.agentId, correlationId: record.attemptId,
      payload: {
        callId: record.callId, tool: record.tool, status: record.status, path: record.path,
        commandLabel: record.commandLabel,
        approvalId: record.approvalId, failureCode: record.failureCode,
      },
    }),
    getCommandRunner: () => (runtimeRef ? (agentId, command, opts) => runtimeRef!.runCommand(agentId, command, opts) : null),
  })
  const toolServer = new ForgeToolServer({
    claimTicket: (tool) => mediator.claimTicket(tool),
    execute: (tool, args, ticket) => toolExecutor.execute(tool, args, ticket.binding),
  })
  const endpoint = await toolServer.start()

  const providers = new ProviderRegistry()
  const gateway = new ModelGateway(providers, repos.modelSessions, context.events, context.logger, { maxAttempts: 1 })
  const provider = new ScriptedProvider(mediator, client, sessionDirectory, () => endpoint)
  provider.bind((event) => gateway.ingestProviderEvent(event))
  providers.register(provider)

  const registry = new AgentRegistry()
  const factory = new AgentFactory(repos, gateway, context.events, context.logger)
  const runtime = new AgentRuntime(repos, registry, factory, gateway, context.events, context.logger, {
    worktreeManager,
    executionService: execution,
    commandPolicy: policy,
    runWatchdogMs: 50,
    maxConcurrentPerWorkflow: options.runtime?.maxConcurrentPerWorkflow ?? 4,
    ...(options.runtime?.heartbeatTimeoutMs ? { heartbeatTimeoutMs: options.runtime.heartbeatTimeoutMs } : {}),
  })
  runtimeRef = runtime

  const executor = new AgentTaskExecutor({
    database: context.database,
    repositories: repos,
    runtime,
    models: gateway,
    sessions: gateway,
    securityMonitor: mediator,
    approvals,
    defaultModel: { providerId: PROVIDER_ID, modelId: MODEL_A },
    events: context.events,
    logger: context.logger,
    approvalPollMs: 20,
    ...options.executor,
  })

  const gate = {
    approved: true,
    isApproved: () => gate.approved,
  }
  const created: ExecutionServices[] = []
  const controllers: Array<{ controller: AbortController; attemptId: string }> = []
  let disposed = false

  const harness: E2Harness = {
    base,
    repo,
    context,
    profiles,
    assignments,
    approvals,
    worktreeManager,
    gateway,
    runtime,
    provider,
    mediator,
    narrowing,
    security,
    executor,
    workflowId: workflow.id,
    gate,
    addTask(input) {
      return repos.tasks.create({
        id: input.id,
        workflowId: workflow.id,
        objective: input.objective ?? `Implement ${input.id}`,
        description: `Task ${input.id} for the E2 harness.`,
        taskType: 'coding',
        fileOwnership: input.fileOwnership,
        dependencies: input.dependencies ?? [],
        acceptanceCriteria: [`${input.id} is done`],
        expectedOutput: `${input.id} output`,
        maxAttempts: input.maxAttempts ?? 1,
      })
    },
    createProfile(overrides = {}) {
      return profiles.create(definition(overrides))
    },
    assign(taskId, profileId, version) {
      return assignments.assignManual(taskId, profileId, 'user', version ? { version } : {})
    },
    startWorkflow() {
      new WorkflowStateMachine({ database: context.database, repositories: repos, approvalGate: gate }).startExecution(workflow.id)
    },
    async prepareAttempt(taskId) {
      const task = repos.tasks.getById(taskId)!
      if (task.status === 'pending') repos.tasks.transitionStatus(taskId, 'pending', 'ready')
      if (repos.workflows.getById(workflow.id)!.status === 'awaiting_approval') harness.startWorkflow()
      const assignment = createAssignmentLookup(repos.taskAssignments).getActiveAssignment(taskId)
      if (!assignment) throw new Error(`task ${taskId} has no assignment`)
      const ledger = new DispatchLedger({ database: context.database, repositories: repos })
      const claim = ledger.claim({ taskId, attempt: task.attemptCount + 1, assignment, leaseOwner: 'e2-test' })
      if (!claim.attempt) throw new Error(`claim rejected: ${claim.rejection?.message}`)
      ledger.markProvisioning(claim.attempt.id)
      const provisioner = WorktreeManagerProvisioner.fromRepositories(worktreeManager, repos)
      const worktree = await provisioner.provision(workflow.id, taskId, 'coding')
      ledger.recordWorktree(claim.attempt.id, worktree.worktreeId, worktree.path)
      ledger.markRunning(claim.attempt.id, 'provisioning')
      const controller = new AbortController()
      controllers.push({ controller, attemptId: claim.attempt.id })
      const record = repos.worktrees.getById(worktree.worktreeId)!
      return {
        input: { taskId, attemptId: claim.attempt.id, assignment, worktreePath: worktree.path, signal: controller.signal },
        controller,
        worktreePath: worktree.path,
        branch: record.branch,
      }
    },
    services(overrides = {}) {
      const services = createExecutionServices(context, {
        runtime,
        models: gateway,
        worktreeManager,
        planApprovalGate: gate,
        securityMonitor: mediator,
        approvals,
        defaultModel: { providerId: PROVIDER_ID, modelId: MODEL_A },
        executor: { approvalPollMs: 20 },
        scheduler: { autoTick: true, abortGraceMs: 200, shutdownTimeoutMs: 5_000, backoff: { baseMs: 0, maxMs: 0, factor: 2 } },
        ...overrides,
      })
      created.push(services)
      return services
    },
    async dispose() {
      if (disposed) return
      disposed = true
      for (const services of created) await services.dispose()
      // A failed test may leave a direct executor run in flight: stop it first.
      const inFlight = controllers.filter(({ controller, attemptId }) => {
        if (controller.signal.aborted) return false
        const agentId = repos.dispatch.getAttemptResult(attemptId)?.agentId
        const status = agentId ? repos.agents.getById(agentId)?.status : null
        return status !== null && status !== undefined && !['completed', 'failed', 'terminated'].includes(status)
      })
      for (const { controller } of inFlight) controller.abort(new Error('harness disposed'))
      if (inFlight.length > 0) await new Promise((resolve) => setTimeout(resolve, 500))
      await execution.dispose()
      executor.dispose()
      await toolServer.stop()
      await gateway.dispose()
      disposeForgeContext(context)
      await removeDirectoryWithRetry(base)
    },
  }
  return harness
}
