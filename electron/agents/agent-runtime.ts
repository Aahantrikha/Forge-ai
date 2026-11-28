import { ForgeErrorImpl } from '../../src/shared/errors'
import type {
  Agent,
  AgentStatus,
  ExecutionJobView,
  SpawnAgentRequest,
  StartExecutionRequest,
  StructuredCommand,
} from '../../src/shared/domain'
import type { TypedEventBus } from '../coordination/event-bus'
import type { LocalExecutionService } from '../execution/local-execution-service'
import type { WorktreeManager } from '../execution/worktree-manager'
import type { StructuredLogger } from '../observability/logger'
import type { Repositories } from '../persistence/repositories'
import type { CommandPolicy } from '../security/command-policy'
import { PathGuard, PathGuardError } from '../security/path-guard'
import type { ModelGateway } from '../models/model-gateway'
import type { AgentFactory, SpawnTaskAgentInput } from './agent-factory'
import type { AgentRegistry } from './agent-registry'
import { resolveRoleProfile } from './agent-prompts/roles'

const ALLOWED_TRANSITIONS: Record<AgentStatus, AgentStatus[]> = {
  idle: ['initializing', 'running', 'terminated'],
  initializing: ['running', 'waiting', 'failed', 'terminated'],
  running: ['waiting', 'completed', 'failed', 'terminated'],
  waiting: ['running', 'failed', 'terminated'],
  completed: [],
  failed: ['initializing', 'terminated'],
  terminated: [],
}

export interface AgentRuntimeConfig {
  maxConcurrentAgents?: number
  maxConcurrentPerWorkflow?: number
  heartbeatTimeoutMs?: number
  worktreeManager?: WorktreeManager
  executionService?: LocalExecutionService
  commandPolicy?: CommandPolicy
  /** How often an in-flight run heart-beats and checks its token budget (default 1s). */
  runWatchdogMs?: number
  /** A waiting agent idle longer than this is swept even with a pending approval (default: approval TTL, 15 min). */
  approvalWaitTtlMs?: number
}

export interface RunCommandOptions {
  tool?: 'execute_command' | 'run_tests'
  timeoutMs?: number
  approvalId?: string
}

export interface AgentRunOptions {
  /** Aborts the run (the provider rejects pending permissions, then aborts). */
  signal?: AbortSignal
  /** Defaults to the agent's executionLimits.timeoutMs; capped at one hour. */
  timeoutMs?: number
}

export interface AgentRunResult {
  agent: Agent
  /** Bounded text the model produced in this run. */
  text: string
  truncated: boolean
}

export interface ApprovalRequiredNotice {
  agentId: string
  workflowId: string
  taskId: string | null
  approvalId: string
}

export interface CommandFailedNotice {
  agentId: string
  code: string
  message: string
}

export type ApprovalRequiredListener = (notice: ApprovalRequiredNotice) => void
export type CommandFailedListener = (notice: CommandFailedNotice) => void

/** generateText's own ceiling; also PROFILE_HARD_LIMITS.timeoutMs. */
const MAX_RUN_TIMEOUT_MS = 60 * 60 * 1000
const MAX_RUN_OUTPUT_BYTES = 256 * 1024
const APPROVAL_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Trusted input for an agent bound to one dispatch attempt (see
 * AgentFactory.spawnTaskAgent). Main-process only.
 */
export type SpawnTaskAgentRequest = SpawnTaskAgentInput

function pendingApprovalId(error: unknown): string | null {
  if (!(error instanceof ForgeErrorImpl) || error.code !== 'APPROVAL_REQUIRED') return null
  const approvalId = error.details?.approvalId
  return typeof approvalId === 'string' && APPROVAL_ID.test(approvalId) ? approvalId : null
}

export class AgentRuntime {
  private readonly maxConcurrentAgents: number
  private readonly maxConcurrentPerWorkflow: number
  private readonly heartbeatTimeoutMs: number
  private readonly worktreeManager?: WorktreeManager
  private readonly executionService?: LocalExecutionService
  private readonly commandPolicy?: CommandPolicy
  private readonly parentByAgent = new Map<string, string | undefined>()
  private readonly runWatchdogMs: number
  private readonly approvalWaitTtlMs: number
  private readonly approvalListeners = new Set<ApprovalRequiredListener>()
  private readonly commandFailureListeners = new Set<CommandFailedListener>()

  constructor(
    private readonly repositories: Repositories,
    private readonly registry: AgentRegistry,
    private readonly factory: AgentFactory,
    private readonly gateway: ModelGateway,
    private readonly events: TypedEventBus,
    private readonly logger: StructuredLogger,
    config: AgentRuntimeConfig = {}
  ) {
    this.maxConcurrentAgents = config.maxConcurrentAgents ?? 8
    this.maxConcurrentPerWorkflow = config.maxConcurrentPerWorkflow ?? 3
    this.heartbeatTimeoutMs = config.heartbeatTimeoutMs ?? 120_000
    this.worktreeManager = config.worktreeManager
    this.executionService = config.executionService
    this.commandPolicy = config.commandPolicy
    this.runWatchdogMs = Math.max(10, config.runWatchdogMs ?? 1_000)
    this.approvalWaitTtlMs = Math.max(1, config.approvalWaitTtlMs ?? 15 * 60 * 1000)
  }

  /**
   * Spawns the running agent instance for one dispatch attempt. The global
   * and per-workflow agent caps apply exactly as for spawn(); a task agent is
   * always a root agent (no parent, recursion depth 0).
   */
  async spawnForTask(input: SpawnTaskAgentRequest): Promise<Agent> {
    if (this.registry.countActive() >= this.maxConcurrentAgents) {
      throw new ForgeErrorImpl('CONFLICT', 'Global agent concurrency limit reached.', {
        limit: this.maxConcurrentAgents,
      })
    }
    if (this.registry.countActive(input.workflowId) >= this.maxConcurrentPerWorkflow) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow agent concurrency limit reached.', {
        workflowId: input.workflowId,
        limit: this.maxConcurrentPerWorkflow,
      })
    }
    const result = await this.factory.spawnTaskAgent(input)
    // The factory may have failed stale agents of this task: refresh cached copies.
    for (const cached of this.registry.list()) {
      if (cached.assignedTaskId !== input.taskId || cached.id === result.agent.id) continue
      const fresh = this.repositories.agents.getById(cached.id)
      if (fresh) this.registry.register(fresh)
    }
    this.parentByAgent.set(result.agent.id, undefined)
    this.registry.register(result.agent)
    this.transition(result.agent.id, 'running', 'Task agent session is ready.')
    return this.registry.require(result.agent.id)
  }

  async spawn(input: SpawnAgentRequest): Promise<Agent> {
    const profile = resolveRoleProfile(input.role, input.dynamicProfile)
    if (this.registry.countActive() >= this.maxConcurrentAgents) {
      throw new ForgeErrorImpl('CONFLICT', 'Global agent concurrency limit reached.', {
        limit: this.maxConcurrentAgents,
      })
    }
    if (this.registry.countActive(input.workflowId) >= this.maxConcurrentPerWorkflow) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow agent concurrency limit reached.', {
        workflowId: input.workflowId,
        limit: this.maxConcurrentPerWorkflow,
      })
    }

    const depth = this.recursionDepth(input.parentAgentId)
    if (depth >= profile.executionLimits.maxRecursionDepth) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Agent recursion depth limit reached.', {
        depth,
        limit: profile.executionLimits.maxRecursionDepth,
      })
    }

    const result = await this.factory.spawn(input)
    this.parentByAgent.set(result.agent.id, input.parentAgentId)
    this.registry.register(result.agent)
    this.transition(result.agent.id, 'running', 'Agent session is ready.')
    return this.registry.require(result.agent.id)
  }

  get(agentId: string): Agent | null {
    return this.registry.get(agentId) ?? this.repositories.agents.getById(agentId)
  }

  list(workflowId: string): Agent[] {
    return this.repositories.agents.listByWorkflow(workflowId)
  }

  transition(agentId: string, next: AgentStatus, reason?: string): Agent {
    const agent = this.registry.require(agentId)
    if (agent.status === next) return agent
    if (!ALLOWED_TRANSITIONS[agent.status].includes(next)) {
      throw new ForgeErrorImpl('CONFLICT', `Agent cannot transition from "${agent.status}" to "${next}".`, {
        agentId,
        from: agent.status,
        to: next,
      })
    }

    const timestamp = Date.now()
    const patch: Partial<Agent> = { status: next }
    if (next === 'running' || next === 'waiting') patch.heartbeatAt = timestamp
    if (next === 'completed' || next === 'terminated') patch.completedAt = timestamp
    if (next === 'failed') patch.failureReason = reason ?? 'Agent failed.'

    const updated = this.repositories.agents.update(agentId, patch)
    if (!updated) {
      throw new ForgeErrorImpl('NOT_FOUND', `Agent "${agentId}" disappeared during transition.`, { agentId })
    }
    this.registry.register(updated)

    const eventType = this.eventTypeFor(next)
    this.events.emit({
      workflowId: updated.workflowId,
      agentId: updated.id,
      type: eventType,
      payload: {
        from: agent.status,
        to: next,
        ...(reason ? { reason } : {}),
      },
    })
    this.logger.info(`agent:${next}`, { agentId: updated.id, workflowId: updated.workflowId, reason })
    return updated
  }

  start(agentId: string): Agent {
    return this.transition(agentId, 'running')
  }

  wait(agentId: string): Agent {
    return this.transition(agentId, 'waiting')
  }

  complete(agentId: string): Agent {
    return this.transition(agentId, 'completed')
  }

  fail(agentId: string, reason: string): Agent {
    return this.transition(agentId, 'failed', reason)
  }

  terminate(agentId: string): Agent {
    return this.transition(agentId, 'terminated')
  }

  heartbeat(agentId: string): Agent {
    const agent = this.registry.require(agentId)
    void agent
    const updated = this.repositories.agents.update(agentId, { heartbeatAt: Date.now() })
    if (!updated) {
      throw new ForgeErrorImpl('NOT_FOUND', `Agent "${agentId}" disappeared during heartbeat.`, { agentId })
    }
    this.registry.register(updated)
    return updated
  }

  sweepStale(): Agent[] {
    const stale: Agent[] = []
    const now = Date.now()
    for (const agent of this.registry.list()) {
      if (agent.status !== 'running') continue
      const lastBeat = agent.heartbeatAt ?? agent.createdAt
      if (now - lastBeat <= this.heartbeatTimeoutMs) continue
      stale.push(this.fail(agent.id, 'Agent heartbeat timed out.'))
    }
    for (const agent of this.repositories.agents.listAll()) {
      if (agent.status !== 'running') continue
      const lastBeat = agent.heartbeatAt ?? agent.createdAt
      if (now - lastBeat <= this.heartbeatTimeoutMs) continue
      if (stale.some((item) => item.id === agent.id)) continue
      if (!this.registry.get(agent.id)) this.registry.register(agent)
      stale.push(this.fail(agent.id, 'Agent heartbeat timed out.'))
    }
    // m-3: a `waiting` agent nobody drives (e.g. left by the legacy execute()
    // IPC path, or a crashed executor) is failed once its heartbeat is stale
    // AND it has no live pending approval, or once it has waited longer than
    // the approval TTL. A live AgentTaskExecutor heart-beats while waiting.
    const pendingByAgent = new Set(
      this.repositories.approvals
        .listPending()
        .filter((approval) => approval.agentId && (approval.expiresAt === null || approval.expiresAt > now))
        .map((approval) => approval.agentId as string)
    )
    const seen = new Set<string>()
    for (const candidate of [...this.registry.list(), ...this.repositories.agents.listAll()]) {
      if (seen.has(candidate.id)) continue
      seen.add(candidate.id)
      const agent = this.registry.get(candidate.id) ?? candidate
      if (agent.status !== 'waiting') continue
      const idle = now - (agent.heartbeatAt ?? agent.createdAt)
      if (idle <= this.heartbeatTimeoutMs) continue
      const orphaned = !pendingByAgent.has(agent.id) || idle > this.approvalWaitTtlMs
      if (!orphaned) continue
      if (!this.registry.get(agent.id)) this.registry.register(agent)
      stale.push(
        this.fail(
          agent.id,
          pendingByAgent.has(agent.id)
            ? 'Agent waited longer than the approval TTL with no live executor.'
            : 'Agent was waiting with no pending approval and no live executor.'
        )
      )
    }
    return stale
  }

  recordTokenUsage(agentId: string, tokens: number): Agent {
    const agent = this.registry.require(agentId)
    if (tokens < 0 || !Number.isFinite(tokens)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Token delta must be a finite non-negative number.', { agentId })
    }
    const next = agent.tokensUsed + Math.floor(tokens)
    const updated = this.repositories.agents.update(agentId, { tokensUsed: next })
    if (!updated) {
      throw new ForgeErrorImpl('NOT_FOUND', `Agent "${agentId}" disappeared during usage update.`, { agentId })
    }
    this.registry.register(updated)

    if (next > updated.executionLimits.tokenBudget) {
      this.fail(agentId, `Token budget exceeded: ${next}/${updated.executionLimits.tokenBudget}`)
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Agent token budget exceeded.', {
        agentId,
        tokensUsed: next,
        budget: updated.executionLimits.tokenBudget,
      })
    }
    return updated
  }

  /**
   * Prompts the agent and completes it only when the provider reports the
   * run's TERMINAL event (finding 12). Accepting the prompt is not
   * completion: the agent keeps using Forge tools until the run ends. If the
   * run ends while a command approval is pending the agent stays `waiting`.
   */
  async execute(agentId: string, prompt: string, options: AgentRunOptions = {}): Promise<Agent> {
    await this.run(agentId, prompt, options)
    const current = this.registry.require(agentId)
    return current.status === 'running' ? this.complete(agentId) : current
  }

  /**
   * One model run of an agent. Resolves with the run's bounded text once the
   * provider emits the terminal event for this session (idle / done); rejects
   * on the provider's error / abort events, on `timeoutMs` (default: the
   * agent's limit) and when `signal` aborts. Timeout and abort cancel through
   * the provider, which rejects pending tool permissions before aborting.
   *
   * Never transitions the agent to `completed`: the caller decides. A failed
   * run fails the agent unless the caller aborted it (the caller then owns
   * the teardown). Token usage is checked while the run is in flight; an
   * exhausted budget stops the run and fails the agent.
   */
  async run(agentId: string, prompt: string, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    const agent = this.registry.require(agentId)
    if (!agent.modelSessionId) {
      throw new ForgeErrorImpl('NOT_FOUND', `Agent "${agentId}" has no model session.`, { agentId })
    }
    if (agent.status === 'completed' || agent.status === 'failed' || agent.status === 'terminated') {
      throw new ForgeErrorImpl('CONFLICT', `Agent is ${agent.status} and cannot run.`, { agentId, status: agent.status })
    }
    if (options.signal?.aborted) {
      throw new ForgeErrorImpl('CONFLICT', 'Agent run was cancelled before it started.', { agentId })
    }
    const sessionId = agent.modelSessionId
    const timeoutMs = Math.min(MAX_RUN_TIMEOUT_MS, Math.max(1, Math.floor(options.timeoutMs ?? agent.executionLimits.timeoutMs)))

    const controller = new AbortController()
    let budgetExceeded: string | null = null
    const forwardAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', forwardAbort, { once: true })
    const watchdog = setInterval(() => {
      try {
        this.heartbeat(agentId)
        const total = this.sessionTokens(sessionId)
        const budget = this.registry.require(agentId).executionLimits.tokenBudget
        if (total > budget && budgetExceeded === null) {
          budgetExceeded = `Token budget exceeded: ${total}/${budget}`
          controller.abort(new Error(budgetExceeded))
        }
      } catch (error) {
        this.logger.warn('agent:watchdog-failed', {
          agentId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }, this.runWatchdogMs)
    watchdog.unref?.()

    try {
      if (agent.status !== 'running') this.transition(agentId, 'running', 'Agent run started.')
      const result = await this.gateway.generateText({
        sessionId,
        // Platform ceiling for agent sessions; the provider refuses any other binding.
        executionProfile: 'worker',
        prompt,
        workspacePath: agent.workingDirectory,
        modelId: agent.modelConfig.modelId,
        agentId: agent.id,
        workflowId: agent.workflowId,
        taskId: agent.assignedTaskId ?? undefined,
        timeoutMs,
        maxOutputBytes: MAX_RUN_OUTPUT_BYTES,
        signal: controller.signal,
      })
      this.heartbeat(agentId)
      // Throws PERMISSION_DENIED (and fails the agent) if the final usage exceeds the budget.
      this.recordTokenUsage(agentId, Math.max(0, this.sessionTokens(sessionId) - this.registry.require(agentId).tokensUsed))
      return { agent: this.registry.require(agentId), text: result.text, truncated: result.truncated }
    } catch (error) {
      const current = this.registry.get(agentId)
      const callerAborted = options.signal?.aborted === true
      if (current && current.status !== 'failed' && current.status !== 'terminated' && !callerAborted) {
        try {
          this.fail(agentId, budgetExceeded ?? (error instanceof Error ? error.message : String(error)))
        } catch {
          // A transition conflict must not mask the original error.
        }
      }
      if (budgetExceeded !== null) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Agent token budget exceeded.', {
          agentId,
          budget: this.registry.get(agentId)?.executionLimits.tokenBudget,
          reason: budgetExceeded,
        })
      }
      throw error
    } finally {
      clearInterval(watchdog)
      options.signal?.removeEventListener('abort', forwardAbort)
    }
  }

  /** Subscribes to command approval requests raised by an agent's run_command. */
  onApprovalRequired(listener: ApprovalRequiredListener): () => void {
    this.approvalListeners.add(listener)
    return () => this.approvalListeners.delete(listener)
  }

  /** Subscribes to commands that failed (and therefore failed their agent). */
  onCommandFailed(listener: CommandFailedListener): () => void {
    this.commandFailureListeners.add(listener)
    return () => this.commandFailureListeners.delete(listener)
  }

  private sessionTokens(sessionId: string): number {
    const record = this.gateway.getSession(sessionId)?.record
    if (!record) return 0
    return record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens
  }

  async assignWorktree(agentId: string, worktreeId: string): Promise<Agent> {
    if (!this.worktreeManager) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Worktree management is not configured for this runtime.', {
        agentId,
        worktreeId,
      })
    }

    const agent = this.registry.require(agentId)
    await this.worktreeManager.inspect(worktreeId)

    const worktree = this.repositories.worktrees.getById(worktreeId)
    if (!worktree) {
      throw new ForgeErrorImpl('NOT_FOUND', `Worktree "${worktreeId}" is not registered.`, { agentId, worktreeId })
    }
    if (worktree.status === 'removed' || worktree.status === 'error') {
      throw new ForgeErrorImpl('CONFLICT', `Worktree "${worktreeId}" is no longer usable.`, {
        agentId,
        worktreeId,
        status: worktree.status,
      })
    }
    if (worktree.workflowId !== agent.workflowId || (worktree.agentId && worktree.agentId !== agent.id)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Worktree is not owned by this agent and workflow.', {
        agentId,
        worktreeId,
        agentWorkflowId: agent.workflowId,
        worktreeWorkflowId: worktree.workflowId,
        worktreeAgentId: worktree.agentId,
      })
    }

    let worktreeDirectory: string
    try {
      // The manager's canonical managed root is the authorization boundary;
      // deriving it from the worktree path itself would be tautological.
      const guard = new PathGuard(this.worktreeManager.getManagedRoot())
      worktreeDirectory = guard.resolve(worktree.path)
    } catch (error) {
      if (error instanceof PathGuardError) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', `Worktree path is not authorized: ${error.message}`, {
          agentId,
          worktreeId,
          code: error.code,
        })
      }
      throw error
    }

    const updated = this.repositories.agents.update(agentId, {
      worktreeId,
      workingDirectory: worktreeDirectory,
      filesystemPermissions: {
        roots: [worktreeDirectory],
        writableOwnership: agent.filesystemPermissions.writableOwnership,
      },
    })
    if (!updated) {
      throw new ForgeErrorImpl('NOT_FOUND', `Agent "${agentId}" disappeared while assigning a worktree.`, {
        agentId,
        worktreeId,
      })
    }
    this.registry.register(updated)
    this.events.emit({
      workflowId: updated.workflowId,
      agentId: updated.id,
      taskId: updated.assignedTaskId,
      type: 'agent:updated',
      payload: {
        worktreeId,
        fromWorkingDirectory: agent.workingDirectory,
        workingDirectory: worktreeDirectory,
      },
    })
    this.logger.info('agent:worktree-assigned', {
      agentId: updated.id,
      workflowId: updated.workflowId,
      worktreeId,
      workingDirectory: worktreeDirectory,
    })
    return updated
  }

  async runCommand(
    agentId: string,
    command: StructuredCommand,
    options: RunCommandOptions = {}
  ): Promise<ExecutionJobView> {
    if (!this.executionService || !this.commandPolicy) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Command execution is not configured for this runtime.', { agentId })
    }

    const agent = this.registry.require(agentId)
    const tool = options.tool ?? 'execute_command'
    try {
      const authorization = this.commandPolicy.authorize(agent, command, {
        tool,
        ...(options.approvalId ? { approvalId: options.approvalId } : {}),
        ...(agent.worktreeId ? { worktreeId: agent.worktreeId } : {}),
      })
      const approvalId = options.approvalId ?? authorization.approval?.id
      const request: StartExecutionRequest = {
        workflowId: agent.workflowId,
        taskId: agent.assignedTaskId,
        agentId: agent.id,
        worktreeId: agent.worktreeId,
        kind: tool === 'run_tests' ? 'test' : 'command',
        command: authorization.command,
        tool,
        timeoutMs: options.timeoutMs ?? agent.executionLimits.timeoutMs,
        ...(approvalId ? { approvalId } : {}),
      }
      // A queued or running command can outlast the stale-agent window. Keep
      // beating while it is in flight so sweepStale() cannot fail a healthy
      // agent mid-execution.
      const heartbeatIntervalMs = Math.max(1_000, Math.floor(this.heartbeatTimeoutMs / 2))
      this.heartbeat(agentId)
      const heartbeatTimer = setInterval(() => {
        try {
          this.heartbeat(agentId)
        } catch (error) {
          this.logger.warn('agent:heartbeat-failed', {
            agentId,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }, heartbeatIntervalMs)
      heartbeatTimer.unref?.()
      try {
        const job = await this.executionService.execute(request)
        try {
          this.heartbeat(agentId)
        } catch (error) {
          // The execution already succeeded; a failed final heartbeat must not
          // turn a successful command into a rejected promise.
          this.logger.warn('agent:heartbeat-failed', {
            agentId,
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return job
      } finally {
        clearInterval(heartbeatTimer)
      }
    } catch (error) {
      // Finding 12: a command that needs human approval is NOT an agent
      // failure. Nothing ran; the agent waits for the decision and the tool
      // call returns a structured "approval pending" result. CommandPolicy
      // and the approval hash binding are unchanged: only the exact approved
      // command (same agent, task, worktree, cwd, args) can run, once.
      const approvalId = pendingApprovalId(error)
      if (approvalId) {
        this.markAwaitingApproval(agentId, approvalId)
        throw error
      }
      const current = this.registry.get(agentId)
      if (current && current.status !== 'failed' && current.status !== 'terminated') {
        try {
          this.fail(agentId, error instanceof Error ? error.message : String(error))
        } catch {
          // A transition conflict must not mask the original authorization/execution error.
        }
      }
      const notice: CommandFailedNotice = {
        agentId,
        code: error instanceof ForgeErrorImpl ? error.code : 'INTERNAL',
        message: error instanceof Error ? error.message : String(error),
      }
      for (const listener of [...this.commandFailureListeners]) {
        try {
          listener(notice)
        } catch {
          // Observers never affect the command path.
        }
      }
      throw error
    }
  }

  private markAwaitingApproval(agentId: string, approvalId: string): void {
    const current = this.registry.get(agentId)
    if (!current || current.status === 'failed' || current.status === 'terminated' || current.status === 'completed') return
    try {
      if (current.status === 'running') this.transition(agentId, 'waiting', `Awaiting approval ${approvalId}.`)
    } catch {
      // A transition conflict must not mask the approval result.
    }
    const notice: ApprovalRequiredNotice = {
      agentId,
      workflowId: current.workflowId,
      taskId: current.assignedTaskId,
      approvalId,
    }
    for (const listener of [...this.approvalListeners]) {
      try {
        listener(notice)
      } catch {
        // Observers never affect the command path.
      }
    }
  }

  cancelExecution(executionId: string): void {
    if (!this.executionService) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Command execution is not configured for this runtime.', { executionId })
    }
    this.executionService.cancel(executionId)
  }

  private recursionDepth(parentAgentId?: string): number {
    let depth = 0
    let cursor = parentAgentId
    const visited = new Set<string>()
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      depth += 1
      cursor = this.parentByAgent.get(cursor)
    }
    return depth
  }

  private eventTypeFor(status: AgentStatus): 'agent:started' | 'agent:updated' | 'agent:completed' | 'agent:failed' {
    if (status === 'running') return 'agent:started'
    if (status === 'completed') return 'agent:completed'
    if (status === 'failed') return 'agent:failed'
    return 'agent:updated'
  }
}
