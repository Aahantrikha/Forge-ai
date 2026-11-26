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
  /** tasks that can never become ready (a dependency, at any depth, is failed/cancelled/missing). */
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

export function isDependencyBlocked(task: Pick<ReadySetTask, 'status' | 'failureReason'>): boolean {
  return task.status === 'blocked' && (task.failureReason ?? '').startsWith(DEPENDENCY_BLOCK_PREFIX)
}

/** Statuses whose dependents are evaluated by reachability (they have not started). */
const NOT_STARTED = new Set<TaskStatus>(['pending', 'ready', 'assigned'])

/**
 * Transitive reachability of permanent dependency failure. Returns, for every
 * task that can never run because some dependency at any depth is failed,
 * cancelled or missing, the reason naming its DIRECT broken dependency.
 *
 * - failed / cancelled tasks are roots (they doom their dependents);
 * - a not-started or dependency-blocked task is doomed iff a dependency is
 *   missing or doomed (recomputed from the graph, not from its status, so a
 *   manual retry of the root un-dooms the chain);
 * - running / review / completed / awaiting_approval / otherwise-blocked
 *   tasks are never doomed by their dependencies.
 * Cycles (rejected by plan validation) are treated as not doomed.
 */
export function computeDoomed(
  tasks: readonly ReadySetTask[],
  options: { isExhausted?: (task: ReadySetTask) => boolean } = {}
): Map<string, string> {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const memo = new Map<string, boolean>()
  const reasons = new Map<string, string>()
  const visiting = new Set<string>()

  /** ready/assigned tasks that have used up their attempts can never run again. */
  const exhausted = (task: ReadySetTask) =>
    (task.status === 'ready' || task.status === 'assigned') && Boolean(options.isExhausted?.(task))
  const rootStatus = (task: ReadySetTask) => (exhausted(task) ? 'exhausted' : task.status)
  const isRoot = (task: ReadySetTask) => task.status === 'failed' || task.status === 'cancelled' || exhausted(task)

  const doomed = (id: string): boolean => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    const task = byId.get(id)
    if (!task) return true // missing
    if (isRoot(task)) return true
    if (!NOT_STARTED.has(task.status) && !isDependencyBlocked(task)) {
      memo.set(id, false)
      return false
    }
    if (visiting.has(id)) return false
    visiting.add(id)
    let result = false
    for (const dependencyId of [...task.dependencies].sort()) {
      const dependency = byId.get(dependencyId)
      if (!dependency) {
        reasons.set(id, `${DEPENDENCY_BLOCK_PREFIX}${dependencyId} is missing`)
        result = true
        break
      }
      if (isRoot(dependency)) {
        reasons.set(id, `${DEPENDENCY_BLOCK_PREFIX}${dependencyId} is ${rootStatus(dependency)}`)
        result = true
        break
      }
      if (doomed(dependencyId)) {
        reasons.set(id, `${DEPENDENCY_BLOCK_PREFIX}${dependencyId} is blocked (${reasons.get(dependencyId) ?? 'dependency failure'})`)
        result = true
        break
      }
    }
    visiting.delete(id)
    memo.set(id, result)
    return result
  }

  for (const task of tasks) {
    if (isRoot(task)) {
      if (exhausted(task)) reasons.set(task.id, `${task.id} has exhausted its attempts`)
      continue
    }
    doomed(task.id)
  }
  for (const [id, value] of memo) if (!value) reasons.delete(id)
  return reasons
}

function allDependenciesCompleted(task: ReadySetTask, byId: Map<string, ReadySetTask>): boolean {
  return task.dependencies.every((dependencyId) => byId.get(dependencyId)?.status === 'completed')
}

/**
 * Pure dependency-aware ready-set computation. Never dispatches and never
 * mutates; the caller applies `promote` / `block` through guarded transitions.
 * Blocking propagates transitively within one evaluation (a grandchild of a
 * failed task is blocked in the same pass). Blocked tasks are only
 * auto-unblocked when they were blocked by dependencies.
 */
export function computeReadySet<T extends ReadySetTask>(tasks: readonly T[]): ReadySetResult<T> {
  const byId = new Map<string, ReadySetTask>(tasks.map((task) => [task.id, task]))
  const doomed = computeDoomed(tasks)
  const promote: ReadySetPromotion[] = []
  const block: ReadySetBlock[] = []
  const ready: T[] = []
  const ordered = [...tasks].sort(compareDispatchOrder)

  for (const task of ordered) {
    const reason = doomed.get(task.id)
    const satisfied = allDependenciesCompleted(task, byId)
    switch (task.status) {
      case 'pending':
        if (reason) block.push({ taskId: task.id, from: 'pending', reason })
        else if (satisfied) promote.push({ taskId: task.id, from: 'pending' })
        break
      case 'blocked':
        if (isDependencyBlocked(task) && !reason && satisfied) promote.push({ taskId: task.id, from: 'blocked' })
        break
      case 'ready':
      case 'assigned':
        if (reason) block.push({ taskId: task.id, from: task.status, reason })
        else if (satisfied) ready.push(task)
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
