import type { RendererSpawnAgentRequest, SpawnAgentRequest } from '../../src/shared/domain'
import { RendererSpawnAgentRequestSchema } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { resolveRoleProfile } from '../agents/agent-prompts/roles'
import type { Repositories } from '../persistence/repositories'
import { PathGuard, PathGuardError } from '../security/path-guard'

/** Main-process ceilings; renderer values are never used to relax them. */
const HARD_EXECUTION_LIMITS = {
  timeoutMs: 3_600_000,
  tokenBudget: 1_000_000,
  maxRetries: 5,
  maxRecursionDepth: 2,
} as const

function clamp(value: number, maximum: number): number {
  return Math.min(Math.max(0, value), maximum)
}

/**
 * Rebuilds a renderer "spawn intent" into a trusted request using only
 * persisted workflow/project state and built-in role profiles.
 */
export class TrustedSpawnRequestBuilder {
  constructor(private readonly repositories: Repositories) {}

  build(intent: RendererSpawnAgentRequest): SpawnAgentRequest {
    const request = RendererSpawnAgentRequestSchema.parse(intent)
    const workflow = this.repositories.workflows.getById(request.workflowId)
    if (!workflow) {
      throw new ForgeErrorImpl('NOT_FOUND', `Workflow "${request.workflowId}" does not exist.`, {
        workflowId: request.workflowId,
      })
    }
    const project = this.repositories.projects.getById(workflow.projectId)
    if (!project) {
      throw new ForgeErrorImpl('NOT_FOUND', `Project "${workflow.projectId}" does not exist.`, {
        projectId: workflow.projectId,
      })
    }

    let workingDirectory: string
    try {
      workingDirectory = new PathGuard(project.path).resolve(project.path)
    } catch (error) {
      if (error instanceof PathGuardError) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Workflow project root is not a safe directory.', {
          reason: error.code,
          projectId: project.id,
        })
      }
      throw error
    }

    const profile = resolveRoleProfile(request.role)
    const limits = profile.executionLimits
    return {
      workflowId: workflow.id,
      role: profile.role,
      objective: request.objective,
      workingDirectory,
      executionLimits: {
        timeoutMs: clamp(limits.timeoutMs, HARD_EXECUTION_LIMITS.timeoutMs),
        tokenBudget: clamp(limits.tokenBudget, HARD_EXECUTION_LIMITS.tokenBudget),
        maxRetries: clamp(limits.maxRetries, HARD_EXECUTION_LIMITS.maxRetries),
        maxRecursionDepth: clamp(limits.maxRecursionDepth, HARD_EXECUTION_LIMITS.maxRecursionDepth),
      },
    }
  }

  /** Internal-only task binding. It is never called with renderer-supplied task ids. */
  buildWithTask(intent: RendererSpawnAgentRequest, taskId: string): SpawnAgentRequest {
    const request = this.build(intent)
    const task = this.repositories.tasks.getById(taskId)
    if (!task) {
      throw new ForgeErrorImpl('NOT_FOUND', `Task "${taskId}" does not exist.`, { taskId })
    }
    if (task.workflowId !== request.workflowId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Task does not belong to the requested workflow.', {
        taskId,
        workflowId: request.workflowId,
      })
    }
    if (task.status !== 'pending' && task.status !== 'ready') {
      throw new ForgeErrorImpl('CONFLICT', `Task cannot be bound from status "${task.status}".`, {
        taskId,
        status: task.status,
      })
    }
    const assignedAgentId =
      task.assignedAgentId ?? this.repositories.agents.listAll().find((agent) => agent.assignedTaskId === task.id)?.id
    if (assignedAgentId) {
      throw new ForgeErrorImpl('CONFLICT', 'Task is already assigned to an agent.', {
        taskId,
        agentId: assignedAgentId,
      })
    }
    if (task.attemptCount >= task.maxAttempts) {
      throw new ForgeErrorImpl('CONFLICT', 'Task has exhausted its attempt budget.', {
        taskId,
        attemptCount: task.attemptCount,
        maxAttempts: task.maxAttempts,
      })
    }
    return { ...request, taskId }
  }
}
