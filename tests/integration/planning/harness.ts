/**
 * Test harness for the M5.2-H create-plan / plan-review surface.
 *
 * Real: ForgeContext (temp DB + temp artifact dir), git repository (temp),
 * ProjectRegistry, CreatePlanCommand, PlanningEngine, ProjectContextBuilder,
 * PlanMaterializationService, PlanReviewService, WorkflowControlService (E1
 * scheduler), AgentProfileService, AssignmentService, ModelGateway,
 * OpencodeAdapter, PermissionMediator and the IPC handlers + error codec.
 *
 * Scripted: only the OpenCode HTTP server (FakeOpencodeServer). A responder
 * decides what the "model" streams back for each planner prompt.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentEvent } from '../../../src/shared/agent'
import { decodeIpcError } from '../../../src/shared/ipc-errors'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { registerWorkflowIpc } from '../../../electron/ipc/workflow-ipc'
import { ModelGateway } from '../../../electron/models/model-gateway'
import type { ProviderCreateSessionOptions, ProviderSubmitPromptOptions } from '../../../electron/models/provider-adapter'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { createWorkflowServices, type WorkflowServices } from '../../../electron/orchestration/workflow-services'
import type { HumanConfirmationRequest } from '../../../electron/orchestration/human-confirmation'
import { ApprovalService } from '../../../electron/security/approval-service'
import { FakeRuntime } from '../../unit/opencode/fake-opencode'

export interface PlannerTaskSpec {
  id: string
  title?: string
  taskType?: string
  dependencies?: string[]
  suggestedRole?: string
  fileOwnership?: string[]
  priority?: number
}

export const DEFAULT_TASKS: PlannerTaskSpec[] = [
  { id: 'api', title: 'Build the API', taskType: 'coding', suggestedRole: 'backend', fileOwnership: ['electron/api/**'], priority: 2 },
  { id: 'ui', title: 'Build the UI', taskType: 'coding', suggestedRole: 'frontend', fileOwnership: ['src/views/**'], priority: 1 },
  {
    id: 'tests',
    title: 'Test everything',
    taskType: 'testing',
    dependencies: ['api', 'ui'],
    suggestedRole: 'qa',
    fileOwnership: ['tests/**'],
    priority: 0,
  },
]

export function plannerOutput(goal: string, tasks: PlannerTaskSpec[] = DEFAULT_TASKS): string {
  return JSON.stringify({
    goal,
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title ?? `Task ${task.id}`,
      objective: `Complete ${task.id}`,
      description: `Details for ${task.id}`,
      taskType: task.taskType ?? 'coding',
      dependencies: task.dependencies ?? [],
      priority: task.priority ?? 0,
      suggestedRole: task.suggestedRole ?? 'backend',
      fileOwnership: task.fileOwnership ?? [`${task.id}/**`],
      expectedOutput: `Output of ${task.id}`,
      acceptanceCriteria: [`${task.id} works`],
    })),
  })
}

export function git(cwd: string, ...args: string[]): string {
  const config = ['-c', 'user.email=forge@test.invalid', '-c', 'user.name=Forge Test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false']
  return execFileSync('git', [...config, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim()
}

export function initRepository(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'checkout', '-q', '-b', 'main')
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo project\n\nA small demo.\n')
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const answer = 42\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  return git(dir, 'rev-parse', 'HEAD')
}

/** What the scripted model does when a planner prompt arrives. */
export type Responder = (prompt: { sessionId: string; directory: string; text: string }) => void

export interface IpcInvokeError extends Error {
  code: string
  details?: Record<string, unknown>
}

export class Harness {
  readonly base: string
  readonly repo: string
  readonly headCommit: string
  readonly context: ForgeContext
  readonly runtime: FakeRuntime
  readonly adapter: OpencodeAdapter
  readonly gateway: ModelGateway
  /** For tests that forge approval rows directly (not used by the services). */
  readonly approvals: ApprovalService
  /** Every native confirmation main would have shown, in order. */
  readonly confirmations: HumanConfirmationRequest[] = []
  /** Answer of the fake human for the next confirmations (default: confirm). */
  confirmAnswer: boolean | ((request: HumanConfirmationRequest) => boolean | Promise<boolean>) = true
  readonly services: WorkflowServices
  readonly agentEvents: AgentEvent[] = []
  readonly createdProfiles: Array<ProviderCreateSessionOptions['executionProfile']> = []
  readonly promptedProfiles: Array<ProviderSubmitPromptOptions['executionProfile']> = []
  readonly handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  responder: Responder | null = null
  pickedDirectory: string | null = null

  constructor(options: { approvalTtlMs?: number; planningTimeoutMs?: number; plannerModelId?: () => string } = {}) {
    this.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bc-')))
    this.repo = path.join(this.base, 'repo')
    this.headCommit = initRepository(this.repo)
    this.context = createForgeContext(path.join(this.base, 'userdata'))
    this.runtime = new FakeRuntime(path.join(this.base, 'opencode'))
    this.gateway = new ModelGateway(new ProviderRegistry(), this.context.repositories.modelSessions, this.context.events, this.context.logger, {
      maxAttempts: 1,
      timeoutMs: 5_000,
    })
    this.adapter = new OpencodeAdapter(
      (event) => {
        this.agentEvents.push(event)
        this.gateway.ingestProviderEvent(event)
      },
      this.runtime.asRuntime(),
      { streamReadyTimeoutMs: 150, streamRetryMs: 20 }
    )
    const createSession = this.adapter.createSession.bind(this.adapter)
    this.adapter.createSession = (options) => {
      this.createdProfiles.push(options.executionProfile)
      return createSession(options)
    }
    const submitPrompt = this.adapter.submitPrompt.bind(this.adapter)
    this.adapter.submitPrompt = (options) => {
      this.promptedProfiles.push(options.executionProfile)
      return submitPrompt(options)
    }
    this.gateway.getRegistry().register(this.adapter)
    this.runtime.server.onPrompt = (sessionId, directory) => {
      const text = this.runtime.server.prompts.at(-1)?.text ?? ''
      queueMicrotask(() => this.responder?.({ sessionId, directory, text }))
    }
    this.approvals = new ApprovalService(this.context.repositories, this.context.events)
    this.services = createWorkflowServices({
      context: this.context,
      gateway: this.gateway,
      plannerModelId: options.plannerModelId,
      confirmation: {
        confirm: async (request) => {
          this.confirmations.push(request)
          return typeof this.confirmAnswer === 'function' ? this.confirmAnswer(request) : this.confirmAnswer
        },
      },
      ...(options.approvalTtlMs !== undefined ? { approvalTtlMs: options.approvalTtlMs } : {}),
      planningTimeoutMs: options.planningTimeoutMs ?? 20_000,
    })
    registerWorkflowIpc(
      { handle: (channel, listener) => void this.handlers.set(channel, listener) },
      {
        services: this.services,
        repositories: this.context.repositories,
        pickProjectDirectory: async () => this.pickedDirectory,
      }
    )
  }

  /** The scripted model streams `text` and then goes idle. */
  respondWith(text: string | ((goal: string) => string), goal?: string): void {
    this.responder = ({ sessionId, directory }) => {
      const body = typeof text === 'function' ? text(goal ?? '') : text
      // Planner answer text is only taken from parts announced as 	ext.
      this.runtime.server.emit(directory, {
        type: 'message.part.updated',
        properties: { sessionID: sessionId, part: { id: 'prt_text_1', type: 'text', sessionID: sessionId } },
      })
      this.runtime.server.emit(directory, {
        type: 'message.part.delta',
        properties: { sessionID: sessionId, messageID: 'msg_1', partID: 'prt_text_1', field: 'text', delta: body },
      })
      this.runtime.server.emit(directory, { type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } })
    }
  }

  /** The scripted model attempts a (native) tool. */
  respondWithToolAttempt(tool = 'read'): void {
    this.responder = ({ sessionId, directory }) => {
      this.runtime.server.emit(directory, {
        type: 'message.part.updated',
        properties: { sessionID: sessionId, part: { type: 'tool', tool, callID: 'call_1', sessionID: sessionId, state: { status: 'pending', input: {} } } },
      })
    }
  }

  /** Invokes a channel exactly like the renderer would; rejects with the decoded ForgeError. */
  async invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
    const handler = this.handlers.get(channel)
    if (!handler) throw new Error(`no handler for ${channel}`)
    try {
      return (await handler({}, ...args)) as T
    } catch (error) {
      const decoded = decodeIpcError(error)
      if (!decoded) throw error
      throw Object.assign(new Error(decoded.message), { code: decoded.code, details: decoded.details }) as IpcInvokeError
    }
  }

  async registerProject(): Promise<string> {
    const project = await this.services.projects.registerPath(this.repo)
    return project.id
  }

  counts() {
    const db = this.context.database.db
    const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    return {
      workflows: count('workflows'),
      tasks: count('tasks'),
      assignments: count('task_assignments'),
      dispatch: count('dispatch_attempts'),
      agents: count('agents'),
      worktrees: count('worktrees'),
      executions: count('execution_records'),
    }
  }

  async dispose(): Promise<void> {
    await this.services.dispose()
    await this.adapter.dispose()
    disposeForgeContext(this.context)
    fs.rmSync(this.base, { recursive: true, force: true })
  }
}

export async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
