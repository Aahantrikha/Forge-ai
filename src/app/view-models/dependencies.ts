export interface DependencyNode {
  id: string
  dependencies: readonly string[]
}

export interface DependencyLevels {
  /** levels[0] has no (known) prerequisites; each later level depends only on earlier ones. */
  levels: string[][]
  /** Tasks on, or downstream of, a dependency cycle (never schedulable). */
  cyclic: string[]
  /** Dependencies that reference a task id not present in the plan. */
  missing: Array<{ taskId: string; dependsOn: string }>
}

/**
 * Layered topological ordering (Kahn). Ids inside a level are sorted for a
 * stable display. Self-dependencies count as cycles.
 */
export function computeDependencyLevels(nodes: readonly DependencyNode[]): DependencyLevels {
  const ids = new Set(nodes.map((node) => node.id))
  const missing: DependencyLevels['missing'] = []
  const prereqs = new Map<string, Set<string>>()
  const dependents = new Map<string, string[]>()
  for (const node of nodes) {
    const known = new Set<string>()
    for (const dep of node.dependencies) {
      if (!ids.has(dep)) {
        missing.push({ taskId: node.id, dependsOn: dep })
        continue
      }
      known.add(dep)
    }
    prereqs.set(node.id, known)
    for (const dep of known) dependents.set(dep, [...(dependents.get(dep) ?? []), node.id])
  }

  const remaining = new Map<string, number>()
  for (const [id, deps] of prereqs) remaining.set(id, deps.size)

  const levels: string[][] = []
  let frontier = [...remaining].filter(([, count]) => count === 0).map(([id]) => id)
  const placed = new Set<string>()
  while (frontier.length > 0) {
    frontier.sort((a, b) => a.localeCompare(b))
    levels.push(frontier)
    const next: string[] = []
    for (const id of frontier) {
      placed.add(id)
      for (const child of dependents.get(id) ?? []) {
        const count = (remaining.get(child) ?? 0) - 1
        remaining.set(child, count)
        if (count === 0) next.push(child)
      }
    }
    frontier = next
  }

  const cyclic = nodes.map((node) => node.id).filter((id) => !placed.has(id)).sort((a, b) => a.localeCompare(b))
  return { levels, cyclic, missing }
}

/** Reverse map: task id -> ids of tasks that depend on it. */
export function dependentsOf(nodes: readonly DependencyNode[]): Map<string, string[]> {
  const result = new Map<string, string[]>()
  for (const node of nodes) {
    for (const dep of node.dependencies) result.set(dep, [...(result.get(dep) ?? []), node.id])
  }
  return result
}
