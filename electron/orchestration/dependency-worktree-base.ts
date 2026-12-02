import { randomUUID } from 'node:crypto'
import type { Task, VerificationRun, Workflow } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import { assertNoConfiguredMergeDrivers, COMMIT_SHA, isAncestor, resolveCommit, runGit } from '../verification/git'

interface VerifiedDependencyHead {
  task: Task
  run: VerificationRun
}

export interface DependencyContextRef {
  ref: string
  commit: string
}

export interface ResolvedTaskWorktreeBase {
  baseCommit: string
  contextRefs: DependencyContextRef[]
}

// Namespace and timestamp+UUID ownership contract: docs/architecture/git-ref-lifecycle.md.
const CONTEXT_REF_PREFIX = 'refs/forge/dependency-contexts/'
export const DEPENDENCY_CONTEXT_REF_STALE_MS = 7 * 24 * 60 * 60 * 1_000

function conflict(message: string, details: Record<string, unknown> = {}): never {
  throw new ForgeErrorImpl('CONFLICT', message, details)
}

function topologicalOrder(tasks: readonly Task[]): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const indegree = new Map(tasks.map((task) => [task.id, 0]))
  const outgoing = new Map(tasks.map((task) => [task.id, [] as string[]]))
  for (const task of tasks) {
    if (new Set(task.dependencies).size !== task.dependencies.length) {
      conflict('Task dependency list contains duplicates.', { taskId: task.id })
    }
    for (const dependencyId of new Set(task.dependencies)) {
      const dependency = byId.get(dependencyId)
      if (!dependency || dependency.workflowId !== task.workflowId) {
        conflict('Task dependency is missing or crosses workflow boundaries.', { taskId: task.id, dependencyId })
      }
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      outgoing.get(dependencyId)!.push(task.id)
    }
  }
  const ready = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id).sort()
  const ordered: Task[] = []
  while (ready.length > 0) {
    const id = ready.shift()!
    ordered.push(byId.get(id)!)
    for (const next of outgoing.get(id)!.sort()) {
      const degree = indegree.get(next)! - 1
      indegree.set(next, degree)
      if (degree === 0) {
        ready.push(next)
        ready.sort()
      }
    }
  }
  if (ordered.length !== tasks.length) conflict('Task dependency graph contains a cycle.')
  return ordered
}

async function mergeCommit(
  repoPath: string,
  current: string,
  head: string,
  taskId: string,
  contextRefs: DependencyContextRef[]
): Promise<string> {
  if (await isAncestor(repoPath, head, current)) return current
  if (await isAncestor(repoPath, current, head)) return head

  await assertNoConfiguredMergeDrivers(repoPath)
  const merged = await runGit(repoPath, ['merge-tree', '--write-tree', '--no-messages', current, head], {
    allowFailure: true,
    // Match the attributes visible in the evolving current context. The source
    // checkout may be on another branch; final integration merges use the
    // integration worktree's pinned HEAD as their attribute source.
    attributes: 'repository',
    attributeSource: current,
  })
  const tree = merged.stdout.trim().split(/\s+/)[0]
  if (merged.exitCode !== 0 || !COMMIT_SHA.test(tree)) {
    conflict('Verified task dependencies cannot be combined without conflicts.', { taskId, dependencyHead: head })
  }
  const parentDates = await runGit(repoPath, ['show', '-s', '--format=%ct', current, head])
  const dates = parentDates.stdout.trim().split(/\s+/).map(Number)
  if (dates.length !== 2 || dates.some((date) => !Number.isSafeInteger(date) || date < 0)) {
    throw new ForgeErrorImpl('INTERNAL', 'Git returned invalid dependency parent timestamps.', { taskId })
  }
  const identityDate = `@${Math.max(...dates)} +0000`
  const commit = await runGit(
    repoPath,
    ['commit-tree', tree, '-p', current, '-p', head, '-m', `Forge dependency context for ${taskId}`],
    { identity: true, identityDate }
  )
  const context = commit.stdout.trim()
  if (!COMMIT_SHA.test(context)) {
    throw new ForgeErrorImpl('INTERNAL', 'Git did not create a valid dependency context commit.', { taskId })
  }
  const ref = `${CONTEXT_REF_PREFIX}${Date.now()}-${randomUUID()}`
  await runGit(repoPath, ['update-ref', ref, context])
  contextRefs.push({ ref, commit: context })
  if ((await resolveCommit(repoPath, context)) !== context) {
    throw new ForgeErrorImpl('INTERNAL', 'Git did not retain the pinned dependency context commit.', { taskId })
  }
  return context
}

/**
 * Resolves an isolated task-worktree base containing only its verified dependency
 * ancestry. Each dependency's verification is revalidated against its own
 * dependency context; a task's recorded attempt result is never treated as
 * proof that its output passed review.
 */
async function resolveTaskWorktreeBaseCommit(
  repositories: Pick<Repositories, 'workflows' | 'tasks' | 'dispatch' | 'verification'>,
  workflow: Workflow,
  taskId: string,
  repoPath: string,
  allowedRoots?: readonly string[],
  expectedBaseCommit?: string,
  contextRefs: DependencyContextRef[] = []
): Promise<string> {
  if (workflow.baseCommit && !COMMIT_SHA.test(workflow.baseCommit)) {
    conflict('Workflow has no valid base commit.', { workflowId: workflow.id })
  }
  // Legacy workflows and lower-level execution harnesses may not persist a
  // baseCommit. Match WorktreeManager's former behavior (baseRef omitted =>
  // current repository HEAD) while pinning that resolved commit for the task.
  const discoveredBase = workflow.baseCommit ?? await resolveCommit(repoPath, 'HEAD')
  if (!discoveredBase) conflict('Workflow has no valid repository base commit.', { workflowId: workflow.id })
  const workflowBase = workflow.baseCommit ?? repositories.workflows.pinBaseCommitIfMissing(workflow.id, discoveredBase)
  if (!COMMIT_SHA.test(workflowBase)) conflict('Workflow has no valid repository base commit.', { workflowId: workflow.id })
  const tasks = repositories.tasks.listByWorkflow(workflow.id)
  if (tasks.some((task) => task.workflowId !== workflow.id)) {
    conflict('Task repository returned a task from another workflow.', { workflowId: workflow.id })
  }
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const target = byId.get(taskId)
  if (!target) throw new ForgeErrorImpl('NOT_FOUND', 'Task not found in workflow.', { workflowId: workflow.id, taskId })
  const ordered = topologicalOrder(tasks)
  const orderedIndex = new Map(ordered.map((task, index) => [task.id, index]))

  const roots = [...new Set([...(allowedRoots ?? []), workflowBase].filter((root) => root.length > 0))].sort()
  if (roots.length === 0) conflict('No valid workflow base is available for dependency resolution.', { workflowId: workflow.id })
  for (const root of roots) {
    if (!COMMIT_SHA.test(root)) conflict('Workflow dependency base commit is malformed.', { workflowId: workflow.id })
    if ((await resolveCommit(repoPath, root)) !== root) conflict('Workflow dependency base commit is missing.', { workflowId: workflow.id, baseCommit: root })
    if (!(await isAncestor(repoPath, root, workflowBase))) {
      conflict('Workflow dependency base is not an ancestor of the current workflow base.', { workflowId: workflow.id })
    }
  }

  const ancestors = new Set<string>()
  const visit = (id: string): void => {
    const task = byId.get(id)
    if (!task) conflict('Task dependency is missing from its workflow.', { taskId, dependencyId: id })
    for (const dependencyId of task.dependencies) {
      if (ancestors.has(dependencyId)) continue
      ancestors.add(dependencyId)
      visit(dependencyId)
    }
  }
  visit(taskId)
  const dependencyOrder = [...ancestors].sort((left, right) => orderedIndex.get(left)! - orderedIndex.get(right)!)
  if (dependencyOrder.length === 0) {
    if (expectedBaseCommit && !roots.includes(expectedBaseCommit)) {
      conflict('Task base is not an allowed workflow base.', { taskId })
    }
    return expectedBaseCommit ?? workflowBase
  }

  const verified = new Map<string, VerifiedDependencyHead>()
  for (const dependencyId of dependencyOrder) {
    const dependency = byId.get(dependencyId)!
    if (dependency.status !== 'completed') {
      conflict('A dependency is not completed and verified.', { taskId, dependencyId, status: dependency.status })
    }
    const run = repositories.verification.latestPassedTaskRun(dependencyId)
    const attempt = repositories.dispatch.latestForTask(dependencyId)
    if (!run || run.workflowId !== workflow.id || run.taskId !== dependencyId || run.scope !== 'task' || run.status !== 'passed'
      || !run.attemptId || !attempt || attempt.id !== run.attemptId || attempt.workflowId !== workflow.id
      || attempt.taskId !== dependencyId || attempt.state !== 'succeeded') {
      conflict('A dependency has no passed verification for its latest successful attempt.', { taskId, dependencyId })
    }
    const result = repositories.dispatch.getAttemptResult(attempt.id)
    if (!result || !result.baseCommit || !result.headCommit
      || result.baseCommit !== run.baseCommit || result.headCommit !== run.headCommit
      || !COMMIT_SHA.test(run.baseCommit) || !COMMIT_SHA.test(run.headCommit)
      || (await resolveCommit(repoPath, run.headCommit)) !== run.headCommit
      || (await resolveCommit(repoPath, run.baseCommit)) !== run.baseCommit
      || !(await isAncestor(repoPath, run.baseCommit, run.headCommit))) {
      conflict('A dependency verification does not match its recorded Git commits.', { taskId, dependencyId })
    }
    verified.set(dependencyId, { task: dependency, run })
  }

  const ancestorsOf = (id: string): string[] => {
    const result = new Set<string>()
    const collect = (current: string): void => {
      for (const dependencyId of byId.get(current)!.dependencies) {
        if (result.has(dependencyId)) continue
        result.add(dependencyId)
        collect(dependencyId)
      }
    }
    collect(id)
    return [...result].sort((left, right) => orderedIndex.get(left)! - orderedIndex.get(right)!)
  }

  const compose = async (root: string, dependencyIds: readonly string[], ownerTaskId: string): Promise<string> => {
    let base = root
    for (const dependencyId of dependencyIds) {
      const head = verified.get(dependencyId)?.run.headCommit
      if (!head) conflict('Verified dependency ancestry is incomplete.', { taskId: ownerTaskId, dependencyId })
      base = await mergeCommit(repoPath, base, head, ownerTaskId, contextRefs)
    }
    return base
  }

  // Verify every ancestor's passed run was itself based only on verified
  // dependencies, rooted at a workflow/integration base known to this workflow.
  for (const dependencyId of dependencyOrder) {
    const dependency = verified.get(dependencyId)!
    const expectedBases = await Promise.all(roots.map((root) => compose(root, ancestorsOf(dependencyId), dependencyId)))
    if (!expectedBases.includes(dependency.run.baseCommit)) {
      conflict('A dependency verification base is not derived from its verified ancestry.', { taskId, dependencyId })
    }
  }

  const candidateBases = await Promise.all(roots.map((root) => compose(root, dependencyOrder, taskId)))
  if (expectedBaseCommit) {
    const expected = candidateBases.find((base) => base === expectedBaseCommit)
    if (!expected) conflict('Task base is not derived from its verified dependency ancestry.', { taskId })
    return expected
  }
  // For provisioning use the current workflow base. Verification may also pass
  // prior integration roots for already-created attempts after reintegration.
  const preferredRoot = workflowBase
  const preferredIndex = roots.indexOf(preferredRoot)
  return candidateBases[preferredIndex >= 0 ? preferredIndex : 0]
}

export async function resolveTaskWorktreeBase(
  repositories: Pick<Repositories, 'workflows' | 'tasks' | 'dispatch' | 'verification'>,
  workflow: Workflow,
  taskId: string,
  repoPath: string,
  allowedRoots?: readonly string[],
  expectedBaseCommit?: string
): Promise<ResolvedTaskWorktreeBase> {
  const contextRefs: DependencyContextRef[] = []
  try {
    const baseCommit = await resolveTaskWorktreeBaseCommit(
      repositories,
      workflow,
      taskId,
      repoPath,
      allowedRoots,
      expectedBaseCommit,
      contextRefs
    )
    return { baseCommit, contextRefs }
  } catch (error) {
    await releaseDependencyContextRefs(repoPath, contextRefs).catch(() => undefined)
    throw error
  }
}

export async function releaseDependencyContextRefs(repoPath: string, refs: readonly DependencyContextRef[]): Promise<void> {
  for (const item of refs) {
    await runGit(repoPath, ['update-ref', '-d', item.ref, item.commit])
  }
}

/** Removes refs left by a crash between pinning a synthetic commit and cleanup. */
export async function sweepStaleDependencyContextRefs(
  repoPath: string,
  now = Date.now(),
  staleAgeMs = DEPENDENCY_CONTEXT_REF_STALE_MS
): Promise<void> {
  const listed = await runGit(repoPath, ['for-each-ref', '--format=%(refname) %(objectname)', CONTEXT_REF_PREFIX])
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [ref, objectId] = line.trim().split(/\s+/)
    if (!ref?.startsWith(CONTEXT_REF_PREFIX) || !objectId || !COMMIT_SHA.test(objectId)) continue
    const timestamp = /\/([0-9]{13})-[0-9a-f-]{36}$/.exec(ref)?.[1]
    if (!timestamp) continue
    const createdAt = Number(timestamp)
    if (!Number.isSafeInteger(createdAt) || now - createdAt < staleAgeMs) continue
    await runGit(repoPath, ['update-ref', '-d', ref, objectId])
  }
}
