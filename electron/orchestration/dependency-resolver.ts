/** Minimal task-graph contract needed for dependency validation. */
export interface DependencyTaskRef {
  id: string
  workflowId?: string | null
  dependencies: readonly string[]
}

export interface DependencyValidationResult {
  valid: boolean
  issues: string[]
}

function byId(a: DependencyTaskRef, b: DependencyTaskRef): number {
  return a.id.localeCompare(b.id)
}

/**
 * Pure, deterministic validation of a task dependency graph. It checks graph
 * integrity only; it does not schedule, dispatch, or mutate tasks.
 */
export function validateTaskDependencies(
  tasks: readonly DependencyTaskRef[],
  expectedWorkflowId?: string
): DependencyValidationResult {
  const issues = new Set<string>()
  const sorted = [...tasks].sort(byId)
  const byTaskId = new Map<string, DependencyTaskRef>()

  for (const task of sorted) {
    if (byTaskId.has(task.id)) issues.add(`Duplicate task id "${task.id}".`)
    else byTaskId.set(task.id, task)
  }

  for (const task of sorted) {
    if (expectedWorkflowId && task.workflowId && task.workflowId !== expectedWorkflowId) {
      issues.add(`Task "${task.id}" belongs to workflow "${task.workflowId}", not "${expectedWorkflowId}".`)
    }

    const seen = new Set<string>()
    for (const dependency of [...task.dependencies].sort()) {
      if (seen.has(dependency)) {
        issues.add(`Task "${task.id}" lists dependency "${dependency}" more than once.`)
        continue
      }
      seen.add(dependency)

      if (dependency === task.id) {
        issues.add(`Task "${task.id}" depends on itself.`)
        continue
      }

      const target = byTaskId.get(dependency)
      if (!target) {
        issues.add(`Task "${task.id}" depends on missing task "${dependency}".`)
        continue
      }
      if (target.workflowId && task.workflowId && target.workflowId !== task.workflowId) {
        issues.add(`Task "${task.id}" depends on cross-workflow task "${dependency}".`)
      }
    }
  }

  const indegree = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  for (const node of byTaskId.keys()) {
    indegree.set(node, 0)
    outgoing.set(node, [])
  }
  for (const task of byTaskId.values()) {
    for (const dependency of new Set(task.dependencies)) {
      if (!byTaskId.has(dependency) || dependency === task.id) continue
      outgoing.get(dependency)!.push(task.id)
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
    }
  }

  const ready = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id).sort()
  const visited: string[] = []
  while (ready.length) {
    const id = ready.shift()!
    visited.push(id)
    for (const next of (outgoing.get(id) ?? []).sort()) {
      const degree = (indegree.get(next) ?? 0) - 1
      indegree.set(next, degree)
      if (degree === 0) {
        ready.push(next)
        ready.sort()
      }
    }
  }
  if (visited.length !== byTaskId.size) {
    const cycleNodes = [...byTaskId.keys()].filter((id) => !visited.includes(id)).sort()
    issues.add(`Dependency cycle detected among: ${cycleNodes.join(', ')}.`)
  }

  return { valid: issues.size === 0, issues: [...issues].sort() }
}
