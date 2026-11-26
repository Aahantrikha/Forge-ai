import type { ModelSession } from '../../src/shared/domain'
import type {
  AgentAuthStatus,
  AgentEvent,
  CreateSessionOptions,
  ProviderId,
  SubmitPromptOptions,
  TokenUsage,
} from '../../src/shared/agent'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ModelCatalogEntry, ModelUsageSummary } from '../../src/shared/model'
import type { TypedEventBus } from '../coordination/event-bus'
import type { StructuredLogger } from '../observability/logger'
import type { ModelSessionRepository } from '../persistence/repositories'
import type { ProviderAdapter, ProviderExecutionProfile } from './provider-adapter'
import { ProviderRegistry } from './provider-registry'

export interface GatewayCreateSessionOptions extends CreateSessionOptions {
  providerId: ProviderId
  /** Main-process-owned security profile; supplied by trusted callers only. */
  executionProfile?: ProviderExecutionProfile
  workflowId?: string
  agentId?: string
  taskId?: string
  correlationId?: string
}

export interface GatewaySubmitPromptOptions extends Omit<SubmitPromptOptions, 'workspacePath'> {
  /** Defaults to the path persisted when the session was created. */
  workspacePath?: string
  /** Main-process-owned: the profile the caller expects the session to have. */
  executionProfile?: ProviderExecutionProfile
  providerId?: ProviderId
  workflowId?: string
  agentId?: string
  taskId?: string
  correlationId?: string
}

/**
 * Main-process-only text generation request. It reuses an existing provider
 * session and never sends provider or security configuration from the renderer.
 */
export type GenerateTextOptions = GatewaySubmitPromptOptions & {
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
}

export interface GenerateTextResult {
  sessionId: string
  providerId: ProviderId
  providerSessionId: string
  text: string
  truncated: boolean
}

export interface GatewaySession {
  id: string
  providerId: ProviderId
  providerSessionId: string
  workspacePath: string
  modelId: string
  agentId?: string
  workflowId?: string
  taskId?: string
  record: ModelSession
}

export interface ModelGatewayConfig {
  timeoutMs?: number
  maxAttempts?: number
  retryDelayMs?: number
  eventSink?: (event: AgentEvent) => void
}

interface SessionContext extends GatewaySession {
  correlationId?: string
  /** Known only for sessions created by this process; never persisted or renderer-supplied. */
  executionProfile?: ProviderExecutionProfile
}

interface GenerationState {
  session: SessionContext
  maxOutputBytes: number
  text: string
  truncated: boolean
  settled: boolean
  cancelRequested: boolean
  resolve(result: GenerateTextResult): void
  reject(error: ForgeErrorImpl): void
}

type GenerationListener = (event: AgentEvent) => void

const DEFAULT_GENERATE_TIMEOUT_MS = 120_000
const MAX_GENERATE_TIMEOUT_MS = 60 * 60 * 1000
const DEFAULT_GENERATE_MAX_OUTPUT_BYTES = 256 * 1024
const MAX_GENERATE_OUTPUT_BYTES = 1024 * 1024

function providerKey(providerId: ProviderId, sessionId: string): string {
  return `${providerId}:${sessionId}`
}

function maxValue(current: number, incoming: number | undefined): number {
  return Math.max(current, incoming ?? 0)
}

function boundedText(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return { text: value, truncated: false }
  return { text: bytes.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

function positiveOption(value: number | undefined, name: string, maximum: number, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', `${name} must be a positive integer no greater than ${maximum}.`, {
      [name]: value,
    })
  }
  return value
}

export class ModelGateway {
  private readonly sessionsById = new Map<string, SessionContext>()
  private readonly sessionsByProvider = new Map<string, SessionContext>()
  private readonly generationListeners = new Set<GenerationListener>()
  private readonly timeoutMs: number
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private eventSink: (event: AgentEvent) => void

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly sessions: ModelSessionRepository,
    private readonly events: TypedEventBus,
    private readonly logger: StructuredLogger,
    config: ModelGatewayConfig = {}
  ) {
    this.timeoutMs = config.timeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS
    this.maxAttempts = Math.max(1, config.maxAttempts ?? 2)
    this.retryDelayMs = config.retryDelayMs ?? 500
    this.eventSink = config.eventSink ?? (() => undefined)
  }

  setEventSink(sink: (event: AgentEvent) => void): void {
    this.eventSink = sink
  }

  getRegistry(): ProviderRegistry {
    return this.registry
  }

  async checkAuth(providerId: ProviderId): Promise<AgentAuthStatus> {
    return this.registry.get(providerId).checkAuth()
  }

  async listModels(providerId?: ProviderId): Promise<ModelCatalogEntry[]> {
    const providerIds = providerId ? [providerId] : this.registry.list()
    const entries: ModelCatalogEntry[] = []
    for (const id of providerIds) {
      const adapter = this.registry.get(id)
      entries.push({ providerId: id, models: await adapter.listModels() })
    }
    return entries
  }

  async createSession(options: GatewayCreateSessionOptions): Promise<GatewaySession> {
    const adapter = this.registry.get(options.providerId, (event) => this.ingestProviderEvent(event))
    const providerSession = await adapter.createSession({
      workspacePath: options.workspacePath,
      modelId: options.modelId,
      title: options.title,
      ...(options.executionProfile ? { executionProfile: options.executionProfile } : {}),
      workflowId: options.workflowId,
      agentId: options.agentId,
      taskId: options.taskId,
      correlationId: options.correlationId,
    })

    const record = this.sessions.create({
      workflowId: options.workflowId ?? null,
      agentId: options.agentId ?? null,
      providerId: options.providerId,
      modelId: providerSession.modelId,
      providerSessionId: providerSession.id,
      workspacePath: options.workspacePath,
      title: options.title ?? null,
    })

    const session: SessionContext = {
      id: record.id,
      providerId: options.providerId,
      providerSessionId: providerSession.id,
      workspacePath: options.workspacePath,
      modelId: providerSession.modelId,
      agentId: options.agentId,
      workflowId: options.workflowId,
      taskId: options.taskId,
      correlationId: options.correlationId,
      ...(options.executionProfile ? { executionProfile: options.executionProfile } : {}),
      record,
    }
    this.sessionsById.set(session.id, session)
    this.sessionsByProvider.set(providerKey(session.providerId, session.providerSessionId), session)

    this.events.emit({
      workflowId: session.workflowId ?? null,
      agentId: session.agentId ?? null,
      taskId: session.taskId ?? null,
      type: 'model:session-created',
      payload: {
        sessionId: session.id,
        providerId: session.providerId,
        providerSessionId: session.providerSessionId,
        modelId: session.modelId,
      },
      correlationId: session.correlationId,
    })
    this.logger.info('model:session-created', {
      sessionId: session.id,
      providerId: session.providerId,
      modelId: session.modelId,
    })
    return this.toGatewaySession(session)
  }

  getSession(sessionId: string): GatewaySession | null {
    const session = this.sessionsById.get(sessionId)
    return session ? this.toGatewaySession(session) : null
  }

  listSessions(filters: { workflowId?: string; agentId?: string } = {}): ModelSession[] {
    if (filters.workflowId) {
      return this.sessions.listByWorkflow(filters.workflowId)
    }
    if (filters.agentId) {
      return this.sessions.listByAgent(filters.agentId)
    }
    return this.sessions.listAll()
  }

  async submitPrompt(options: GatewaySubmitPromptOptions): Promise<GatewaySession> {
    const session = this.resolveSession(options.sessionId, options.providerId)
    this.assertExecutionProfile(session, options.executionProfile)
    const adapter = this.registry.get(session.providerId)
    const executionProfile = options.executionProfile ?? session.executionProfile
    const providerOptions = {
      ...(executionProfile ? { executionProfile } : {}),
      sessionId: session.providerSessionId,
      prompt: options.prompt,
      modelId: options.modelId ?? session.modelId,
      workspacePath: options.workspacePath ?? session.workspacePath,
      workflowId: options.workflowId ?? session.workflowId,
      agentId: options.agentId ?? session.agentId,
      taskId: options.taskId ?? session.taskId,
      correlationId: options.correlationId ?? session.correlationId,
    }

    let lastError: unknown = null
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        await this.runAttempt(adapter, session, providerOptions, attempt)
        return this.toGatewaySession(session)
      } catch (error) {
        lastError = error
        const forgeError = this.toForgeError(error, session, 'submit')
        if (!this.isRetryable(error) || attempt === this.maxAttempts) {
          this.reportFailure(session, forgeError)
          throw forgeError
        }
        this.logger.warn('model:prompt-retry', {
          sessionId: session.id,
          providerId: session.providerId,
          attempt,
          message: forgeError.message,
        })
        await this.delay(this.retryDelayMs * attempt)
      }
    }

    const forgeError = this.toForgeError(lastError, session, 'submit')
    this.reportFailure(session, forgeError)
    throw forgeError
  }

  /**
   * Submits a prompt and resolves with the bounded text emitted by the target
   * session. The temporary listener is session-scoped; the configured global
   * event sink is never replaced or bypassed.
   */
  async generateText(options: GenerateTextOptions): Promise<GenerateTextResult> {
    const session = this.resolveSession(options.sessionId, options.providerId)
    this.assertExecutionProfile(session, options.executionProfile)
    const timeoutMs = positiveOption(options.timeoutMs, 'timeoutMs', MAX_GENERATE_TIMEOUT_MS, this.timeoutMs)
    const maxOutputBytes = positiveOption(
      options.maxOutputBytes,
      'maxOutputBytes',
      MAX_GENERATE_OUTPUT_BYTES,
      DEFAULT_GENERATE_MAX_OUTPUT_BYTES
    )

    if (options.signal?.aborted) {
      await this.cancelGenerationProvider(session)
      throw new ForgeErrorImpl('CONFLICT', 'Text generation was cancelled.', this.generationErrorDetails(session))
    }

    let state!: GenerationState
    const completion = new Promise<GenerateTextResult>((resolve, reject) => {
      state = {
        session,
        maxOutputBytes,
        text: '',
        truncated: false,
        settled: false,
        cancelRequested: false,
        resolve: (result) => {
          if (state.settled) return
          state.settled = true
          resolve(result)
        },
        reject: (error) => {
          if (state.settled) return
          state.settled = true
          reject(error)
        },
      }
    })

    const listener: GenerationListener = (event) => this.handleGenerationEvent(state, event)
    this.generationListeners.add(listener)

    const timer = setTimeout(() => {
      this.requestGenerationCancel(state)
      state.reject(
        new ForgeErrorImpl('TIMEOUT', `Text generation timed out after ${timeoutMs}ms.`, {
          ...this.generationErrorDetails(session),
          timeoutMs,
        })
      )
    }, timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      this.requestGenerationCancel(state)
      state.reject(new ForgeErrorImpl('CONFLICT', 'Text generation was cancelled.', this.generationErrorDetails(session)))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    void Promise.resolve()
      .then(() =>
        this.submitPrompt({
          sessionId: options.sessionId,
          prompt: options.prompt,
          workspacePath: options.workspacePath ?? session.workspacePath,
          ...(options.executionProfile ? { executionProfile: options.executionProfile } : {}),
          ...(options.providerId ? { providerId: options.providerId } : {}),
          ...(options.modelId ? { modelId: options.modelId } : {}),
          ...(options.workflowId ? { workflowId: options.workflowId } : {}),
          ...(options.agentId ? { agentId: options.agentId } : {}),
          ...(options.taskId ? { taskId: options.taskId } : {}),
          ...(options.correlationId ? { correlationId: options.correlationId } : {}),
        })
      )
      .catch((error) => state.reject(this.toForgeError(error, session, 'generate')))

    try {
      return await completion
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      this.generationListeners.delete(listener)
    }
  }

  async cancel(sessionId: string, providerId?: ProviderId, executionProfile?: ProviderExecutionProfile): Promise<void> {
    const session = this.resolveSession(sessionId, providerId)
    this.assertExecutionProfile(session, executionProfile)
    const adapter = this.registry.get(session.providerId)
    await adapter.cancel(session.providerSessionId, session.workspacePath)
    this.sessions.close(session.id)
    session.record = this.sessions.getById(session.id) ?? session.record
    this.logger.info('model:session-cancelled', {
      sessionId: session.id,
      providerId: session.providerId,
    })
  }

  getUsage(workflowId?: string): ModelUsageSummary {
    const records = workflowId ? this.sessions.listByWorkflow(workflowId) : this.sessions.listAll()
    const summary: ModelUsageSummary = {
      workflowId: workflowId ?? null,
      sessions: records.length,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costEstimate: 0,
    }
    for (const record of records) {
      summary.inputTokens += record.inputTokens
      summary.outputTokens += record.outputTokens
      summary.cacheReadTokens += record.cacheReadTokens
      summary.cacheWriteTokens += record.cacheWriteTokens
      summary.costEstimate += record.costEstimate ?? 0
    }
    summary.totalTokens = summary.inputTokens + summary.outputTokens + summary.cacheReadTokens + summary.cacheWriteTokens
    summary.costEstimate = Number(summary.costEstimate.toFixed(6))
    return summary
  }

  ingestProviderEvent(event: AgentEvent): void {
    const session = this.sessionsByProvider.get(providerKey(event.providerId, event.sessionId))
    const enriched: AgentEvent = {
      ...event,
      providerId: event.providerId ?? session?.providerId ?? 'unknown',
      agentId: event.agentId ?? session?.agentId,
      workflowId: event.workflowId ?? session?.workflowId,
      taskId: event.taskId ?? session?.taskId,
      correlationId: event.correlationId ?? session?.correlationId,
    }

    if (enriched.type === 'usage') {
      if (session) this.recordUsage(session, enriched.usage)
      this.events.emit({
        workflowId: enriched.workflowId ?? null,
        agentId: enriched.agentId ?? null,
        taskId: enriched.taskId ?? null,
        type: 'model:usage',
        payload: {
          sessionId: enriched.sessionId,
          providerId: enriched.providerId,
          usage: enriched.usage,
        },
        correlationId: enriched.correlationId,
      })
    }

    if (enriched.type === 'error') {
      this.events.emit({
        workflowId: enriched.workflowId ?? null,
        agentId: enriched.agentId ?? null,
        taskId: enriched.taskId ?? null,
        type: 'model:error',
        payload: {
          sessionId: enriched.sessionId,
          providerId: enriched.providerId,
          error: enriched.error,
        },
        correlationId: enriched.correlationId,
      })
    }

    try {
      this.eventSink(enriched)
    } finally {
      for (const listener of [...this.generationListeners]) {
        listener(enriched)
      }
    }
  }

  async dispose(): Promise<void> {
    this.sessionsById.clear()
    this.sessionsByProvider.clear()
    this.generationListeners.clear()
    await this.registry.dispose()
  }

  private handleGenerationEvent(state: GenerationState, event: AgentEvent): void {
    if (event.providerId !== state.session.providerId) return
    if (event.sessionId !== state.session.providerSessionId && event.sessionId !== state.session.id) return

    if (event.type === 'text_delta') {
      const appended = boundedText(state.text + event.delta, state.maxOutputBytes)
      state.text = appended.text
      state.truncated = state.truncated || appended.truncated
      return
    }

    if (event.type === 'done') {
      if (typeof event.fullText === 'string') {
        const finalText = boundedText(event.fullText, state.maxOutputBytes)
        state.resolve({
          sessionId: state.session.id,
          providerId: state.session.providerId,
          providerSessionId: state.session.providerSessionId,
          text: finalText.text,
          truncated: finalText.truncated,
        })
        return
      }
      state.resolve({
        sessionId: state.session.id,
        providerId: state.session.providerId,
        providerSessionId: state.session.providerSessionId,
        text: state.text,
        truncated: state.truncated,
      })
      return
    }

    if (event.type === 'error') {
      state.reject(
        new ForgeErrorImpl('PROVIDER_ERROR', event.error, {
          ...this.generationErrorDetails(state.session),
        })
      )
      return
    }

    if (event.type === 'status' && event.status === 'aborted') {
      state.reject(
        new ForgeErrorImpl('CONFLICT', 'Text generation was aborted.', this.generationErrorDetails(state.session))
      )
      return
    }

    if (event.type === 'status' && event.status === 'error') {
      state.reject(
        new ForgeErrorImpl(
          'PROVIDER_ERROR',
          event.message ?? 'Text generation failed.',
          this.generationErrorDetails(state.session)
        )
      )
    }
  }

  private requestGenerationCancel(state: GenerationState): void {
    if (state.cancelRequested) return
    state.cancelRequested = true
    void this.cancelGenerationProvider(state.session)
  }

  private async cancelGenerationProvider(session: SessionContext): Promise<void> {
    try {
      const adapter = this.registry.get(session.providerId)
      await adapter.cancel(session.providerSessionId, session.workspacePath)
    } catch (error) {
      this.logger.warn('model:text-generation-cancel-failed', {
        sessionId: session.id,
        providerId: session.providerId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private generationErrorDetails(session: SessionContext): Record<string, unknown> {
    return {
      providerId: session.providerId,
      sessionId: session.id,
      providerSessionId: session.providerSessionId,
    }
  }

  private async runAttempt(
    adapter: ProviderAdapter,
    session: SessionContext,
    options: Parameters<ProviderAdapter['submitPrompt']>[0],
    attempt: number
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        void adapter.cancel(session.providerSessionId, session.workspacePath).catch(() => undefined)
        reject(new ForgeErrorImpl('TIMEOUT', `Model request timed out after ${this.timeoutMs}ms.`, {
          providerId: session.providerId,
          sessionId: session.id,
          attempt,
        }))
      }, this.timeoutMs)
    })

    try {
      await Promise.race([adapter.submitPrompt(options), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private recordUsage(session: SessionContext, usage: TokenUsage): void {
    const current = this.sessions.getById(session.id)
    this.sessions.updateUsage(session.id, {
      inputTokens: maxValue(current?.inputTokens ?? 0, usage.inputTokens),
      outputTokens: maxValue(current?.outputTokens ?? 0, usage.outputTokens),
      cacheReadTokens: maxValue(current?.cacheReadTokens ?? 0, usage.cacheReadTokens),
      cacheWriteTokens: maxValue(current?.cacheWriteTokens ?? 0, usage.cacheWriteTokens),
      costEstimate: Math.max(current?.costEstimate ?? 0, usage.costEstimate ?? 0),
    })
    session.record = this.sessions.getById(session.id) ?? session.record
  }

  private reportFailure(session: SessionContext, error: ForgeErrorImpl): void {
    this.logger.error('model:error', {
      sessionId: session.id,
      providerId: session.providerId,
      code: error.code,
      message: error.message,
    })
    this.eventSink({
      type: 'error',
      sessionId: session.providerSessionId,
      providerId: session.providerId,
      agentId: session.agentId,
      workflowId: session.workflowId,
      taskId: session.taskId,
      correlationId: session.correlationId,
      error: error.message,
    })
  }

  /**
   * Refuses to act on a session whose profile differs from the one the trusted
   * caller expects. A session created in this process carries its profile; a
   * session restored from disk has its profile derived from main-owned
   * persisted identity: agent-bound => worker, workflow-bound without an
   * agent => planner, neither => chat.
   */
  private assertExecutionProfile(session: SessionContext, expected: ProviderExecutionProfile | undefined): void {
    if (!expected) return
    const known: ProviderExecutionProfile =
      session.executionProfile ?? (session.agentId ? 'worker' : session.workflowId ? 'planner' : 'chat')
    if (known !== expected) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'This session belongs to a different execution profile.', {
        sessionId: session.id,
        providerId: session.providerId,
      })
    }
  }

  private resolveSession(sessionId: string, providerId?: ProviderId): SessionContext {
    const byId = this.sessionsById.get(sessionId)
    if (byId) return byId

    if (providerId) {
      const byProvider = this.sessionsByProvider.get(providerKey(providerId, sessionId))
      if (byProvider) return byProvider
    }

    for (const [key, value] of this.sessionsByProvider.entries()) {
      if (key.endsWith(`:${sessionId}`)) return value
    }

    // After an app restart the in-memory registry is empty. Rehydrate the
    // session from its durable model-session record so an existing provider
    // session can still receive prompts.
    const restored = this.sessions.getResumeContext(sessionId)
    if (restored) {
      if (providerId && restored.providerId !== providerId) {
        throw new ForgeErrorImpl('NOT_FOUND', `Model session "${sessionId}" belongs to a different provider.`, {
          sessionId,
          providerId,
        })
      }
      const record = this.sessions.getById(restored.id)
      if (!record) {
        throw new ForgeErrorImpl('NOT_FOUND', `Model session "${sessionId}" has no persisted record.`, {
          sessionId,
          providerId,
        })
      }
      const session: SessionContext = { ...restored, record }
      this.sessionsById.set(session.id, session)
      this.sessionsByProvider.set(providerKey(session.providerId, session.providerSessionId), session)
      return session
    }

    throw new ForgeErrorImpl('NOT_FOUND', `Model session "${sessionId}" is not registered.`, {
      sessionId,
      providerId,
    })
  }

  private toForgeError(error: unknown, session: SessionContext, phase: string): ForgeErrorImpl {
    if (error instanceof ForgeErrorImpl) return error
    const message = error instanceof Error ? error.message : String(error)
    return new ForgeErrorImpl('PROVIDER_ERROR', message, {
      providerId: session.providerId,
      sessionId: session.id,
      phase,
    })
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof ForgeErrorImpl) return error.code === 'PROVIDER_ERROR'
    const message = error instanceof Error ? error.message : String(error)
    return /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed|network|socket hang up|temporarily unavailable|502|503)/i.test(message)
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private toGatewaySession(session: SessionContext): GatewaySession {
    return {
      id: session.id,
      providerId: session.providerId,
      providerSessionId: session.providerSessionId,
      workspacePath: session.workspacePath,
      modelId: session.modelId,
      agentId: session.agentId,
      workflowId: session.workflowId,
      taskId: session.taskId,
      record: session.record,
    }
  }
}
