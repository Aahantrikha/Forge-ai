import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import { FORGE_VERIFIER_AGENT } from '../security/approval-service'

/** Legacy renderer mutations are restricted to ad hoc agents without a task or verifier binding. */
export function assertRendererAgentAccess(agents: Pick<Repositories['agents'], 'getById'>, agentId: string): void {
  const agent = agents.getById(agentId)
  if (agent && (agent.assignedTaskId !== null || agent.role === FORGE_VERIFIER_AGENT.role)) {
    throw new ForgeErrorImpl('PERMISSION_DENIED', 'This agent can only be controlled by the Forge pipeline.', { agentId })
  }
}
