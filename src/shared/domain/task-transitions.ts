import type { TaskStatus } from './task'

/**
 * Explicit lifecycle for task state. A late non-retryable attempt failure can invalidate completion.
 * `running -> review` is the normal exit of a successful execution attempt: an
 * agent's self-reported success is never completion; a separate verification
 * step moves `review -> completed` (there is no `running -> completed`).
 * `failed -> ready` is the bounded-retry edge; `ready -> failed` revokes a
 * scheduled retry when a non-retryable failure (e.g. a security violation
 * reported during teardown) surfaces after the retry decision.
 */
export const TASK_STATUS_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ['ready', 'blocked', 'cancelled'],
  ready: ['assigned', 'running', 'blocked', 'failed', 'cancelled'],
  assigned: ['running', 'blocked', 'cancelled'],
  running: ['awaiting_approval', 'blocked', 'review', 'failed', 'cancelled'],
  awaiting_approval: ['running', 'blocked', 'failed', 'cancelled'],
  blocked: ['ready', 'cancelled'],
  review: ['completed', 'failed', 'cancelled'],
  completed: ['failed'],
  failed: ['ready'],
  cancelled: [],
}

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['completed', 'cancelled']

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_STATUS_TRANSITIONS[from].includes(to)
}
