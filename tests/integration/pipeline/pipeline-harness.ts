/**
 * Task W end-to-end harness: the PRODUCTION composition (createPipelineServices
 * + registerWorkflowIpc + registerPipelineIpc + registerApprovalPrompts +
 * AgentActivityRouter + DefaultModelSettings) over:
 *
 *  Real: temp git repository, temp SQLite DB in a FORGE_USER_DATA_DIR-style
 *  directory (resolved by the same resolveUserDataOverride main.ts uses),
 *  WorktreeManager (real `git worktree`), AgentRuntime, CommandPolicy,
 *  ApprovalService, LocalExecutionService (real verification commands),
 *  PermissionMediator + loopback ForgeToolServer (called over HTTP with its
 *  bearer token), ForgeToolExecutor, AgentTaskExecutor, E1 scheduler, F
 *  verification / integration / merge, the IPC handlers + error codec.
 *
 *  Fake: the planner's OpenCode HTTP server (FakeOpencodeServer behind the
 *  real OpencodeAdapter), the worker model (E2's ScriptedProvider: it plays
 *  the model by requesting Forge tool permissions from the mediator and
 *  calling the tool server), the independent reviewer (FakeReviewer), and the
 *  human (native confirmations / approval prompts answered by the test).
 *
 * `restart()` disposes the whole "process" and builds a new one on the SAME
 * database, repository and worktree directory.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentEvent } from '../../../src/shared/agent'
import type { Approval, ForgeEvent } from '../../../src/shared/domain'
import { decodeIpcError } from '../../../src/shared/ipc-errors'
import { AgentFactory } from '../../../electron/agents/agent-factory'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { AgentRuntime } from '../../../electron/agents/agent-runtime'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { AgentActivityRouter } from '../../../electron/ipc/agent-activity'
import { registerApprovalPrompts, type PromptDecision } from '../../../electron/ipc/approval-routing'
import { DefaultModelSettings } from '../../../electron/ipc/default-model-settings'
import { registerPipelineIpc } from '../../../electron/ipc/pipeline-ipc'
import { resolveUserDataOverride } from '../../../electron/ipc/user-data'
import { registerWorkflowIpc } from '../../../electron/ipc/workflow-ipc'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { ForgeToolExecutor } from '../../../electron/opencode/forge-tools'
import { ForgeToolServer } from '../../../electron/opencode/forge-tool-server'
import type { PermissionReply } from '../../../electron/opencode/opencode-client'
import { PermissionMediator, type SecurityRecord } from '../../../electron/opencode/permission-mediator'
import { isPlannerProviderEvent } from '../../../electron/orchestration/create-plan-command'
import type { HumanConfirmationRequest } from '../../../electron/orchestration/human-confirmation'
import { createPipelineServices, type PipelineServices } from '../../../electron/orchestration/workflow-services'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import type { ReviewerPort } from '../../../electron/verification/ports'
import { FakeRuntime } from '../../unit/opencode/fake-opencode'
import { ScriptedProvider, type Script } from '../execution/e2-harness'
import { removeDirectoryWithRetry } from '../git-worktrees/git-fixture'
import { FakeReviewer } from '../verification/fixture'

export const WORKER_MODEL = { providerId: 'scripted', modelId: 'scripted/model-a' } as const

/** Verification command script committed in the temp repository (exit 1 when FAIL_TESTS exists). */
export const CHECK_SCRIPT = [
  "const fs = require('fs')",
  "if (fs.existsSync('FAIL_TESTS')) { console.error('tests failed: FAIL_TESTS present'); process.exit(1) }",
  "console.log('all checks passed')",
].join('\n')

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=forge@test.invalid', '-c', 'user.name=Forge Test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export interface PlannerTask {
  id: string
  title: string
  fileOwnership: string[]
  dependencies?: string[]
  suggestedRole?: string
}

export function plannerOutput(goal: string, tasks: PlannerTask[]): string {
  return JSON.stringify({
    goal,
    tasks: tasks.map((task, index) => ({
      id: task.id,
      title: task.title,
      objective: `Complete ${task.title}`,
      description: `Details for ${task.title}`,
      taskType: 'coding',
      dependencies: task.dependencies ?? [],
      priority: tasks.length - index,
      suggestedRole: task.suggestedRole ?? 'backend',
      fileOwnership: task.fileOwnership,
      expectedOutput: `Output of ${task.title}`,
      acceptanceCriteria: [`${task.title} is implemented`],
    })),
  })
}

class FakeMediatorClient {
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

export interface IpcInvokeError extends Error {
  code: string
  details?: Record<string, unknown>
}

export interface PipelineStack {
  context: ForgeContext
  gateway: ModelGateway
  planner: FakeRuntime
  provider: ScriptedProvider
  services: PipelineServices
  approvals: ApprovalService
  settings: DefaultModelSettings
  security: SecurityRecord[]
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>
  dispose(): Promise<void>
}

export interface HarnessOptions {
  reviewer?: ReviewerPort
  /** Extra files committed in the initial repository commit. */
  files?: Record<string, string>
}

export class PipelineHarness {
  readonly base: string
  readonly repo: string
  readonly userData: string
  readonly baseCommit: string
  readonly reviewer: ReviewerPort
  /** Every native confirmation main showed, in order (all stacks). */
  readonly confirmations: HumanConfirmationRequest[] = []
  confirmAnswer: boolean | ((request: HumanConfirmationRequest) => boolean) = true
  /** Every native approval prompt main showed (approval:required), in order. */
  readonly prompts: Approval[] = []
  promptAnswer: PromptDecision | ((approval: Approval) => PromptDecision) = 'approved'
  /** Every forge:event observed (persisted bus events + ephemeral agent:activity), all stacks. */
  readonly events: ForgeEvent[] = []
  /** Ephemeral agent:activity events sent to the "renderer". */
  readonly activity: ForgeEvent[] = []
  /** Provider events routed to the chat broadcaster. */
  readonly chat: AgentEvent[] = []
  readonly scripts = new Map<string, Script>()
  /** Main-side IPC diagnostics (internal errors are logged here, never sent to the renderer). */
  readonly ipcLog: Array<Record<string, unknown>> = []
  plannerText: string | null = null
  stack!: PipelineStack
  private stacks = 0

  private constructor(options: HarnessOptions) {
    this.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-w-')))
    this.repo = path.join(this.base, 'repo')
    // Same resolution main.ts applies to FORGE_USER_DATA_DIR (absolute, created).
    this.userData = resolveUserDataOverride({ FORGE_USER_DATA_DIR: path.join(this.base, 'userdata') })!
    fs.mkdirSync(this.repo, { recursive: true })
    git(this.repo, 'init', '-q')
    git(this.repo, 'checkout', '-q', '-b', 'main')
    git(this.repo, 'config', 'core.autocrlf', 'false')
    fs.writeFileSync(path.join(this.repo, 'README.md'), '# Demo project\n')
    // The fixture is an independent project. When OS temp is redirected into
    // this repository (e.g. sandboxed Windows runs), don't inherit the app's
    // package.json module type from an ancestor directory.
    fs.writeFileSync(path.join(this.repo, 'package.json'), JSON.stringify({ private: true, type: 'commonjs' }, null, 2) + '\n')
    fs.writeFileSync(path.join(this.repo, 'check.js'), `${CHECK_SCRIPT}\n`)
    for (const [file, content] of Object.entries(options.files ?? {})) {
      fs.mkdirSync(path.dirname(path.join(this.repo, file)), { recursive: true })
      fs.writeFileSync(path.join(this.repo, file), content)
    }
    git(this.repo, 'add', '-A')
    git(this.repo, 'commit', '-q', '-m', 'init')
    this.baseCommit = git(this.repo, 'rev-parse', 'HEAD')
    this.reviewer = options.reviewer ?? new FakeReviewer()
  }

  static async create(options: HarnessOptions = {}): Promise<PipelineHarness> {
    const harness = new PipelineHarness(options)
    harness.stack = await harness.buildStack()
    await harness.stack.services.start()
    return harness
  }

  /** Disposes the running "process" and starts a new one on the same DB / repo / worktrees. */
  async restart(): Promise<void> {
    await this.stack.dispose()
    this.stack = await this.buildStack()
    await this.stack.services.start()
  }

  script(taskId: string, script: Script): void {
    this.scripts.set(taskId, script)
    this.stack.provider.script(taskId, script)
  }

  get repos() {
    return this.stack.context.repositories
  }

  private async buildStack(): Promise<PipelineStack> {
    this.stacks += 1
    const processStartedAt = Date.now()
    const context = createForgeContext(this.userData)
    const repos = context.repositories
    const approvals = new ApprovalService(repos, context.events)
    const policy = new CommandPolicy(approvals)
    const worktreeManager = new WorktreeManager({
      repositories: repos,
      events: context.events,
      logger: context.logger,
      approvals,
      rootDirectory: path.join(this.userData, 'artifacts', 'worktrees'),
    })
    const execution = new LocalExecutionService({
      repositories: repos,
      events: context.events,
      logger: context.logger,
      approvals,
      policy,
      artifactDirectory: path.join(this.userData, 'artifacts'),
      defaultTimeoutMs: 30_000,
    })

    // Planner: real OpencodeAdapter over the FakeOpencodeServer (real mediator inside FakeRuntime).
    const planner = new FakeRuntime(path.join(this.userData, 'opencode', `p${this.stacks}`))
    const gateway = new ModelGateway(new ProviderRegistry(), repos.modelSessions, context.events, context.logger, { maxAttempts: 1, timeoutMs: 10_000 })
    const adapter = new OpencodeAdapter((event) => gateway.ingestProviderEvent(event), planner.asRuntime(), { streamReadyTimeoutMs: 150, streamRetryMs: 20 })
    gateway.getRegistry().register(adapter)
    planner.server.onPrompt = (sessionId, directory) => {
      queueMicrotask(() => {
        const body = this.plannerText
        if (body === null) return
        planner.server.emit(directory, {
          type: 'message.part.updated',
          properties: { sessionID: sessionId, part: { id: 'prt_text_1', type: 'text', sessionID: sessionId } },
        })
        planner.server.emit(directory, {
          type: 'message.part.delta',
          properties: { sessionID: sessionId, messageID: 'msg_1', partID: 'prt_text_1', field: 'text', delta: body },
        })
        planner.server.emit(directory, { type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } })
      })
    }

    // Workers: scripted model over the REAL mediator + loopback tool server.
    const security: SecurityRecord[] = []
    const client = new FakeMediatorClient()
    const mediator = new PermissionMediator({
      getClient: () => client,
      record: (record) => security.push(record),
      onViolation: () => undefined,
      ticketArrivalMs: 5_000,
      ticketMaxHoldMs: 60_000,
    })
    const runtimeRef: { current: AgentRuntime | null } = { current: null }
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
      getCommandRunner: () => (runtimeRef.current ? (agentId, command, opts) => runtimeRef.current!.runCommand(agentId, command, opts) : null),
    })
    const toolServer = new ForgeToolServer({
      claimTicket: (tool) => mediator.claimTicket(tool),
      execute: (tool, args, ticket) => toolExecutor.execute(tool, args, ticket.binding),
    })
    const endpoint = await toolServer.start()
    const sessionDirectory = path.join(this.userData, 'opencode', `w${this.stacks}`)
    fs.mkdirSync(sessionDirectory, { recursive: true })
    const provider = new ScriptedProvider(mediator, client as never, sessionDirectory, () => endpoint)
    provider.bind((event) => gateway.ingestProviderEvent(event))
    gateway.getRegistry().register(provider)
    for (const [taskId, script] of this.scripts) provider.script(taskId, script)

    const runtime = new AgentRuntime(repos, new AgentRegistry(), new AgentFactory(repos, gateway, context.events, context.logger), gateway, context.events, context.logger, {
      worktreeManager,
      executionService: execution,
      commandPolicy: policy,
      runWatchdogMs: 50,
      maxConcurrentPerWorkflow: 4,
    })
    runtimeRef.current = runtime

    const settings = new DefaultModelSettings(this.userData, gateway)
    const confirmation = {
      confirm: async (request: HumanConfirmationRequest) => {
        this.confirmations.push(request)
        return typeof this.confirmAnswer === 'function' ? this.confirmAnswer(request) : this.confirmAnswer
      },
    }
    const services = createPipelineServices({
      context,
      gateway,
      confirmation,
      runtime,
      models: gateway,
      worktreeManager,
      execution,
      commandPolicy: policy,
      approvals,
      reviewer: this.reviewer,
      defaultModel: settings.liveRef(),
      securityMonitor: mediator,
      artifactDirectory: path.join(this.userData, 'artifacts', 'verification'),
      planningTimeoutMs: 20_000,
      processStartedAt,
      monitorIntervalMs: 200,
      executor: { approvalPollMs: 20 },
      scheduler: { autoTick: true, abortGraceMs: 200, shutdownTimeoutMs: 5_000, backoff: { baseMs: 0, maxMs: 0, factor: 2 } },
    })

    // Event fan-out exactly as main.ts: forge:event to the "renderer", provider events via the router.
    const offEvents = context.events.on('*', (event) => this.events.push(event))
    const router = new AgentActivityRouter({
      sendActivity: (event) => {
        this.activity.push(event)
        this.events.push(event)
      },
      sendChat: (event) => this.chat.push(event),
    })
    gateway.setEventSink((event) => {
      if (isPlannerProviderEvent(event)) return
      router.route(event)
    })
    const offPrompts = registerApprovalPrompts({
      events: context.events,
      approvals: repos.approvals,
      prompt: async (approval) => {
        this.prompts.push(approval)
        return typeof this.promptAnswer === 'function' ? this.promptAnswer(approval) : this.promptAnswer
      },
      decide: (approval, decision) => {
        approvals.decide(approval.id, decision, 'user', null, approval.actionPayloadHash)
      },
    })

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    const ipc = { handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void handlers.set(channel, listener) }
    const log = (event: string, fields: Record<string, unknown>) => this.ipcLog.push({ event, ...fields })
    registerWorkflowIpc(ipc, { services, repositories: repos, pickProjectDirectory: async () => this.repo, log })
    registerPipelineIpc(ipc, { services, repositories: repos, confirmation, settings, events: context.events, log })

    let disposed = false
    return {
      context,
      gateway,
      planner,
      provider,
      services,
      approvals,
      settings,
      security,
      handlers,
      dispose: async () => {
        if (disposed) return
        disposed = true
        offPrompts()
        router.dispose()
        await services.dispose()
        offEvents()
        execution.dispose()
        await toolServer.stop()
        await gateway.dispose()
        await planner.dispose()
        disposeForgeContext(context)
      },
    }
  }

  /** Invokes a channel exactly like the renderer would; rejects with the decoded ForgeError. */
  async invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
    const handler = this.stack.handlers.get(channel)
    if (!handler) throw new Error(`no handler for ${channel}`)
    try {
      return (await handler({}, ...args)) as T
    } catch (error) {
      const decoded = decodeIpcError(error)
      if (!decoded) throw error
      const diagnostics = decoded.code === 'INTERNAL' ? ` [${JSON.stringify(this.ipcLog.at(-1) ?? {})}]` : ''
      throw Object.assign(new Error(`${decoded.message}${diagnostics}`), { code: decoded.code, details: decoded.details }) as IpcInvokeError
    }
  }

  async expectIpcError(promise: Promise<unknown>, code: string): Promise<IpcInvokeError> {
    try {
      await promise
    } catch (error) {
      if ((error as IpcInvokeError).code !== code) throw new Error(`expected ${code}, got ${(error as IpcInvokeError).code}: ${(error as Error).message}`)
      return error as IpcInvokeError
    }
    throw new Error(`expected ${code}`)
  }

  workflowStatus(workflowId: string): string | undefined {
    return this.repos.workflows.getById(workflowId)?.status
  }

  async dispose(): Promise<void> {
    await this.stack.dispose()
    await removeDirectoryWithRetry(this.base)
  }
}

export async function waitFor(check: () => boolean, timeoutMs = 30_000, label = 'condition'): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
