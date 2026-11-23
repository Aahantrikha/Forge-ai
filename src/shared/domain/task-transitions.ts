import type { TaskStatus } from './task'

/** Explicit lifecycle for M5 task state. Terminal states have no outgoing edges. */
export const TASK_STATUS_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ['ready', 'blocked', 'cancelled'],
  ready: ['assigned', 'running', 'blocked', 'cancelled'],
  assigned: ['running', 'blocked', 'cancelled'],
  running: ['awaiting_approval', 'blocked', 'completed', 'failed', 'cancelled'],
  awaiting_approval: ['running', 'blocked', 'failed', 'cancelled'],
  blocked: ['ready', 'cancelled'],
  review: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: ['ready'],
  cancelled: [],
}

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_STATUS_TRANSITIONS[from].includes(to)
}
