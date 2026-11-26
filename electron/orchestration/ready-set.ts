import type { TaskStatus } from '../../src/shared/domain'

/** failureReason prefix marking a task blocked by its dependencies (and thus auto-unblockable). */
export const DEPENDENCY_BLOCK_PREFIX = 'dependency:'

export interface ReadySetTask {
  id: string
  status: TaskStatus
  dependencies: readonly string[]
  priority: number
  createdAt: number
  failureReason?: string | null
}

export interface ReadySetBlock {
  taskId: string
  from: TaskStatus
  reason: string
}

export interface ReadySetPromotion {
  taskId: string
  from: TaskStatus
}

export interface ReadySetResult<T extends ReadySetTask> {
  /** pending / dependency-blocked tasks whose dependencies all completed. */
  promote: ReadySetPromotion[]
  /** tasks that can never become ready while a dependency is failed/cancelled/missing. */
  block: ReadySetBlock[]
  /** dispatch candidates (ready | assigned, deps completed) in deterministic order. */
  ready: T[]
}

/** priority desc, then createdAt asc, then id asc. */
export function compareDispatchOrder(a: ReadySetTask, b: ReadySetTask): number {
  if (a.priority !== b.priority) return b.priority - a.priority
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

type DependencyVerdict = { kind: 'satisfied' } | { kind: 'waiting' } | { kind: 'broken'; reason: string }

function evaluate(task: ReadySetTask, byId: Map<string, ReadySetTask>): DependencyVerdict {
  let waiting = false
  for (const dependencyId of [...task.dependencies].sort()) {
    const dependency = byId.get(dependencyId)
    if (!dependency) return { kind: 'broken', reason: `${DEPENDENCY_BLOCK_PREFIX}${dependencyId} is missing` }
    if (dependency.status === 'failed' || dependency.status === 'cancelled') {
      return { kind: 'broken', reason: `${DEPENDENCY_BLOCK_PREFIX}${dependencyId} is ${dependency.status}` }
    }
    if (dependency.status !== 'completed') waiting = true
  }
  return waiting ? { kind: 'waiting' } : { kind: 'satisfied' }
}

function isDependencyBlocked(task: ReadySetTask): boolean {
  return task.status === 'blocked' && (task.failureReason ?? '').startsWith(DEPENDENCY_BLOCK_PREFIX)
}

/**
 * Pure dependency-aware ready-set computation. Never dispatches and never
 * mutates; the caller applies `promote` / `block` through guarded transitions.
 * Blocked tasks are only auto-unblocked when they were blocked by dependencies.
 * Transitive propagation happens over successive ticks (a newly blocked task
 * is not `failed`/`cancelled`, so its dependents keep waiting, never run).
 */
export function computeReadySet<T extends ReadySetTask>(tasks: readonly T[]): ReadySetResult<T> {
  const byId = new Map<string, ReadySetTask>(tasks.map((task) => [task.id, task]))
  const promote: ReadySetPromotion[] = []
  const block: ReadySetBlock[] = []
  const ready: T[] = []
  const ordered = [...tasks].sort(compareDispatchOrder)

  for (const task of ordered) {
    const verdict = evaluate(task, byId)
    switch (task.status) {
      case 'pending':
        if (verdict.kind === 'satisfied') promote.push({ taskId: task.id, from: 'pending' })
        else if (verdict.kind === 'broken') block.push({ taskId: task.id, from: 'pending', reason: verdict.reason })
        break
      case 'blocked':
        if (isDependencyBlocked(task) && verdict.kind === 'satisfied') {
          promote.push({ taskId: task.id, from: 'blocked' })
        }
        break
      case 'ready':
      case 'assigned':
        if (verdict.kind === 'satisfied') ready.push(task)
        else if (verdict.kind === 'broken') block.push({ taskId: task.id, from: task.status, reason: verdict.reason })
        break
      default:
        break
    }
  }

  // Promoted tasks become candidates in the same pass (same deterministic order).
  const promotedIds = new Set(promote.map((entry) => entry.taskId))
  const candidates = ordered.filter((task) => promotedIds.has(task.id) || ready.includes(task))
  return { promote, block, ready: candidates }
}
