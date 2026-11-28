import {
  AgentRoleSchema,
  ExecutionLimitsSchema,
  isActiveDispatchState,
  ModelConfigSchema,
  newId,
  SpawnAgentRequestSchema,
  ToolNameSchema,
  type Agent,
  type ExecutionLimits,
  type SpawnAgentRequest,
  type ToolName,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { StructuredLogger } from '../observability/logger'
import type { Repositories } from '../persistence/repositories'
import type { ModelGateway } from '../models/model-gateway'
import { buildSystemInstructions, resolveRoleProfile } from './agent-prompts/roles'

export interface SpawnAgentResult {
  agent: Agent
  modelSessionId: string
}

/**
 * Trusted, main-process-only spawn of the running agent instance for ONE
 * dispatch attempt (task E2). Every capability comes from the caller (the
 * AgentTaskExecutor, which derives it from the assignment's immutable
 * profile snapshot); nothing is taken from a role template or the renderer.
 */
export interface SpawnTaskAgentInput {
  workflowId: string
  taskId: string
  attemptId: string
  role: string
  systemInstructions: string
  modelConfig: { providerId: string; modelId: string }
  availableTools: ToolName[]
  writableOwnership: string[]
  workingDirectory: string
  executionLimits: ExecutionLimits
}

const TERMINAL_AGENT_STATUSES = new Set(['completed', 'failed', 'terminated'])

export class AgentFactory {
  constructor(
    private readonly repositories: Repositories,
    private readonly gateway: ModelGateway,
    private readonly events: TypedEventBus,
    private readonly logger: StructuredLogger
  ) {}

  async spawn(input: SpawnAgentRequest): Promise<SpawnAgentResult> {
    const request = SpawnAgentRequestSchema.parse(input)
    if (request.taskId) {
      const task = this.repositories.tasks.getById(request.taskId)
      if (!task) {
        throw new ForgeErrorImpl('NOT_FOUND', `Task "${request.taskId}" does not exist.`, { taskId: request.taskId })
      }
      if (task.workflowId !== request.workflowId) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Task does not belong to the requested workflow.', {
          taskId: request.taskId,
          workflowId: request.workflowId,
        })
      }
      if (task.status !== 'pending' && task.status !== 'ready') {
        throw new ForgeErrorImpl('CONFLICT', `Task cannot be bound from status "${task.status}".`, {
          taskId: task.id,
          status: task.status,
        })
      }
      const assignedAgentId =
        task.assignedAgentId ??
        this.repositories.agents.listAll().find((agent) => agent.assignedTaskId === task.id)?.id
      if (assignedAgentId) {
        throw new ForgeErrorImpl('CONFLICT', 'Task is already assigned to an agent.', {
          taskId: task.id,
          agentId: assignedAgentId,
        })
      }
      if (task.attemptCount >= task.maxAttempts) {
        throw new ForgeErrorImpl('CONFLICT', 'Task has exhausted its attempt budget.', {
          taskId: task.id,
          attemptCount: task.attemptCount,
          maxAttempts: task.maxAttempts,
        })
      }
    }
    const profile = resolveRoleProfile(request.role, request.dynamicProfile)
    const modelConfig = request.modelConfig
      ? ModelConfigSchema.parse(request.modelConfig)
      : profile.defaultModelConfig
    const executionLimits = { ...profile.executionLimits, ...request.executionLimits }
    const roots = profile.filesystemPermissions.roots.length
      ? profile.filesystemPermissions.roots
      : [request.workingDirectory]
    const id = newId()

    this.repositories.agents.create({
      id,
      workflowId: request.workflowId,
      role: profile.role,
      systemInstructions: buildSystemInstructions(profile, request.objective),
      modelConfig,
      availableTools: profile.allowedTools,
      filesystemPermissions: {
        roots,
        writableOwnership: profile.filesystemPermissions.writableOwnership,
      },
      workingDirectory: request.workingDirectory,
      assignedTaskId: request.taskId ?? null,
      executionLimits,
    })

    let modelSessionId: string
    try {
      const session = await this.gateway.createSession({
        providerId: modelConfig.providerId,
        workspacePath: request.workingDirectory,
        modelId: modelConfig.modelId,
        // Platform ceiling, independent of the role profile or any user instructions.
        executionProfile: 'worker',
        workflowId: request.workflowId,
        agentId: id,
        taskId: request.taskId,
      })
      modelSessionId = session.id
    } catch (error) {
      this.repositories.agents.delete(id)
      throw error
    }

    const updated = this.repositories.agents.update(id, { modelSessionId })
    if (!updated) {
      throw new ForgeErrorImpl('INTERNAL', 'Agent record disappeared after session creation.', { agentId: id })
    }

    this.events.emit({
      workflowId: updated.workflowId,
      agentId: updated.id,
      taskId: request.taskId ?? null,
      type: 'agent:created',
      payload: {
        role: updated.role,
        providerId: modelConfig.providerId,
        modelId: modelConfig.modelId,
        modelSessionId,
      },
    })
    this.logger.info('agent:created', {
      agentId: updated.id,
      workflowId: updated.workflowId,
      role: updated.role,
    })

    return { agent: updated, modelSessionId }
  }

  /**
   * Creates a NEW agent instance and a NEW worker model session for one
   * running dispatch attempt. A retry therefore never resumes an earlier
   * attempt's agent or session (security R-1/N-1: a stopped session stays
   * stopped). Refuses unless the attempt is `running` for this task, the task
   * is `running`, and no other live agent is bound to the task.
   */
  async spawnTaskAgent(input: SpawnTaskAgentInput): Promise<SpawnAgentResult> {
    const role = AgentRoleSchema.parse(input.role)
    const modelConfig = ModelConfigSchema.parse(input.modelConfig)
    const executionLimits = ExecutionLimitsSchema.parse(input.executionLimits)
    const availableTools = input.availableTools.map((tool) => ToolNameSchema.parse(tool))
    if (typeof input.systemInstructions !== 'string' || input.systemInstructions.trim().length === 0) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Task agent requires system instructions.')
    }

    const task = this.repositories.tasks.getById(input.taskId)
    if (!task) throw new ForgeErrorImpl('NOT_FOUND', `Task "${input.taskId}" does not exist.`, { taskId: input.taskId })
    if (task.workflowId !== input.workflowId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Task does not belong to the requested workflow.', {
        taskId: task.id,
        workflowId: input.workflowId,
      })
    }
    if (task.status !== 'running') {
      throw new ForgeErrorImpl('CONFLICT', `Task cannot be executed from status "${task.status}".`, {
        taskId: task.id,
        status: task.status,
      })
    }
    const attempt = this.repositories.dispatch.getById(input.attemptId)
    if (!attempt || attempt.taskId !== task.id || attempt.state !== 'running') {
      throw new ForgeErrorImpl('CONFLICT', 'Dispatch attempt is not running for this task.', {
        taskId: task.id,
        attemptId: input.attemptId,
        state: attempt?.state ?? null,
      })
    }
    // M-1: a non-terminal agent bound to this task whose dispatch attempt is
    // not active (crash-orphaned, or never linked) is stale: it can never act
    // again, so it is failed instead of blocking (and burning) every retry.
    // Only an agent of an ACTIVE attempt is a real conflict (non-retryable).
    for (const agent of this.repositories.agents.listAll()) {
      if (agent.assignedTaskId !== task.id || TERMINAL_AGENT_STATUSES.has(agent.status)) continue
      const owner = this.repositories.dispatch.getByAgentId(agent.id)
      if (owner && isActiveDispatchState(owner.state)) {
        throw new ForgeErrorImpl('CONFLICT', 'Task already has a live agent instance.', {
          taskId: task.id,
          agentId: agent.id,
          liveAgentAttemptId: owner.id,
          liveAgentAttemptActive: true,
        })
      }
      this.failStaleAgent(agent, 'stale: its dispatch attempt is no longer active')
    }

    const id = newId()
    this.repositories.agents.create({
      id,
      workflowId: task.workflowId,
      role,
      systemInstructions: input.systemInstructions,
      modelConfig,
      availableTools,
      filesystemPermissions: {
        roots: [input.workingDirectory],
        writableOwnership: [...input.writableOwnership],
      },
      workingDirectory: input.workingDirectory,
      assignedTaskId: task.id,
      executionLimits,
    })

    let modelSessionId: string
    try {
      const session = await this.gateway.createSession({
        providerId: modelConfig.providerId,
        workspacePath: input.workingDirectory,
        modelId: modelConfig.modelId,
        title: `Forge task ${task.id} attempt ${attempt.attempt}`,
        // Platform ceiling; the profile snapshot can only narrow it.
        executionProfile: 'worker',
        workflowId: task.workflowId,
        agentId: id,
        taskId: task.id,
      })
      modelSessionId = session.id
    } catch (error) {
      this.repositories.agents.delete(id)
      throw error
    }

    const updated = this.repositories.agents.update(id, { modelSessionId })
    if (!updated) {
      throw new ForgeErrorImpl('INTERNAL', 'Agent record disappeared after session creation.', { agentId: id })
    }
    this.events.emit({
      workflowId: updated.workflowId,
      agentId: updated.id,
      taskId: task.id,
      type: 'agent:created',
      payload: {
        role: updated.role,
        providerId: modelConfig.providerId,
        modelId: modelConfig.modelId,
        modelSessionId,
        attemptId: attempt.id,
        attempt: attempt.attempt,
        assignmentId: attempt.assignmentId,
        profileId: attempt.profileId,
        profileVersion: attempt.profileVersion,
      },
    })
    this.logger.info('agent:created', {
      agentId: updated.id,
      workflowId: updated.workflowId,
      taskId: task.id,
      attemptId: attempt.id,
      role: updated.role,
      modelId: modelConfig.modelId,
    })
    return { agent: updated, modelSessionId }
  }

  /**
   * Fails an agent that can no longer act (its attempt / process is gone).
   * Written to the record directly: no live runtime owns it.
   */
  failStaleAgent(agent: Agent, reason: string): Agent | null {
    const updated = this.repositories.agents.update(agent.id, {
      status: 'failed',
      failureReason: reason,
      completedAt: Date.now(),
    })
    if (!updated) return null
    this.events.emit({
      workflowId: updated.workflowId,
      agentId: updated.id,
      taskId: updated.assignedTaskId,
      type: 'agent:failed',
      payload: { from: agent.status, to: 'failed', reason },
    })
    this.logger.warn('agent:stale-failed', { agentId: updated.id, taskId: updated.assignedTaskId, reason })
    return updated
  }
}
