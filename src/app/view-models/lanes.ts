import type { TaskStatus } from '../../shared/domain'

/** Execution board lanes, in display order. */
export const BOARD_LANES = [
  'pending',
  'ready',
  'running',
  'awaiting_approval',
  'review',
  'blocked',
  'completed',
  'failed',
  'cancelled',
] as const

export type BoardLane = (typeof BOARD_LANES)[number]

export const LANE_LABELS: Record<BoardLane, string> = {
  pending: 'Pending',
  ready: 'Ready',
  running: 'Running',
  awaiting_approval: 'Awaiting approval',
  review: 'Review',
  blocked: 'Blocked',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

/**
 * `assigned` (an agent was bound but has not started) is shown in the Running
 * lane: the task holds an agent slot. Unknown statuses fall back to Pending so
 * nothing disappears from the board.
 */
export function laneForStatus(status: TaskStatus | string | null | undefined): BoardLane {
  if (status === 'assigned') return 'running'
  if (status && (BOARD_LANES as readonly string[]).includes(status)) return status as BoardLane
  return 'pending'
}

export interface LaneTask {
  id: string
  status: TaskStatus | string | null
  priority?: number
}

/** Groups tasks into every lane (empty lanes present), ordered by priority desc then id. */
export function groupTasksByLane<T extends LaneTask>(tasks: readonly T[]): Record<BoardLane, T[]> {
  const lanes = Object.fromEntries(BOARD_LANES.map((lane) => [lane, [] as T[]])) as Record<BoardLane, T[]>
  for (const task of tasks) lanes[laneForStatus(task.status)].push(task)
  for (const lane of BOARD_LANES) {
    lanes[lane].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id))
  }
  return lanes
}

export const TERMINAL_TASK_STATUSES: readonly string[] = ['completed', 'failed', 'cancelled']

export function isRetryable(status: TaskStatus | string | null | undefined): boolean {
  return status === 'failed'
}
