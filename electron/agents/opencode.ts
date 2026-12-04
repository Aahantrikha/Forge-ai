import path from 'node:path'
import type {
  AgentAuthStatus,
  AgentCapabilities,
  AgentEvent,
  AgentModel,
  AgentToolActivity,
  ToolType,
} from '../../src/shared/agent'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type {
  ProviderAdapter,
  ProviderCreateSessionOptions,
  ProviderSession,
  ProviderSubmitPromptOptions,
} from '../models/provider-adapter'
import {
  FORGE_PERMISSION_PREFIX,
  isExecutionProfileName,
  type ExecutionProfileName,
} from '../opencode/execution-profiles'
import type { OpencodeModelRef } from '../opencode/opencode-client'
import type { OpencodeRuntime } from '../opencode/opencode-runtime'
import type { SessionBinding } from '../opencode/permission-mediator'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

type OpenCodeEvent = DistributiveOmit<AgentEvent, 'providerId'>

const DEFAULT_MODEL_ID = 'opencode/big-pickle'
const STREAM_RETRY_MS = 1_000
const STREAM_READY_TIMEOUT_MS = 10_000
/** Bound on buffered planner deltas whose part type is not yet announced. */
const MAX_PLANNER_PENDING_BYTES = 1024 * 1024

interface EventStream {
  controller: AbortController
  connected: boolean
  waiters: Array<() => void>
}

export interface OpencodeAdapterOptions {
  /** How long a prompt waits for its event stream before failing closed. */
  streamReadyTimeoutMs?: number
  streamRetryMs?: number
}

function parseModel(modelId: string | undefined): OpencodeModelRef {
  const value = modelId && modelId.includes('/') ? modelId : DEFAULT_MODEL_ID
  const [providerID, ...rest] = value.split('/')
  return { providerID, modelID: rest.join('/') }
}

/**
 * OpenCode provider adapter (hardened in M5.2-G).
 *
 * - Talks only to the Forge-owned, authenticated server managed by
 *   `OpencodeRuntime`; it never probes for or reuses another server.
 * - Every session must name a main-process execution profile. A session
 *   without one is refused rather than given a default.
 * - Sessions run in empty Forge-owned directories. The user's workspace is
 *   reachable only through Forge-owned tools executed in the main process.
 * - Permission requests are forwarded to the mediator, which rejects every
 *   native OpenCode tool before it executes.
 * - Never fabricates agent activity (Forge AI Spec §5).
 */
export class OpencodeAdapter implements ProviderAdapter {
  readonly id = 'opencode' as const

  readonly capabilities: AgentCapabilities = {
    streaming: true,
    toolEvents: true,
    cancellation: true,
    fileChanges: true,
    sessionResumption: true,
    modelSelection: true,
  }

  private readonly eventStreams = new Map<string, EventStream>()
  /** Sessions with a run in flight, keyed by provider session ID, valued by directory. */
  private readonly busy = new Map<string, string>()
  /** Tool calls already inspected per session, so each is judged once. */
  private readonly seenToolCalls = new Map<string, Set<string>>()
  /**
   * Planner answer-text filter (M5.2-H). A planner's answer must be exactly
   * its 	ext parts (strict JSON); reasoning and every other part type are
   * not answer text. Per provider session: the announced type of each part,
   * and deltas of parts whose type is not yet known (bounded), released only
   * if the part is later announced as 	ext. Order-independent.
   */
  private readonly plannerPartTypes = new Map<string, Map<string, 'text' | 'other'>>()
  private readonly plannerPendingDeltas = new Map<string, { bytes: number; byPart: Map<string, OpenCodeEvent[]> }>()
  private readonly unsubscribe: Array<() => void> = []
  private readonly streamReadyTimeoutMs: number
  private readonly streamRetryMs: number
  private disposed = false

  constructor(
    private readonly onEventCallback: (event: AgentEvent) => void,
    private readonly runtime: OpencodeRuntime,
    options: OpencodeAdapterOptions = {}
  ) {
    this.streamReadyTimeoutMs = options.streamReadyTimeoutMs ?? STREAM_READY_TIMEOUT_MS
    this.streamRetryMs = options.streamRetryMs ?? STREAM_RETRY_MS
    this.unsubscribe.push(
      runtime.onViolation((binding) => {
        this.busy.delete(binding.providerSessionId)
        this.emit({
          type: 'error',
          sessionId: binding.providerSessionId,
          error: 'Security policy: a tool invocation was rejected and this run was stopped.',
        })
      }),
      runtime.onServerExit((bindings) => {
        for (const stream of this.eventStreams.values()) stream.controller.abort()
        this.eventStreams.clear()
        this.busy.clear()
        this.seenToolCalls.clear()
        this.plannerPartTypes.clear()
        this.plannerPendingDeltas.clear()
        for (const binding of bindings) {
          this.emit({
            type: 'error',
            sessionId: binding.providerSessionId,
            error: 'The OpenCode engine stopped. No further actions will run in this session.',
          })
        }
      })
    )
  }

  private emit(event: OpenCodeEvent): void {
    this.onEventCallback({ ...event, providerId: 'opencode' })
  }

  /** Keeps one event stream per (server generation, directory) alive until the server or adapter goes away. */
  private ensureEventStream(directory: string): EventStream {
    const generation = this.runtime.getGeneration()
    const key = `${generation}:${directory.toLowerCase()}`
    const existing = this.eventStreams.get(key)
    if (existing) return existing
    const stream: EventStream = { controller: new AbortController(), connected: false, waiters: [] }
    const { controller } = stream
    this.eventStreams.set(key, stream)

    void (async () => {
      while (!controller.signal.aborted && !this.disposed && this.runtime.getGeneration() === generation) {
        const client = this.runtime.currentClient()
        if (!client) break
        try {
          await client.streamEvents(
            directory,
            (raw) => this.handleRawEvent(raw, directory),
            controller.signal,
            () => {
              stream.connected = true
              for (const resolve of stream.waiters.splice(0)) resolve()
            }
          )
        } catch {
          // Stream dropped or could not be opened; handled below.
        }
        const wasConnected = stream.connected
        stream.connected = false
        if (controller.signal.aborted) break
        // Events of a run in flight may have been lost. Fail those runs closed
        // instead of letting them "complete" with missing output; pending
        // permission requests are rejected before the abort.
        if (wasConnected) this.failBusySessions(directory, 'The OpenCode event stream was interrupted; this run was stopped.')
        await new Promise((resolve) => setTimeout(resolve, this.streamRetryMs))
      }
      stream.connected = false
      if (this.eventStreams.get(key) === stream) this.eventStreams.delete(key)
    })()
    return stream
  }

  /** Resolves once the directory's event stream is live, or fails closed. */
  private waitForStream(stream: EventStream): Promise<void> {
    if (stream.connected) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = stream.waiters.indexOf(done)
        if (index >= 0) stream.waiters.splice(index, 1)
        reject(new ForgeErrorImpl('PROVIDER_ERROR', 'The OpenCode event stream is not available; the prompt was not sent.'))
      }, this.streamReadyTimeoutMs)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      stream.waiters.push(done)
    })
  }

  private failBusySessions(directory: string, reason: string): void {
    for (const [sessionId, sessionDirectory] of [...this.busy.entries()]) {
      if (sessionDirectory.toLowerCase() !== directory.toLowerCase()) continue
      this.busy.delete(sessionId)
      this.seenToolCalls.delete(sessionId)
      this.clearPlannerText(sessionId)
      this.emit({ type: 'error', sessionId, error: reason })
      void this.runtime.mediator.abortSession(sessionId)
    }
  }

  /**
   * Judges each tool invocation once. In a deny-all (planner) session any
   * invocation at all fails the run, including ones the server refused by
   * rule without raising a permission request. In other sessions a native
   * tool attempt is recorded; it never executes either way.
   */
  private inspectToolCall(sessionId: string, callId: string, toolName: string): void {
    const binding = this.runtime.mediator.getBinding(sessionId)
    if (!binding) return
    let seen = this.seenToolCalls.get(sessionId)
    if (!seen) {
      seen = new Set()
      this.seenToolCalls.set(sessionId, seen)
    }
    if (seen.has(callId)) return
    seen.add(callId)
    if (binding.profile === 'planner') {
      void this.runtime.mediator.flagViolation(sessionId, 'A tool invocation was attempted in a deny-all session.')
      return
    }
    if (!toolName.startsWith(FORGE_PERMISSION_PREFIX)) {
      this.runtime.record({
        kind: 'native_tool_rejected',
        permission: toolName,
        providerSessionId: sessionId,
        binding,
        detail: 'Native tool invocation observed; native tools never execute in Forge sessions.',
      })
    }
  }

  private settle(sessionId: string): void {
    this.busy.delete(sessionId)
    this.seenToolCalls.delete(sessionId)
    this.clearPlannerText(sessionId)
  }

  private clearPlannerText(sessionId: string): void {
    this.plannerPartTypes.delete(sessionId)
    this.plannerPendingDeltas.delete(sessionId)
  }

  private isPlannerSession(sessionId: string): boolean {
    return this.runtime.mediator.getBinding(sessionId)?.profile === 'planner'
  }

  /** Records a planner part's announced type; releases buffered deltas only for a 	ext part. */
  private trackPlannerPart(sessionId: string, part: Record<string, unknown>): void {
    if (typeof part.id !== 'string' || !this.isPlannerSession(sessionId)) return
    const kind = part.type === 'text' ? 'text' : 'other'
    let types = this.plannerPartTypes.get(sessionId)
    if (!types) {
      types = new Map()
      this.plannerPartTypes.set(sessionId, types)
    }
    if (types.has(part.id)) return
    types.set(part.id, kind)
    const pending = this.plannerPendingDeltas.get(sessionId)
    const buffered = pending?.byPart.get(part.id)
    if (!pending || !buffered) return
    pending.byPart.delete(part.id)
    for (const event of buffered) {
      pending.bytes -= event.type === 'text_delta' ? Buffer.byteLength(event.delta, 'utf8') : 0
      if (kind === 'text') this.emit(event)
    }
  }

  /**
   * Planner sessions: emits a delta only for a part announced as 	ext, drops
   * other parts, buffers unannounced parts (bounded; overflow is dropped, which
   * fails the strict parse closed). Returns true when the delta was handled.
   */
  private filterPlannerDelta(sessionId: string, partId: string, event: OpenCodeEvent): boolean {
    if (!this.isPlannerSession(sessionId)) return false
    const kind = this.plannerPartTypes.get(sessionId)?.get(partId)
    if (kind === 'text') return false
    if (kind === 'other') return true
    let pending = this.plannerPendingDeltas.get(sessionId)
    if (!pending) {
      pending = { bytes: 0, byPart: new Map() }
      this.plannerPendingDeltas.set(sessionId, pending)
    }
    const size = event.type === 'text_delta' ? Buffer.byteLength(event.delta, 'utf8') : 0
    if (pending.bytes + size > MAX_PLANNER_PENDING_BYTES) return true
    pending.bytes += size
    const list = pending.byPart.get(partId) ?? []
    list.push(event)
    pending.byPart.set(partId, list)
    return true
  }

  private handleRawEvent(raw: unknown, directory: string): void {
    if (!raw || typeof raw !== 'object') return
    const rawObj = raw as Record<string, unknown>
    const type = typeof rawObj.type === 'string' ? rawObj.type : ''
    const props = (rawObj.properties && typeof rawObj.properties === 'object'
      ? rawObj.properties
      : {}) as Record<string, unknown>

    switch (type) {
      case 'permission.asked': {
        void this.runtime.mediator.handleRequest(props, directory)
        break
      }

      case 'message.updated': {
        const info = props.info as Record<string, unknown> | undefined
        if (info && info.role === 'assistant') {
          const tokens = info.tokens as Record<string, unknown> | undefined
          const cache = tokens?.cache as Record<string, unknown> | undefined
          const sessionId = String(info.sessionID || props.sessionID || '')
          if (sessionId) {
            this.emit({
              type: 'usage',
              sessionId,
              usage: {
                inputTokens: Number(tokens?.input ?? 0),
                outputTokens: Number(tokens?.output ?? 0),
                cacheReadTokens: Number(cache?.read ?? 0),
                cacheWriteTokens: Number(cache?.write ?? 0),
                costEstimate: Number(info.cost ?? 0),
              },
            })
          }
        }
        break
      }

      case 'message.part.delta': {
        if (props.sessionID && props.delta) {
          const event: OpenCodeEvent = {
            type: 'text_delta',
            sessionId: String(props.sessionID),
            messageId: String(props.messageID || ''),
            delta: String(props.delta),
          }
          if (this.filterPlannerDelta(String(props.sessionID), String(props.partID ?? ''), event)) break
          this.emit(event)
        }
        break
      }

      case 'message.part.updated': {
        const part = props.part as Record<string, unknown> | undefined
        if (part) this.trackPlannerPart(String(props.sessionID || part.sessionID || ''), part)
        if (part && part.type === 'tool') {
          const toolName = String(part.tool || 'generic')
          const toolSessionId = String(props.sessionID || part.sessionID || '')
          if (toolSessionId) this.inspectToolCall(toolSessionId, String(part.callID || part.id || toolName), toolName)
          const toolType = this.classifyToolType(toolName)
          const state = part.state as Record<string, unknown> | undefined
          // Only a tool OpenCode reports as completed is shown as completed. A call
          // that is still pending (for example awaiting a permission decision that
          // will be a rejection) must never be presented as having run.
          const status = state?.status === 'completed'
            ? 'completed'
            : state?.status === 'error'
              ? 'failed'
              : 'running'

          const activity: AgentToolActivity = {
            id: String(part.callID || part.id || `tool_${Date.now()}`),
            toolType,
            title: this.formatToolTitle(toolType, toolName, state?.input),
            detail: typeof state?.input === 'string' ? state.input : JSON.stringify(state?.input ?? null),
            status,
            startedAt: Date.now(),
            error: state?.error ? String(state.error) : undefined,
          }

          this.emit({
            type: 'tool_activity',
            sessionId: String(props.sessionID || part.sessionID || ''),
            activity,
          })
        }
        break
      }

      case 'session.status': {
        const statusObj = props.status as Record<string, unknown> | undefined
        const statusType = statusObj?.type
        if (props.sessionID) {
          if (statusType === 'busy') {
            if (this.runtime.mediator.getBinding(String(props.sessionID))) this.busy.set(String(props.sessionID), directory)
            this.emit({
              type: 'status',
              sessionId: String(props.sessionID),
              status: 'generating',
            })
          } else if (statusType === 'idle') {
            this.settle(String(props.sessionID))
            this.emit({
              type: 'status',
              sessionId: String(props.sessionID),
              status: 'idle',
            })
            this.emit({
              type: 'done',
              sessionId: String(props.sessionID),
            })
          } else if (statusType === 'retry') {
            // The upstream provider refused the request (for example a usage limit).
            // Surface it instead of leaving the session waiting for a retry hours away.
            const sessionId = String(props.sessionID)
            this.settle(sessionId)
            this.emit({
              type: 'error',
              sessionId,
              error: typeof statusObj?.message === 'string' ? statusObj.message : 'The model provider refused the request.',
            })
            void this.runtime.mediator.abortSession(sessionId)
          }
        }
        break
      }

      case 'session.error': {
        if (props.sessionID) {
          this.settle(String(props.sessionID))
          this.emit({
            type: 'error',
            sessionId: String(props.sessionID),
            error: props.error ? (typeof props.error === 'object' ? JSON.stringify(props.error) : String(props.error)) : 'Unknown session error',
          })
        }
        break
      }
    }
  }

  private classifyToolType(toolName: string): ToolType {
    const lower = toolName.toLowerCase()
    if (lower.includes('read') || lower.includes('cat') || lower.includes('view')) return 'read_file'
    if (lower.includes('search') || lower.includes('grep') || lower.includes('find') || lower.includes('glob') || lower.includes('list')) return 'search_codebase'
    if (lower.includes('bash') || lower.includes('cmd') || lower.includes('shell') || lower.includes('exec') || lower.includes('command')) return 'run_command'
    if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) return 'edit_file'
    if (lower.includes('create') || lower.includes('touch')) return 'create_file'
    if (lower.includes('test') || lower.includes('jest') || lower.includes('vitest')) return 'run_tests'
    return 'generic'
  }

  private formatToolTitle(type: ToolType, name: string, input: unknown): string {
    const inputObj = input && typeof input === 'object' ? (input as Record<string, unknown>) : null
    const filename = inputObj?.path || inputObj?.file || inputObj?.filename || inputObj?.filePath
    if (filename) {
      if (type === 'read_file') return `Reading ${path.basename(String(filename))}`
      if (type === 'edit_file') return `Editing ${path.basename(String(filename))}`
      if (type === 'create_file') return `Creating ${path.basename(String(filename))}`
    }
    const query = inputObj?.pattern || inputObj?.query
    if (query && type === 'search_codebase') return `Searching for "${String(query).slice(0, 30)}"`
    const cmd = inputObj?.command || inputObj?.cmd || inputObj?.executable
    if (cmd && type === 'run_command') return `Running: ${String(cmd).slice(0, 30)}`
    return `Executing tool: ${name}`
  }

  async checkAuth(): Promise<AgentAuthStatus> {
    try {
      const client = await this.runtime.ensureStarted()
      const data = (await client.listProviders()) as { connected?: string[] } | null
      return {
        agentId: 'opencode',
        providerId: 'opencode',
        state: 'authenticated',
        connectedProviders: data?.connected ?? ['opencode'],
        details:
          'Connected to the Forge-owned OpenCode engine. Built-in free community models are active with no API billing. Chat is read-only: it can read and search the open workspace but cannot edit files or run commands.',
        loginMethod: 'none',
      }
    } catch (err) {
      return {
        agentId: 'opencode',
        providerId: 'opencode',
        state: 'error',
        connectedProviders: [],
        details: `Unable to start the OpenCode engine: ${err instanceof Error ? err.message : String(err)}`,
        loginMethod: 'none',
      }
    }
  }

  async listModels(): Promise<AgentModel[]> {
    const client = await this.runtime.ensureStarted()
    const data = (await client.listProviders()) as { all?: Array<{ id: string; models?: unknown }> } | null
    const results: AgentModel[] = []

    if (data?.all && Array.isArray(data.all)) {
      for (const provider of data.all) {
        if (!provider.models) continue
        const providerModels = provider.models as Record<
          string,
          {
            name?: string
            cost?: { input?: number; output?: number; cache?: { read?: number; write?: number } }
            limit?: { context?: number }
          }
        >
        for (const [modelKey, modelInfo] of Object.entries(providerModels)) {
          const reported = modelInfo.cost
          const validPrice = (price: unknown): price is number => typeof price === 'number' && Number.isFinite(price) && price >= 0
          const cost = reported && validPrice(reported.input) && validPrice(reported.output) ? {
            input: reported.input,
            output: reported.output,
            ...(validPrice(reported.cache?.read) ? { cacheRead: reported.cache.read } : {}),
            ...(validPrice(reported.cache?.write) ? { cacheWrite: reported.cache.write } : {}),
          } : undefined
          const isFree = Boolean(cost && Object.values(cost).every((price) => price === 0))

          results.push({
            id: `${provider.id}/${modelKey}`,
            name: modelInfo.name || modelKey,
            providerId: provider.id,
            isFree,
            pricing: cost ? (isFree ? 'free' : 'paid') : 'unknown',
            ...(cost ? { cost } : {}),
            contextLimit: modelInfo.limit?.context,
          })
        }
      }
    }

    // Sort: built-in opencode provider free models first, then other free models, then active catalog models by name
    results.sort((a, b) => {
      const aBuiltin = a.providerId === 'opencode' && a.isFree
      const bBuiltin = b.providerId === 'opencode' && b.isFree
      if (aBuiltin && !bBuiltin) return -1
      if (!aBuiltin && bBuiltin) return 1
      if (a.isFree && !b.isFree) return -1
      if (!a.isFree && b.isFree) return 1
      return a.name.localeCompare(b.name)
    })

    return results
  }

  async createSession(options: ProviderCreateSessionOptions): Promise<ProviderSession> {
    const profile = options.executionProfile
    if (!isExecutionProfileName(profile)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'An OpenCode session requires a main-process execution profile.')
    }
    this.assertProfileInputs(profile, options.agentId, options.workspacePath)

    const client = await this.runtime.ensureStarted()
    const directory = this.runtime.sessionDirectory(profile)
    this.ensureEventStream(directory)

    const created = await client.createSession(directory, options.title || 'Forge AI Chat')
    this.runtime.mediator.registerSession({
      providerSessionId: created.id,
      profile,
      directory,
      toolRoot: profile === 'chat' ? options.workspacePath : null,
      agentId: options.agentId ?? null,
      workflowId: options.workflowId ?? null,
      taskId: options.taskId ?? null,
    })

    return {
      id: created.id,
      agentId: 'opencode',
      providerId: 'opencode',
      workspacePath: options.workspacePath,
      modelId: options.modelId || DEFAULT_MODEL_ID,
      title: created.title || options.title,
      createdAt: created.createdAt ?? Date.now(),
    }
  }

  async submitPrompt(options: ProviderSubmitPromptOptions): Promise<void> {
    const required = options.executionProfile
    if (!isExecutionProfileName(required)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'An OpenCode prompt requires a main-process execution profile.')
    }
    const client = await this.runtime.ensureStarted()
    const binding = this.runtime.mediator.getBinding(options.sessionId) ?? this.rebind(options, required)
    if (binding.profile !== required) {
      this.runtime.record({
        kind: 'profile_mismatch',
        permission: null,
        providerSessionId: binding.providerSessionId,
        binding,
        detail: `A ${required} caller tried to prompt a ${binding.profile} session; refused.`,
      })
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'This session belongs to a different execution profile.')
    }
    if (this.runtime.mediator.isPoisoned(binding.providerSessionId)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'This session was stopped by a security policy and cannot continue.')
    }
    // Never send a prompt whose events (and permission requests) nobody is listening to.
    await this.waitForStream(this.ensureEventStream(binding.directory))

    this.emit({
      type: 'status',
      sessionId: options.sessionId,
      status: 'generating',
      message: 'Submitting prompt to OpenCode...',
    })

    try {
      // A new run begins: only now may the session receive grants again after a stop.
      this.runtime.mediator.resumeSession(binding.providerSessionId)
      this.busy.set(binding.providerSessionId, binding.directory)
      await client.promptAsync(options.sessionId, binding.directory, parseModel(options.modelId), options.prompt)
    } catch (err) {
      // The new run never started: restore the stop so a late request from an
      // earlier (cancelled) run cannot be granted while nothing is in flight.
      this.runtime.mediator.markStopped(binding.providerSessionId)
      this.settle(binding.providerSessionId)
      this.emit({
        type: 'error',
        sessionId: options.sessionId,
        error: `Prompt failed: ${err instanceof Error ? err.message : String(err)}`,
      })
      throw err
    }
  }

  async cancel(sessionId: string): Promise<void> {
    // Reject anything pending first: a bare abort leaves an approvable request behind.
    // The mediator also revokes an approved-but-unclaimed Forge tool ticket.
    this.settle(sessionId)
    await this.runtime.mediator.abortSession(sessionId)
    // A planner session is single-use: once stopped it is released for good.
    const binding = this.runtime.mediator.getBinding(sessionId)
    if (binding?.profile === 'planner') this.runtime.mediator.unregisterSession(sessionId)
    this.emit({
      type: 'status',
      sessionId,
      status: 'aborted',
      message: 'Generation cancelled by user.',
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const off of this.unsubscribe) off()
    for (const stream of this.eventStreams.values()) stream.controller.abort()
    this.eventStreams.clear()
    this.busy.clear()
    await this.runtime.dispose()
  }

  private assertProfileInputs(profile: ExecutionProfileName, agentId: string | undefined, workspacePath: string): void {
    if (profile === 'worker' && !agentId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'A worker session must be bound to an agent.')
    }
    if (profile === 'chat' && !workspacePath) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'A chat session requires a workspace root.')
    }
  }

  /**
   * Re-establishes attribution for a session persisted before this process
   * started (or whose server restarted). The caller's required profile must
   * agree with main-owned persisted identity: a worker needs its agent, chat
   * must not be agent-bound, and a planner session is never resumed.
   */
  private rebind(options: ProviderSubmitPromptOptions, profile: ExecutionProfileName): SessionBinding {
    if (profile === 'planner') {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'A planner session cannot be resumed; start a new one.')
    }
    if (profile === 'chat' && options.agentId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'An agent session cannot be resumed as chat.')
    }
    // A workflow-bound session without an agent is a planner session; those are never resumable.
    if (options.workflowId && !options.agentId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'This session cannot be resumed; start a new one.')
    }
    this.assertProfileInputs(profile, options.agentId, options.workspacePath)

    const binding: SessionBinding = {
      providerSessionId: options.sessionId,
      profile,
      directory: this.runtime.sessionDirectory(profile),
      toolRoot: profile === 'chat' ? options.workspacePath : null,
      agentId: options.agentId ?? null,
      workflowId: options.workflowId ?? null,
      taskId: options.taskId ?? null,
    }
    this.runtime.mediator.registerSession(binding)
    return binding
  }
}
