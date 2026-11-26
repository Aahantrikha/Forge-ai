import type { WorkflowStatus } from './workflow'

/**
 * Explicit workflow lifecycle (ARCHITECTURE §6.1). Terminal states have no
 * outgoing edges. `awaiting_approval -> executing` is legal in the table but is
 * only reachable through WorkflowStateMachine.startExecution, which additionally
 * requires an approved plan (plan approval alone never starts execution).
 * Completion is only reachable after merge approval.
 */
export const WORKFLOW_STATUS_TRANSITIONS: Record<WorkflowStatus, readonly WorkflowStatus[]> = {
  planning: ['awaiting_approval', 'failed', 'cancelled'],
  awaiting_approval: ['planning', 'executing', 'failed', 'cancelled'],
  executing: ['paused', 'blocked', 'integration_review', 'failed', 'cancelled'],
  paused: ['executing', 'failed', 'cancelled'],
  blocked: ['executing', 'paused', 'failed', 'cancelled'],
  integration_review: ['executing', 'awaiting_merge_approval', 'failed', 'cancelled'],
  awaiting_merge_approval: ['integration_review', 'completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
}

export const TERMINAL_WORKFLOW_STATUSES: readonly WorkflowStatus[] = ['completed', 'failed', 'cancelled']

export function canTransitionWorkflowStatus(from: WorkflowStatus, to: WorkflowStatus): boolean {
  return WORKFLOW_STATUS_TRANSITIONS[from].includes(to)
}

export function isTerminalWorkflowStatus(status: WorkflowStatus): boolean {
  return TERMINAL_WORKFLOW_STATUSES.includes(status)
}
