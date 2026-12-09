import fs from 'node:fs'
import type {
  CreateWorktreeInput,
  FileOverlap,
  IntegrationConflict,
  IntegrationRunStatus,
  Task,
  VerificationRun,
  WorkflowStatus,
  Worktree,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { scrubText } from '../security/public-text'
import { boundedReason, systemClock, type Clock, type EventPublisher } from '../orchestration/ports'
import { EventOutbox, runInTransaction } from '../orchestration/task-state-machine'
import { WorkflowStateMachine } from '../orchestration/workflow-state-machine'
import type { VerificationArtifactStore } from '../verification/artifact-store'
import type { CommandRunResult, VerificationCommandRunner } from '../verification/command-runner'
import { computeDiffFacts, isNonRegularChange } from '../verification/diff-facts'
import { inspectCommittedDiff, safeDiffPath } from '../verification/diff-publication'
import { assertNoConfiguredMergeDrivers, COMMIT_SHA, resolveCommit, runGit, statusEntries } from '../verification/git'
import { assertUserActor, type VerificationProfileService } from '../verification/verification-profile-service'

/** Recheck persisted evidence even for workflows completed by an earlier Forge version. */
export function requireEligibleTasks(repos: Repositories, workflowId: string): Task[] {
  const tasks = repos.tasks.listByWorkflow(workflowId)
  const incomplete = tasks.filter((task) => task.status !== 'completed')
  if (tasks.length === 0 || incomplete.length > 0) {
    throw new ForgeErrorImpl('CONFLICT', 'All tasks must be completed (verified) before integration.', { incomplete: incomplete.map((task) => task.id) })
  }
  const violation = repos.dispatch.listByWorkflow(workflowId).find((attempt) =>
    attempt.failureClass === 'security_violation' || attempt.failureClass === 'profile_violation')
  if (violation) {
    throw new ForgeErrorImpl('CONFLICT', 'A task attempt reported a policy violation.', { taskId: violation.taskId, attemptId: violation.id })
  }
  return tasks
}

export const INTEGRATION_ACTOR = 'forge-integration'

export interface IntegrationServiceOptions {
  database: ForgeDatabase
  repositories: Repositories
  /** WorktreeManager (reused): creates the integration worktree + branch. */
  worktrees: { create(input: CreateWorktreeInput): Promise<Worktree> }
  profiles: VerificationProfileService
  runner: VerificationCommandRunner
  artifacts: VerificationArtifactStore
  events?: EventPublisher
  clock?: Clock
}

export interface IntegrationOutcome {
  runId: string
  status: IntegrationRunStatus
  workflowStatus: WorkflowStatus
  branch: string | null
  headCommit: string | null
  diffHash: string | null
  overlaps: FileOverlap[]
  conflict: IntegrationConflict | null
  reason: string | null
}

/**
 * Deterministic topological order over task dependencies (ties broken by
 * priority desc, creation time, id). Throws on cycles / unknown dependencies.
 */
export function dependencyOrder(tasks: readonly Task[]): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const indegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    indegree.set(task.id, 0)
    dependents.set(task.id, [])
  }
  for (const task of tasks) {
    for (const dependency of task.dependencies) {
      if (!byId.has(dependency)) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Task depends on a task outside the workflow.', { taskId: task.id, dependency })
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      dependents.get(dependency)!.push(task.id)
    }
  }
  const compare = (a: Task, b: Task) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  const ready = tasks.filter((task) => indegree.get(task.id) === 0).sort(compare)
  const order: Task[] = []
  while (ready.length > 0) {
    const next = ready.shift()!
    order.push(next)
    for (const dependentId of dependents.get(next.id)!) {
      const remaining = (indegree.get(dependentId) ?? 0) - 1
      indegree.set(dependentId, remaining)
      if (remaining === 0) {
        ready.push(byId.get(dependentId)!)
        ready.sort(compare)
      }
    }
  }
  if (order.length !== tasks.length) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Task dependencies contain a cycle.', {})
  return order
}

/** Pairwise intersections of changed files (flagged for the human even when git merges cleanly). */
export function detectOverlaps(order: readonly string[], changed: ReadonlyMap<string, readonly string[]>): FileOverlap[] {
  const overlaps: FileOverlap[] = []
  for (let i = 0; i < order.length; i += 1) {
    const left = new Set(changed.get(order[i]) ?? [])
    for (let j = i + 1; j < order.length; j += 1) {
      const files = (changed.get(order[j]) ?? []).filter((file) => left.has(file)).sort()
      if (files.length > 0) overlaps.push({ taskIds: [order[i], order[j]], files })
    }
  }
  return overlaps
}

async function changedFilesBetween(cwd: string, base: string, head: string): Promise<string[]> {
  const result = await runGit(cwd, ['diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', base, head, '--'])
  return [...new Set(result.stdout.split('\0').filter((entry) => entry.length > 0))].sort()
}

/**
 * Integrates the verified heads of a workflow's tasks. Never auto-resolves a
 * conflict, never touches the target branch, never contacts a remote.
 */
export class IntegrationService {
  private readonly workflows: WorkflowStateMachine
  private readonly outbox: EventOutbox
  private readonly clock: Clock
  private readonly inProgress = new Set<string>()

  constructor(private readonly options: IntegrationServiceOptions) {
    this.clock = options.clock ?? systemClock
    this.outbox = new EventOutbox(options.events)
    this.workflows = new WorkflowStateMachine({
      database: options.database,
      repositories: options.repositories,
      approvalGate: { isApproved: () => false },
      outbox: this.outbox,
      clock: this.clock,
    })
  }

  private get repos(): Repositories {
    return this.options.repositories
  }

  async integrate(workflowId: string): Promise<IntegrationOutcome> {
    if (this.inProgress.has(workflowId)) throw new ForgeErrorImpl('CONFLICT', 'Integration already running for this workflow.', { workflowId })
    this.inProgress.add(workflowId)
    try {
      return await this.run(workflowId)
    } finally {
      this.inProgress.delete(workflowId)
    }
  }

  /**
   * Integrate again on the CURRENT head of the target branch (lead decision
   * R8: the merged tree must always be a tree the verification commands ran
   * on). User-initiated. Moves awaiting_merge_approval -> integration_review,
   * rebases the workflow's integration base onto the target head (task heads
   * are unchanged: they are merged with --no-ff onto the new base), then runs
   * integrate(). Open merge approvals become stale via their binding.
   */
  async reintegrate(workflowId: string, actor: string): Promise<IntegrationOutcome> {
    assertUserActor(actor, 're-run integration')
    const workflow = this.repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
    if (workflow.status !== 'awaiting_merge_approval' && workflow.status !== 'integration_review') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}"; only an integrated workflow can be re-integrated.`, { workflowId })
    }
    const project = this.repos.projects.getById(workflow.projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: workflow.projectId })
    const targetBranch = workflow.baseBranch ?? project.defaultBranch
    if (!targetBranch) throw new ForgeErrorImpl('CONFLICT', 'The workflow has no target branch.', { workflowId })
    const targetHead = await resolveCommit(fs.realpathSync.native(project.path), `refs/heads/${targetBranch}`)
    if (!targetHead) throw new ForgeErrorImpl('NOT_FOUND', 'Target branch does not exist.', { targetBranch })
    runInTransaction(this.options.database, this.outbox, () => {
      if (workflow.status === 'awaiting_merge_approval') {
        this.workflows.transition(workflowId, 'awaiting_merge_approval', 'integration_review', {
          actor,
          reason: `re-integrate on ${targetBranch} @ ${targetHead}`,
        })
      }
      this.repos.workflows.update(workflowId, { baseCommit: targetHead })
    })
    return this.integrate(workflowId)
  }

  private async run(workflowId: string): Promise<IntegrationOutcome> {
    const workflow = this.repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
    if (workflow.status !== 'integration_review') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}", expected "integration_review".`, { workflowId })
    }
    if (!workflow.baseCommit || !COMMIT_SHA.test(workflow.baseCommit)) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow has no base commit to integrate onto.', { workflowId })
    }
    const project = this.repos.projects.getById(workflow.projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: workflow.projectId })
    const repoPath = fs.realpathSync.native(project.path)
    const baseCommit = workflow.baseCommit

    const tasks = requireEligibleTasks(this.repos, workflowId)
    // Only the head Forge VERIFIED is integrated (never an executor claim).
    const verified = new Map<string, VerificationRun>()
    for (const task of tasks) {
      const passed = this.repos.verification.latestPassedTaskRun(task.id)
      if (!passed) throw new ForgeErrorImpl('CONFLICT', 'Task has no passed verification run.', { taskId: task.id })
      if ((await resolveCommit(repoPath, passed.headCommit)) !== passed.headCommit) {
        throw new ForgeErrorImpl('CONFLICT', 'Verified head commit is missing from the repository.', { taskId: task.id, headCommit: passed.headCommit })
      }
      verified.set(task.id, passed)
    }
    const order = dependencyOrder(tasks)
    const changed = new Map<string, string[]>()
    // Each task's change is measured from the base it was verified on (the integration base may be newer after reintegrate()).
    for (const task of order) {
      const passed = verified.get(task.id)!
      changed.set(task.id, await changedFilesBetween(repoPath, passed.baseCommit, passed.headCommit))
    }
    const overlaps = detectOverlaps(order.map((task) => task.id), changed)

    const integration = this.repos.integration
    const run = integration.startRun({ workflowId, baseCommit, mergeOrder: order.map((task) => task.id), overlaps })
    const outcome = (status: IntegrationRunStatus, extra: Partial<IntegrationOutcome> = {}): IntegrationOutcome => {
      const fresh = integration.getRun(run.id)!
      return {
        runId: run.id,
        status,
        workflowStatus: this.repos.workflows.getById(workflowId)!.status,
        branch: fresh.branch,
        headCommit: fresh.headCommit,
        diffHash: fresh.diffHash,
        overlaps,
        conflict: null,
        reason: fresh.failureReason,
        ...extra,
      }
    }

    let worktree: Worktree
    try {
      const branch = await this.freeBranch(repoPath, `forge/${workflowId}/integration`)
      worktree = await this.options.worktrees.create({ workflowId, sourceRepository: repoPath, branch, baseRef: baseCommit })
      integration.updateRun(run.id, { branch: worktree.branch, worktreeId: worktree.id, worktreePath: worktree.path })
    } catch (error) {
      integration.updateRun(run.id, { status: 'error', failureReason: boundedReason(error, 'integration worktree failed'), finishedAt: this.clock.now() })
      return outcome('error')
    }

    try {
      await assertNoConfiguredMergeDrivers(repoPath)
      // (b) merge each verified head in dependency order.
      for (const task of order) {
        const passed = verified.get(task.id)!
        const message = `Forge: integrate task ${task.id}\n\n${task.objective.slice(0, 200)}\nVerified head ${passed.headCommit} (verification run ${passed.id})`
        // extensions.worktreeConfig can add merge drivers visible only from
        // this linked worktree, so recheck its effective config immediately
        // before each merge as well as the source repository above.
        await assertNoConfiguredMergeDrivers(worktree.path)
        // Writes the integration worktree: normal attribute handling (eol/filters) so commands run on what the user will get.
        const merge = await runGit(worktree.path, ['merge', '--no-ff', '--no-edit', '--no-verify', '-m', message, passed.headCommit], {
          identity: true,
          allowFailure: true,
          attributes: 'repository',
        })
        if (merge.exitCode !== 0) return await this.recordConflict(run.id, workflowId, worktree.path, task, changed, outcome, merge.stderr || merge.stdout)
        const mergeCommit = await resolveCommit(worktree.path, 'HEAD')
        integration.appendMergedTask(run.id, {
          taskId: task.id,
          attemptId: passed.attemptId,
          verificationRunId: passed.id,
          headCommit: passed.headCommit,
          mergeCommit: mergeCommit!,
        })
      }
      const head = (await resolveCommit(worktree.path, 'HEAD'))!
      integration.updateRun(run.id, { headCommit: head })

      // (d) approved verification commands on the integrated tree (mandatory).
      const profile = this.options.profiles.getApproved(project.id)
      const verification = this.repos.verification.startRun({
        workflowId,
        taskId: null,
        attemptId: null,
        integrationRunId: run.id,
        scope: 'integration',
        worktreePath: worktree.path,
        baseCommit,
        headCommit: head,
        implementerAgentId: null,
      })
      integration.updateRun(run.id, { verificationRunId: verification.id })

      // (e) integration diff base..integrationHead.
      const facts = await computeDiffFacts(worktree.path, baseCommit, head)
      const publishedDiff = await inspectCommittedDiff(worktree.path, facts)
      const artifact = publishedDiff === null ? null : this.options.artifacts.write({
        workflowId,
        kind: 'diff',
        name: `integration-${workflowId}-${head.slice(0, 12)}.diff`,
        content: facts.unified,
      })
      integration.updateRun(run.id, { diffHash: facts.diffHash, diffArtifactId: artifact?.id ?? null })
      this.repos.verification.updateRun(verification.id, { diffHash: facts.diffHash, diffArtifactId: artifact?.id ?? null, changedFiles: facts.changedFiles.map(safeDiffPath) })
      const nonRegular = facts.files.filter(isNonRegularChange)
      this.repos.verification.addCheck({
        runId: verification.id,
        kind: 'diff',
        name: 'integration diff',
        status: nonRegular.length ? 'failed' : 'passed',
        artifactId: artifact?.id ?? null,
        details: { diffHash: facts.diffHash, patchWithheld: publishedDiff === null, fileCount: facts.files.length, overlaps, nonRegular: nonRegular.map((file) => `${file.path} (${file.newMode})`) },
      })
      if (nonRegular.length > 0) {
        const reason = `integrated tree contains non-regular files (symlink/gitlink): ${nonRegular.map((file) => file.path).join(', ')}`
        this.repos.verification.updateRun(verification.id, { status: 'failed', failureClass: 'non_regular_file', failureReason: reason, finishedAt: this.clock.now() })
        integration.updateRun(run.id, { status: 'verification_failed', failureReason: reason, finishedAt: this.clock.now() })
        this.blockWorkflow(workflowId, reason)
        return outcome('verification_failed')
      }

      if (!profile) {
        const reason = 'the project has no user-approved verification profile; integration cannot be verified'
        this.repos.verification.addCheck({ runId: verification.id, kind: 'command', name: 'verification profile', status: 'skipped', details: { reason } })
        this.repos.verification.updateRun(verification.id, { status: 'blocked', failureClass: 'profile_not_approved', failureReason: reason, finishedAt: this.clock.now() })
        integration.updateRun(run.id, { status: 'blocked', failureReason: reason, finishedAt: this.clock.now() })
        return outcome('blocked')
      }
      this.repos.verification.updateRun(verification.id, { profileId: profile.id, profileHash: profile.commandsHash })
      requireEligibleTasks(this.repos, workflowId)
      const results = await this.options.runner.runProfile({ profile, workflowId, taskId: null, worktreePath: worktree.path })
      this.recordCommands(verification.id, results)
      const headAfter = await resolveCommit(worktree.path, 'HEAD')
      const ok = results.length === profile.commands.length && results.every((result) => result.status === 'passed') && headAfter === head
      if (!ok) {
        const failed = results.filter((result) => result.status !== 'passed').map((result) => `${result.command.name} (exit ${result.exitCode ?? 'n/a'})`)
        const reason = headAfter !== head ? 'integration HEAD moved during verification' : `integration verification failed: ${failed.join(', ')}`
        this.repos.verification.updateRun(verification.id, { status: 'failed', failureClass: 'command_failed', failureReason: reason, finishedAt: this.clock.now() })
        integration.updateRun(run.id, { status: 'verification_failed', failureReason: reason, finishedAt: this.clock.now() })
        this.blockWorkflow(workflowId, reason)
        return outcome('verification_failed')
      }
      requireEligibleTasks(this.repos, workflowId)
      this.repos.verification.updateRun(verification.id, { status: 'passed', finishedAt: this.clock.now() })
      runInTransaction(this.options.database, this.outbox, () => {
        integration.updateRun(run.id, { status: 'ready', finishedAt: this.clock.now() })
        const overlapNote = overlaps.length ? `; ${overlaps.length} file overlap(s) flagged for review` : ''
        this.workflows.transition(workflowId, 'integration_review', 'awaiting_merge_approval', {
          actor: INTEGRATION_ACTOR,
          reason: `integrated ${order.length} task(s) at ${head} (diff ${facts.diffHash})${overlapNote}`,
        })
      })
      return outcome('ready')
    } catch (error) {
      const reason = boundedReason(error, 'integration failed')
      const verificationId = integration.getRun(run.id)?.verificationRunId
      if (verificationId && this.repos.verification.getRun(verificationId)?.status === 'running') {
        this.repos.verification.updateRun(verificationId, { status: 'error', failureClass: 'internal_error', failureReason: reason, finishedAt: this.clock.now() })
      }
      integration.updateRun(run.id, { status: 'error', failureReason: reason, finishedAt: this.clock.now() })
      return outcome('error')
    }
  }

  private async recordConflict(
    runId: string,
    workflowId: string,
    worktreePath: string,
    task: Task,
    changed: ReadonlyMap<string, readonly string[]>,
    outcome: (status: IntegrationRunStatus, extra?: Partial<IntegrationOutcome>) => IntegrationOutcome,
    gitOutput: string
  ): Promise<IntegrationOutcome> {
    const unmerged = await runGit(worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z'], { allowFailure: true })
    const files = [...new Set(unmerged.stdout.split('\0').filter((entry) => entry.length > 0))].sort()
    // Never auto-resolve: abort and prove the tree is back to the last good merge.
    await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true, attributes: 'repository' })
    const remaining = await statusEntries(worktreePath)
    const headNow = await resolveCommit(worktreePath, 'HEAD')
    const run = this.repos.integration.getRun(runId)!
    const involved = run.mergedTasks
      .map((merged) => merged.taskId)
      .filter((taskId) => (changed.get(taskId) ?? []).some((file) => files.includes(file)))
    const taskIds = [...involved, task.id]
    const conflict = this.repos.integration.addConflict({ integrationRunId: runId, workflowId, taskIds, files })
    const reason = files.length
      ? `merge conflict integrating task ${task.id} with ${involved.length ? involved.join(', ') : 'earlier merges'} on ${files.join(', ')}; merge aborted, nothing was auto-resolved`
      : `git merge of task ${task.id} failed: ${boundedReason(gitOutput, 'unknown git error')}`
    this.repos.integration.updateRun(runId, {
      status: 'conflict',
      headCommit: headNow,
      failureReason: remaining.length ? `${reason}; WARNING: integration worktree not clean after abort` : reason,
      finishedAt: this.clock.now(),
    })
    this.blockWorkflow(workflowId, reason)
    return outcome('conflict', { conflict })
  }

  /**
   * integration_review -> blocked. The lifecycle table has no direct edge, so
   * the workflow passes through executing inside ONE transaction (nothing can
   * observe or dispatch in between; every task is completed anyway). A later
   * recompute returns a blocked workflow whose tasks are all completed to
   * integration_review, i.e. integration is re-attempted, never skipped.
   */
  private blockWorkflow(workflowId: string, reason: string): void {
    runInTransaction(this.options.database, this.outbox, () => {
      this.workflows.transition(workflowId, 'integration_review', 'executing', { actor: INTEGRATION_ACTOR, reason: 'integration blocked' })
      this.workflows.transition(workflowId, 'executing', 'blocked', { actor: INTEGRATION_ACTOR, reason, patch: { failureReason: reason.slice(0, 2_000) } })
    })
  }

  private recordCommands(runId: string, results: CommandRunResult[]): void {
    for (const result of results) {
      this.repos.verification.addCheck({
        runId,
        kind: 'command',
        name: scrubText(result.command.name, 1_000),
        status: result.status === 'passed' ? 'passed' : result.status === 'failed' ? 'failed' : 'error',
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        executionId: result.executionId,
        artifactId: result.outputArtifactId,
        details: { command: scrubText(result.display, 4_000), ...(result.error ? { error: boundedReason(result.error) } : {}) },
      })
    }
  }

  private async freeBranch(repoPath: string, base: string): Promise<string> {
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const branch = attempt === 1 ? base : `${base}-${attempt}`
      if (this.repos.worktrees.getByBranch(branch)) continue
      const exists = await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true })
      if (exists.exitCode !== 0) return branch
    }
    throw new ForgeErrorImpl('CONFLICT', 'No free integration branch name.', { base })
  }
}
