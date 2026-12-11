import {
  ATTEMPT_FAILING_CLASSES,
  clampProfileBudgets,
  DEFAULT_BACKOFF_POLICY,
  computeRetryBackoffMs,
  hasPolicyViolation,
  isRetryableFailure,
  isTerminalWorkflowStatus,
  type BackoffPolicy,
  type DispatchAttempt,
  type DispatchFailureClass,
  type ReviewOutput,
  type ReviewResultStatus,
  type Task,
  type TaskStatus,
  type VerificationFailureClass,
  type VerificationRunStatus,
} from '../../src/shared/domain'
import { createHash } from 'node:crypto'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { scrubText } from '../security/public-text'
import { boundedReason, systemClock, type Clock, type EventPublisher } from '../orchestration/ports'
import { EventOutbox, runInTransaction, TaskStateMachine } from '../orchestration/task-state-machine'
import { WorkflowStateMachine } from '../orchestration/workflow-state-machine'
import { releaseDependencyContextRefs, resolveTaskWorktreeBase } from '../orchestration/dependency-worktree-base'
import { computeEffectivePermissions } from '../agents/profiles/effective-permissions'
import type { VerificationArtifactStore } from './artifact-store'
import type { CommandRunResult, VerificationCommandRunner } from './command-runner'
import { checkScope, computeDiffFacts, type DiffFacts } from './diff-facts'
import { COMMIT_SHA, isAncestor, resolveCommit, samePath, statusEntries } from './git'
import type { AttemptResultSource, ReviewerPort, ReviewRequest, ReviewProvenanceEvidence, VerificationSubject, WorkflowTicker } from './ports'
import { criteriaForTask, parseReviewerOutput, reviewApproves, truncateDiff } from './reviewer'
import { runStaticChecks, type StaticCheckResult } from './static-checks'
import { DIFF_WITHHELD, inspectCommittedDiff, readChangedBlobs, safeDiffPath } from './diff-publication'
import type { VerificationProfileService } from './verification-profile-service'
import { isPreExecutionPolicyRefusal } from './replay-safety'

export const VERIFICATION_ACTOR = 'forge-verification'

export interface VerificationServiceOptions {
  database: ForgeDatabase
  repositories: Repositories
  profiles: VerificationProfileService
  runner: VerificationCommandRunner
  reviewer: ReviewerPort
  attemptResults: AttemptResultSource
  artifacts: VerificationArtifactStore
  waitForEarlierAttempts?(taskId: string, attemptNumber: number): Promise<void>
  ticker?: WorkflowTicker
  events?: EventPublisher
  clock?: Clock
  backoff?: BackoffPolicy
}

export interface VerificationOutcome {
  runId: string
  status: VerificationRunStatus
  passed: boolean
  failureClass: VerificationFailureClass | null
  reason: string | null
  diffHash: string | null
  taskStatus: TaskStatus
  retryScheduled: boolean
}

/** Maps a verification failure onto the E1 failure classes (drives retry eligibility). */
export function ledgerFailureClass(failure: VerificationFailureClass): DispatchFailureClass {
  if (failure === 'scope_violation') return 'profile_violation'
  if (failure === 'invalid_path' || failure === 'secret_detected' || failure === 'non_regular_file') return 'security_violation'
  return 'execution_failed'
}

interface ReviewEvaluation {
  status: ReviewResultStatus
  approves: boolean
  output: ReviewOutput | null
  problem: string | null
}

type Decision =
  | { kind: 'pass' }
  | { kind: 'fail'; failureClass: VerificationFailureClass; reason: string; manualOnly?: boolean }
  | { kind: 'hold'; status: 'blocked' | 'error'; failureClass: VerificationFailureClass; reason: string }

const MAX_DETAIL_FILES = 500
const MAX_INVALID_REVIEWER_ANSWERS = 3

/**
 * Independent verification of a task attempt that reached `review`.
 *
 * PASS = subject ok AND scope ok AND static ok AND every approved command
 * exits 0 AND a valid independent review marks every criterion `met`. Only
 * then is TaskStateMachine.completeReview() called. A reviewer verdict is
 * evidence, never proof: it cannot override a failing or missing command.
 */
export class VerificationService {
  readonly tasks: TaskStateMachine
  private readonly workflows: WorkflowStateMachine
  private readonly outbox: EventOutbox
  private readonly clock: Clock
  private readonly backoff: BackoffPolicy
  private readonly inProgress = new Set<string>()

  constructor(private readonly options: VerificationServiceOptions) {
    this.clock = options.clock ?? systemClock
    this.backoff = options.backoff ?? DEFAULT_BACKOFF_POLICY
    this.outbox = new EventOutbox(options.events)
    this.tasks = new TaskStateMachine({ database: options.database, repositories: options.repositories, outbox: this.outbox, clock: this.clock })
    // Used for recompute() only (plan approval is never consulted on that path).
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

  /**
   * Called once at process startup before the coordinator or scheduler starts.
   * A profile-bound run left running by a prior process may already have run
   * approved commands. Settle it and its task as failed, without an automatic
   * retry. Legacy blocked runs with command evidence get the same treatment.
   */
  recoverInterrupted(): string[] {
    const recovered: string[] = []
    for (const workflow of this.repos.workflows.list()) {
      for (const task of this.repos.tasks.listByWorkflow(workflow.id)) {
        if (task.status !== 'review') continue
        const attempt = this.repos.dispatch.latestForTask(task.id)
        if (!attempt || attempt.state !== 'succeeded') continue
        const runs = this.repos.verification.listRunsByTask(task.id).filter((run) => run.attemptId === attempt.id)
        if (runs.length === 0) continue
        // listRunsByTask orders by created_at then rowid, so this resolves
        // equal timestamps to the newest inserted run as well.
        const latest = runs[runs.length - 1]
        const interrupted = latest.status === 'running' && Boolean(latest.profileId)
        const unsafeBlocked = latest.status === 'blocked' && latest.failureClass === 'command_failed' &&
          !isPreExecutionPolicyRefusal(this.repos.verification.listChecks(latest.id))
        if (!interrupted && !unsafeBlocked) continue
        const failureClass: VerificationFailureClass = interrupted ? 'internal_error' : 'command_failed'
        const reason = interrupted
          ? 'Verification was interrupted after the approved-command stage began; command effects are uncertain. A human must review and retry the task.'
          : 'An earlier verification command may have run before a later refusal; automatic replay is prohibited. A human must review and retry the task.'
        const at = this.clock.now()
        const settled = runInTransaction(this.options.database, this.outbox, () => {
          const currentTask = this.repos.tasks.getById(task.id)
          const currentAttempt = this.repos.dispatch.latestForTask(task.id)
          const currentRun = this.repos.verification.getRun(latest.id)
          if (currentTask?.status !== 'review' || currentAttempt?.id !== attempt.id || currentRun?.status !== latest.status) return false
          this.repos.verification.updateRun(latest.id, { status: 'failed', failureClass, failureReason: reason, finishedAt: at })
          this.failAttempt(currentTask, attempt, failureClass, reason, at, false)
          return true
        })
        if (settled) {
          recovered.push(latest.id)
          this.workflows.recompute(workflow.id)
        }
      }
    }
    return recovered
  }

  /** Builds the subject from the ledger + AttemptResultSource (the executor's report is only used for identity / commits). */
  subjectForAttempt(attemptId: string): VerificationSubject {
    const attempt = this.repos.dispatch.getById(attemptId)
    if (!attempt) throw new ForgeErrorImpl('NOT_FOUND', 'Dispatch attempt not found.', { attemptId })
    const result = this.options.attemptResults.get(attemptId)
    if (!result) throw new ForgeErrorImpl('NOT_FOUND', 'No attempt result recorded for this attempt.', { attemptId })
    if (!attempt.worktreePath) throw new ForgeErrorImpl('CONFLICT', 'Attempt has no worktree.', { attemptId })
    return {
      workflowId: attempt.workflowId,
      taskId: attempt.taskId,
      attemptId,
      worktreePath: attempt.worktreePath,
      baseCommit: result.baseCommit,
      headCommit: result.headCommit,
      implementerAgentId: result.agentId,
    }
  }

  async verifyAttempt(attemptId: string): Promise<VerificationOutcome> {
    return this.verifyTask(this.subjectForAttempt(attemptId))
  }

  async verifyTask(subject: VerificationSubject): Promise<VerificationOutcome> {
    const { task, attempt } = this.assertPreconditions(subject)
    if (this.inProgress.has(task.id)) throw new ForgeErrorImpl('CONFLICT', 'Task is already being verified.', { taskId: task.id })
    this.inProgress.add(task.id)
    try {
      if (this.options.waitForEarlierAttempts) {
        await this.options.waitForEarlierAttempts(task.id, attempt.attempt)
        const current = this.assertPreconditions(subject)
        return await this.runVerification(subject, current.task, current.attempt)
      }
      return await this.runVerification(subject, task, attempt)
    } finally {
      this.inProgress.delete(task.id)
    }
  }

  private assertPreconditions(subject: VerificationSubject): { task: Task; attempt: DispatchAttempt } {
    const task = this.repos.tasks.getById(subject.taskId)
    if (!task) throw new ForgeErrorImpl('NOT_FOUND', 'Task not found.', { taskId: subject.taskId })
    if (task.workflowId !== subject.workflowId) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Task does not belong to the workflow.', { taskId: task.id })
    if (task.status !== 'review') throw new ForgeErrorImpl('CONFLICT', `Task is "${task.status}", expected "review".`, { taskId: task.id })
    const attempt = this.repos.dispatch.getById(subject.attemptId)
    if (!attempt || attempt.taskId !== task.id || attempt.workflowId !== task.workflowId) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Attempt does not belong to the task.', { attemptId: subject.attemptId })
    }
    if (attempt.state !== 'succeeded') throw new ForgeErrorImpl('CONFLICT', `Attempt is "${attempt.state}", expected "succeeded".`, { attemptId: attempt.id })
    const violation = this.repos.dispatch.listByTask(task.id).find(hasPolicyViolation)
    if (violation) throw new ForgeErrorImpl('CONFLICT', 'A prior task attempt reported a policy violation.', { taskId: task.id, attemptId: violation.id })
    const latest = this.repos.dispatch.latestForTask(task.id)
    if (latest?.id !== attempt.id) throw new ForgeErrorImpl('CONFLICT', 'Only the latest attempt of a task can be verified.', { attemptId: attempt.id })
    if (!attempt.worktreePath || !samePath(attempt.worktreePath, subject.worktreePath)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Subject worktree is not the attempt worktree.', { attemptId: attempt.id })
    }
    const reported = this.options.attemptResults.get(attempt.id)
    if (!reported) throw new ForgeErrorImpl('CONFLICT', 'The implementing agent of this attempt is unknown; independence cannot be guaranteed.', { attemptId: attempt.id })
    if (!subject.implementerAgentId || subject.implementerAgentId !== reported.agentId) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Subject implementer does not match the attempt record.', { attemptId: attempt.id })
    }
    if (subject.baseCommit !== reported.baseCommit || subject.headCommit !== reported.headCommit) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Subject commits do not match the attempt record.', { attemptId: attempt.id })
    }
    return { task, attempt }
  }

  private async runVerification(subject: VerificationSubject, task: Task, attempt: DispatchAttempt): Promise<VerificationOutcome> {
    const repo = this.repos.verification
    const run = repo.startRun({
      workflowId: subject.workflowId,
      taskId: task.id,
      attemptId: attempt.id,
      integrationRunId: null,
      scope: 'task',
      worktreePath: subject.worktreePath,
      baseCommit: subject.baseCommit,
      headCommit: subject.headCommit,
      implementerAgentId: subject.implementerAgentId,
    })
    let diffHash: string | null = null
    let decision: Decision
    try {
      decision = await this.evaluate(subject, task, run.id, (hash) => {
        diffHash = hash
      })
    } catch (error) {
      // Once the approved-command stage starts, a retry could replay effects.
      // Fail visibly and require a human-confirmed fresh attempt instead of
      // leaving an unresumable review task or silently rerunning commands.
      decision = repo.getRun(run.id)?.profileId
        ? { kind: 'fail', failureClass: 'internal_error', reason: boundedReason(error, 'verification error'), manualOnly: true }
        : { kind: 'hold', status: 'error', failureClass: 'internal_error', reason: boundedReason(error, 'verification error') }
    }
    return this.settle(run.id, subject, task, attempt, decision, diffHash)
  }

  private async evaluate(subject: VerificationSubject, task: Task, runId: string, onDiff: (hash: string) => void): Promise<Decision> {
    const repo = this.repos.verification
    const workflow = this.repos.workflows.getById(subject.workflowId)!
    const project = this.repos.projects.getById(workflow.projectId)
    if (!project) return { kind: 'hold', status: 'error', failureClass: 'internal_error', reason: 'project not found' }
    const cwd = subject.worktreePath

    // (0) subject: the worktree really is at the reported head, clean, base is an ancestor.
    // After reintegrate() the workflow base moves; tasks verified on an earlier integration base remain valid subjects.
    const allowedBases = [
      workflow.baseCommit,
      ...this.repos.integration.listRuns(workflow.id)
        .filter((run) => run.status === 'ready' || run.status === 'merged')
        .map((run) => run.baseCommit),
    ].filter((base): base is string => Boolean(base))
    let expectedBase: string | null = null
    let temporaryContextRefs: Awaited<ReturnType<typeof resolveTaskWorktreeBase>>['contextRefs'] = []
    try {
      const resolvedBase = await resolveTaskWorktreeBase(
        this.repos,
        workflow,
        task.id,
        project.path,
        allowedBases,
        subject.baseCommit
      )
      expectedBase = resolvedBase.baseCommit
      temporaryContextRefs = resolvedBase.contextRefs
    } catch {
      // The durable attempt result is the subject, but dependency ancestry is
      // independently reconstructed here before it is trusted for verification.
    } finally {
      if (temporaryContextRefs.length > 0) {
        await releaseDependencyContextRefs(project.path, temporaryContextRefs).catch(() => undefined)
      }
    }
    const mismatch = expectedBase === subject.baseCommit
      ? await this.subjectProblem(subject, [expectedBase])
      : 'base commit is not derived from the workflow base and passed dependency ancestry'
    if (mismatch) {
      repo.addCheck({ runId, kind: 'subject', name: 'subject', status: 'error', details: { problem: mismatch } })
      return { kind: 'hold', status: 'error', failureClass: 'subject_mismatch', reason: mismatch }
    }
    const dirty = await statusEntries(cwd)
    if (dirty.length > 0) {
      repo.addCheck({ runId, kind: 'subject', name: 'subject', status: 'failed', details: { uncommitted: dirty.slice(0, 50).map(safeDiffPath) } })
      return this.skipRest(runId, { kind: 'fail', failureClass: 'dirty_worktree', reason: `worktree has ${dirty.length} uncommitted change(s)` })
    }
    repo.addCheck({ runId, kind: 'subject', name: 'subject', status: 'passed', details: { baseCommit: subject.baseCommit, headCommit: subject.headCommit } })

    // (a) diff facts from git (never from the executor).
    const facts = await computeDiffFacts(cwd, subject.baseCommit, subject.headCommit)
    const changedFiles = facts.changedFiles.map(safeDiffPath)
    repo.updateRun(runId, { diffHash: facts.diffHash, changedFiles })
    onDiff(facts.diffHash)
    // (b) scope.
    const scope = checkScope(facts.changedFiles, task.fileOwnership)
    // (c) static / security.
    const staticResult = await this.staticChecks(cwd, facts)
    const publishedDiff = await inspectCommittedDiff(cwd, facts, staticResult)
    const diffArtifact = publishedDiff === null ? null : this.options.artifacts.write({
      workflowId: subject.workflowId,
      taskId: task.id,
      kind: 'diff',
      name: `task-${task.id}-${subject.headCommit.slice(0, 12)}.diff`,
      content: facts.unified,
    })
    if (diffArtifact) repo.updateRun(runId, { diffArtifactId: diffArtifact.id })
    const reported = this.options.attemptResults.get(subject.attemptId)?.changedFiles ?? []
    const unreported = facts.changedFiles.filter((file) => !reported.includes(file))
    const phantom = reported.filter((file) => !facts.changedFiles.includes(file))
    repo.addCheck({
      runId,
      kind: 'diff',
      name: 'diff',
      status: unreported.length || phantom.length ? 'warning' : 'passed',
      artifactId: diffArtifact?.id ?? null,
      details: {
        diffHash: facts.diffHash,
        files: facts.files.slice(0, MAX_DETAIL_FILES).map((file) => ({ ...file, path: safeDiffPath(file.path) })),
        patchWithheld: publishedDiff === null,
        fileCount: facts.files.length,
        executorUnreported: unreported.slice(0, MAX_DETAIL_FILES).map(safeDiffPath),
        executorPhantom: phantom.slice(0, MAX_DETAIL_FILES).map(safeDiffPath),
      },
    })

    repo.addCheck({
      runId,
      kind: 'scope',
      name: 'file ownership',
      status: scope.ok ? 'passed' : 'failed',
      details: { fileOwnership: task.fileOwnership, outOfScope: scope.outOfScope.map(safeDiffPath), invalid: scope.invalid.map((entry) => ({ ...entry, path: safeDiffPath(entry.path) })) },
    })

    repo.addCheck({
      runId,
      kind: 'static',
      name: 'secrets and files',
      status: staticResult.hold ? 'error' : !staticResult.ok ? 'failed' : staticResult.findings.length ? 'warning' : 'passed',
      details: { findings: staticResult.findings.slice(0, 200).map((finding) => ({ ...finding, file: safeDiffPath(finding.file) })) },
    })
    if (scope.invalid.length > 0) {
      return this.skipRest(runId, { kind: 'fail', failureClass: 'invalid_path', reason: `invalid paths in diff: ${scope.invalid.map((entry) => `${safeDiffPath(entry.path)} (${entry.problem})`).join(', ')}` })
    }
    const describe = (kinds: string[]) =>
      staticResult.findings
        .filter((finding) => kinds.includes(finding.kind) && finding.severity !== 'warning')
        .map((finding) => `${finding.rule}@${finding.file}${finding.line ? `:${finding.line}` : ''}`)
        .join(', ')
    if (staticResult.findings.some((finding) => finding.kind === 'non_regular_file')) {
      return this.skipRest(runId, { kind: 'fail', failureClass: 'non_regular_file', reason: `non-regular files (symlink/gitlink) in diff: ${describe(['non_regular_file'])}` })
    }
    if (staticResult.findings.some((finding) => finding.severity === 'failure')) {
      return this.skipRest(runId, { kind: 'fail', failureClass: 'secret_detected', reason: `secret material in change: ${describe(['secret', 'env_file'])}` })
    }
    if (!scope.ok) {
      return this.skipRest(runId, { kind: 'fail', failureClass: 'scope_violation', reason: `changes outside file ownership: ${scope.outOfScope.map(safeDiffPath).join(', ')}` })
    }
    // A scope violation fails outright; only a change that is otherwise acceptable is held for a human.
    if (staticResult.hold) {
      this.skipRest(runId, { kind: 'pass' })
      return { kind: 'hold', status: 'blocked', failureClass: 'unscannable_content', reason: `content could not be scanned for secrets; a human must review: ${describe(['unscannable'])}` }
    }

    // (d) approved verification commands (mandatory).
    const profile = this.options.profiles.getApproved(project.id)
    if (!profile) {
      repo.addCheck({ runId, kind: 'command', name: 'verification profile', status: 'skipped', details: { reason: 'no approved verification profile' } })
      repo.addCheck({ runId, kind: 'review', name: 'independent review', status: 'skipped', details: { reason: 'commands are mandatory' } })
      return { kind: 'hold', status: 'blocked', failureClass: 'profile_not_approved', reason: 'the project has no user-approved verification profile' }
    }
    repo.updateRun(runId, { profileId: profile.id, profileHash: profile.commandsHash })
    const results = await this.options.runner.runProfile({ profile, workflowId: subject.workflowId, taskId: task.id, worktreePath: cwd })
    this.recordCommands(runId, results)
    const commandsOk = results.length === profile.commands.length && results.every((result) => result.status === 'passed')

    // The commands must not have moved the verified head.
    const headAfter = await resolveCommit(cwd, 'HEAD')
    if (headAfter !== subject.headCommit) {
      return { kind: 'fail', failureClass: 'subject_mismatch', reason: `worktree HEAD moved to ${headAfter} while verifying`, manualOnly: true }
    }
    const dirtyAfterCommands = await statusEntries(cwd)
    if (dirtyAfterCommands.length > 0) {
      return { kind: 'fail', failureClass: 'dirty_worktree', reason: `verification command changed the worktree (${dirtyAfterCommands.length} uncommitted change(s))`, manualOnly: true }
    }

    const refused = results.find(result => result.status === 'error')
    if (refused) {
      const reason = `Verification could not run ${refused.command.name}: ${refused.error ?? 'command unavailable'}. Review the project verification profile and approve a corrected version.`
      repo.addCheck({ runId, kind: 'review', name: 'independent review', status: 'skipped', details: { reason: 'verification command could not start' } })
      // Only a first-command policy refusal is provably before execution.
      // Earlier results, an execution record, or an unclassified error leave
      // command effects uncertain and must not be replayed automatically.
      if (results.length === 1 && refused.executionId === null && refused.error?.startsWith('PERMISSION_DENIED:')) {
        return { kind: 'hold', status: 'blocked', failureClass: 'command_failed', reason }
      }
      return { kind: 'fail', failureClass: 'command_failed', reason, manualOnly: true }
    }

    // (e) independent, read-only review of the ACTUAL diff + command results.
    const reviewerTreeProblem = async (): Promise<string | null> => {
      if ((await resolveCommit(cwd, 'HEAD')) !== subject.headCommit) return 'reviewer worktree HEAD moved from the verified commit'
      if ((await statusEntries(cwd)).length > 0) return 'reviewer worktree has uncommitted changes'
      return null
    }
    let review = await this.review(subject, task, runId, facts, publishedDiff, results, staticResult)
    for (let answer = 1; answer < MAX_INVALID_REVIEWER_ANSWERS && review.status === 'invalid'; answer += 1) {
      // The worker artifact and approved command results are immutable here.
      // Retry only the independent reviewer, never the approved command.
      const treeProblem = await reviewerTreeProblem()
      if (treeProblem) return { kind: 'fail', failureClass: 'subject_mismatch', reason: treeProblem, manualOnly: true }
      review = await this.review(subject, task, runId, facts, publishedDiff, results, staticResult)
    }
    const treeProblem = await reviewerTreeProblem()
    if (treeProblem) return { kind: 'fail', failureClass: 'subject_mismatch', reason: treeProblem, manualOnly: true }

    if (!commandsOk) {
      const failed = results.filter((result) => result.status !== 'passed').map((result) => `${result.command.name} (${result.status}, exit ${result.exitCode ?? 'n/a'})`)
      return { kind: 'fail', failureClass: 'command_failed', reason: `verification command(s) failed: ${failed.join(', ')}` }
    }
    if (review.status === 'not_independent') {
      return { kind: 'fail', failureClass: 'reviewer_not_independent', reason: review.problem ?? 'reviewer is not independent' }
    }
    if (review.status === 'error') {
      // A provider error after commands have run must not cause the
      // coordinator to replay those commands on a new verification run.
      return { kind: 'fail', failureClass: 'review_invalid', reason: `reviewer failed without a valid answer: ${review.problem ?? 'unknown'}` }
    }
    if (review.status === 'invalid') {
      // Three independent reviewer sessions failed to provide a valid answer.
      // Fail visibly without automatic worker redispatch or command replay;
      // the existing human-confirmed task retry remains available.
      return { kind: 'fail', failureClass: 'review_invalid', reason: `review output invalid after ${MAX_INVALID_REVIEWER_ANSWERS} answers (treated as unclear): ${review.problem ?? ''}` }
    }
    if (!review.approves) {
      const notMet = (review.output?.criteria ?? []).filter((entry) => entry.verdict !== 'met').map((entry) => `${entry.criterion} => ${entry.verdict}`)
      return { kind: 'fail', failureClass: 'review_not_met', reason: `independent review did not approve (overall ${review.output?.overall}): ${notMet.join('; ')}`.slice(0, 2_000) }
    }
    return { kind: 'pass' }
  }

  private skipRest(runId: string, decision: Decision): Decision {
    const repo = this.repos.verification
    const kinds = new Set(repo.listChecks(runId).map((check) => check.kind))
    for (const kind of ['diff', 'scope', 'static', 'command', 'review'] as const) {
      if (!kinds.has(kind)) repo.addCheck({ runId, kind, name: kind, status: 'skipped', details: { reason: 'earlier mandatory check failed' } })
    }
    return decision
  }

  private async subjectProblem(subject: VerificationSubject, allowedBases: readonly string[]): Promise<string | null> {
    const cwd = subject.worktreePath
    if (!COMMIT_SHA.test(subject.baseCommit) || !COMMIT_SHA.test(subject.headCommit)) return 'base/head must be full commit SHAs'
    if ((await resolveCommit(cwd, subject.baseCommit)) !== subject.baseCommit) return `base commit ${subject.baseCommit} not found`
    if ((await resolveCommit(cwd, subject.headCommit)) !== subject.headCommit) return `head commit ${subject.headCommit} not found`
    const head = await resolveCommit(cwd, 'HEAD')
    if (head !== subject.headCommit) return `worktree HEAD is ${head}, expected ${subject.headCommit}`
    if (!(await isAncestor(cwd, subject.baseCommit, subject.headCommit))) return 'base commit is not an ancestor of head'
    if (allowedBases.length > 0 && !allowedBases.includes(subject.baseCommit)) return `base commit ${subject.baseCommit} is not the workflow base ${allowedBases[0]}`
    return null
  }

  private async staticChecks(cwd: string, facts: DiffFacts): Promise<StaticCheckResult> {
    return runStaticChecks({ scanText: facts.scanText, files: facts.files, blobs: await readChangedBlobs(cwd, facts) })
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
        details: { command: scrubText(result.display, 4_000), timeoutMs: result.command.timeoutMs, ...(result.error ? { error: boundedReason(result.error) } : {}) },
      })
    }
  }

  private excludedAgents(subject: VerificationSubject): string[] {
    const ids = new Set<string>([subject.implementerAgentId])
    for (const attempt of this.repos.dispatch.listByTask(subject.taskId)) {
      const agentId = this.options.attemptResults.get(attempt.id)?.agentId
      if (agentId) ids.add(agentId)
    }
    return [...ids]
  }

  private provenanceFor(subject: VerificationSubject, task: Task): ReviewProvenanceEvidence {
    const attempt = this.repos.dispatch.getById(subject.attemptId)
    if (!attempt || attempt.taskId !== task.id || attempt.workflowId !== subject.workflowId) {
      throw new ForgeErrorImpl('CONFLICT', 'Review attempt identity changed.')
    }
    const assignment = this.repos.taskAssignments.getById(attempt.assignmentId)
    if (!assignment || assignment.taskId !== task.id || assignment.workflowId !== subject.workflowId ||
        assignment.profileId !== attempt.profileId || assignment.profileVersion !== attempt.profileVersion) {
      throw new ForgeErrorImpl('CONFLICT', 'Review assignment snapshot does not match the dispatch attempt.')
    }
    const effective = computeEffectivePermissions(assignment.profileSnapshot.profile, task)
    const events = this.repos.events.listToolAudit(subject.workflowId, task.id, attempt.id)
    if (events.length > 400) throw new ForgeErrorImpl('CONFLICT', 'Tool audit exceeds the review evidence bound.')
    const calls = new Map<string, ReviewProvenanceEvidence['toolCalls'][number]>()
    for (const event of events) {
      if (event.agentId !== subject.implementerAgentId) throw new ForgeErrorImpl('CONFLICT', 'Tool audit agent does not match the implementer.')
      const { callId, tool, status, path } = event.payload
      const commandLabel = event.payload.commandLabel ?? null
      const approvalId = event.payload.approvalId ?? null
      const failureCode = event.payload.failureCode ?? null
      if (tool === 'run_command' && !Object.prototype.hasOwnProperty.call(event.payload, 'approvalId')) {
        throw new ForgeErrorImpl('CONFLICT', 'Legacy command audit lacks an approval ID; this task attempt must be retried for independent review.')
      }
      if (typeof callId !== 'string' || (tool !== 'write_file' && tool !== 'edit_file' && tool !== 'run_command') ||
          (status !== 'started' && status !== 'completed' && status !== 'failed') ||
          (path !== null && typeof path !== 'string') ||
          (commandLabel !== null && commandLabel !== 'node check.cjs') ||
          (approvalId !== null && (typeof approvalId !== 'string' || approvalId.length > 128)) ||
          (failureCode !== null && (typeof failureCode !== 'string' || failureCode.length > 64)) ||
          (tool === 'run_command' && ((status === 'started' && failureCode !== null) || (status === 'completed' && !approvalId))) ||
          (tool === 'run_command' && status === 'failed' && failureCode === 'APPROVAL_REQUIRED' && !approvalId) ||
          (tool !== 'run_command' && (commandLabel !== null || approvalId !== null || failureCode !== null))) {
        throw new ForgeErrorImpl('CONFLICT', 'Tool audit record is malformed.')
      }
      if (status === 'started') {
        if (calls.has(callId)) throw new ForgeErrorImpl('CONFLICT', 'Duplicate tool audit start.')
        calls.set(callId, {
          tool, status: 'incomplete', path, command: commandLabel,
          approvalId, failureCode: null, approvalRetryMatched: false,
        })
      } else {
        const prior = calls.get(callId)
        const approvalRequestIssued = status === 'failed' && failureCode === 'APPROVAL_REQUIRED' && approvalId !== null
        if (!prior || prior.status !== 'incomplete' || prior.tool !== tool || prior.path !== path || prior.command !== commandLabel ||
            (!approvalRequestIssued && prior.approvalId !== approvalId)) {
          throw new ForgeErrorImpl('CONFLICT', 'Tool audit terminal record lacks a matching start.')
        }
        prior.status = status
        prior.approvalId = approvalId
        prior.failureCode = failureCode
      }
    }
    if ([...calls.values()].some((call) => call.status === 'incomplete')) {
      throw new ForgeErrorImpl('CONFLICT', 'Side-effect tool audit is incomplete; independent review cannot proceed.')
    }
    const profile = assignment.profileSnapshot.profile
    const workerLimits = clampProfileBudgets(profile.budgets)
    const recordedAgent = this.repos.dispatch.getAttemptResult(subject.attemptId)
    if (!recordedAgent?.modelId || recordedAgent.agentId !== subject.implementerAgentId) {
      throw new ForgeErrorImpl('CONFLICT', 'Worker model and agent identity were not durably recorded for independent review.')
    }
    const mergedRuns = this.repos.integration.listRuns(subject.workflowId).filter((run) => run.status === 'merged').length
    const workerCommands = this.repos.executions.listByWorkflow(subject.workflowId)
      .filter((record) => record.agentId === subject.implementerAgentId && record.taskId === task.id)
    if (workerCommands.length > 20) throw new ForgeErrorImpl('CONFLICT', 'Worker command evidence exceeds the review bound.')
    const approvedRetryIds = new Set<string>()
    for (const request of calls.values()) {
      if (request.tool !== 'run_command' || request.status !== 'failed' || request.failureCode !== 'APPROVAL_REQUIRED' || !request.approvalId) continue
      const requests = [...calls.values()].filter((call) => call.tool === 'run_command' && call.status === 'failed' &&
        call.failureCode === 'APPROVAL_REQUIRED' && call.approvalId === request.approvalId)
      const retries = [...calls.values()].filter((call) => call.tool === 'run_command' && call.status === 'completed' &&
        call.approvalId === request.approvalId && call.command === request.command)
      const executions = workerCommands.filter((record) => record.approvalId === request.approvalId && record.status === 'completed' && record.exitCode === 0)
      if (requests.length === 1 && retries.length === 1 && executions.length === 1) approvedRetryIds.add(request.approvalId)
    }
    const approvalRetryMatched = (call: ReviewProvenanceEvidence['toolCalls'][number]) => Boolean(
      call.approvalId && approvedRetryIds.has(call.approvalId) &&
      ((call.status === 'failed' && call.failureCode === 'APPROVAL_REQUIRED') ||
        (call.status === 'completed' && call.failureCode === null))
    )
    const safeCommand = (submitted: string | null): string => {
      // The submitted form was validated by CommandPolicy before persistence.
      // Never disclose or hash other arguments into reviewer-visible evidence;
      // legacy rows have no submitted form and stay opaque.
      if (submitted === 'node check.cjs') return submitted
      return 'command details withheld'
    }
    return {
      assignmentId: assignment.id,
      snapshotHash: assignment.profileSnapshot.hash,
      profileName: scrubText(profile.name, 80),
      profileVersion: profile.version,
      workerModelId: scrubText(recordedAgent.modelId, 200),
      workerTokenBudget: workerLimits.tokenBudget,
      workerMaxRetries: workerLimits.maxRetries,
      effectiveTools: effective.forgeTools,
      readOnly: effective.readOnly,
      taskOwnership: task.fileOwnership.map((glob) => scrubText(glob, 200)),
      profileWritableGlobs: profile.filesystem.writableGlobs.map((glob) => scrubText(glob, 200)),
      toolAuditObserved: events.length > 0,
      toolCalls: [...calls.values()].map((call) => ({
        ...call, path: call.path ? scrubText(call.path, 1_024) : null,
        approvalRetryMatched: approvalRetryMatched(call),
      })),
      workerCommands: workerCommands.map((record) => ({
        status: record.status, exitCode: record.exitCode,
        approvalRecorded: Boolean(record.approvalId), approvalId: record.approvalId ?? null,
        command: safeCommand(record.submittedCommand),
      })),
      workflowStatus: this.repos.workflows.getById(subject.workflowId)?.status ?? 'unknown',
      forgePublishOperationAvailable: false,
      forgeMergeApprovalRequests: this.repos.integration.listMergeApprovals(subject.workflowId).length,
      forgeMergedRuns: mergedRuns,
    }
  }

  private async review(
    subject: VerificationSubject,
    task: Task,
    runId: string,
    facts: DiffFacts,
    publishedDiff: string | null,
    results: CommandRunResult[],
    staticResult: StaticCheckResult
  ): Promise<ReviewEvaluation> {
    const modelText = (value: string, max: number) => scrubText(value, max, [subject.worktreePath])
    const criteria = criteriaForTask(task).map((criterion) => modelText(criterion, 4_000))
    const diff = publishedDiff === null ? { text: DIFF_WITHHELD, truncated: true } : truncateDiff(publishedDiff)
    const excluded = this.excludedAgents(subject)
    const request: ReviewRequest = {
      workflowId: subject.workflowId,
      taskId: task.id,
      attemptId: subject.attemptId,
      worktreePath: subject.worktreePath,
      baseCommit: subject.baseCommit,
      headCommit: subject.headCommit,
      objective: modelText(task.objective, 4_000),
      description: modelText(task.description, 8_000),
      acceptanceCriteria: criteria,
      diff: modelText(diff.text, diff.text.length),
      diffTruncated: diff.truncated,
      diffHash: facts.diffHash,
      changedFiles: facts.changedFiles.map((file) => modelText(safeDiffPath(file), 1_000)),
      commandResults: results.map((result) => ({
        name: modelText(result.command.name, 1_000),
        command: modelText(result.display, 4_000),
        status: result.status,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        outputTail: modelText(result.outputTail, 4_000),
      })),
      staticFindings: staticResult.findings.map((finding) => ({ kind: finding.kind, file: modelText(safeDiffPath(finding.file), 1_000), rule: finding.rule, severity: finding.severity })),
      provenance: this.provenanceFor(subject, task),
      excludedAgentIds: excluded,
    }

    let evaluation: ReviewEvaluation
    let reviewerAgentId: string | null = null
    let modelId: string | null = null
    let rawArtifactId: string | null = null
    let rawDiagnostic: { length: number; sha256: string } | null = null
    try {
      const response = await this.options.reviewer.review(request)
      reviewerAgentId = typeof response.reviewerAgentId === 'string' ? response.reviewerAgentId.trim() : ''
      modelId = response.modelId ?? null
      const raw = typeof response.rawOutput === 'string' ? response.rawOutput : ''
      rawDiagnostic = { length: raw.length, sha256: createHash('sha256').update(raw).digest('hex') }
      if (!reviewerAgentId) {
        evaluation = { status: 'not_independent', approves: false, output: null, problem: 'reviewer did not identify its agent instance' }
      } else if (excluded.includes(reviewerAgentId)) {
        evaluation = { status: 'not_independent', approves: false, output: null, problem: 'the reviewer is the implementing agent instance' }
      } else {
        const parsed = parseReviewerOutput(raw, criteria)
        evaluation = parsed.ok
          ? { status: 'valid', approves: reviewApproves(parsed.output), output: parsed.output, problem: null }
          : { status: 'invalid', approves: false, output: null, problem: parsed.problem }
      }
    } catch (error) {
      evaluation = { status: 'error', approves: false, output: null, problem: modelText(boundedReason(error, 'reviewer error'), 2_000) }
    }

    const reviewer = reviewerAgentId ? modelText(reviewerAgentId, 1_000) : null
    modelId = modelId ? modelText(modelId, 1_000) : null
    if (evaluation.output) {
      evaluation.output = {
        ...evaluation.output,
        criteria: evaluation.output.criteria.map((entry) => ({
          ...entry,
          criterion: modelText(entry.criterion, 4_000),
          evidence: modelText(entry.evidence, 8_000),
        })),
        findings: evaluation.output.findings.map((finding) => ({
          ...finding,
          message: modelText(finding.message, 4_000),
          ...(finding.file === undefined ? {} : { file: modelText(safeDiffPath(finding.file), 1_000) }),
        })),
      }
    }
    if (evaluation.problem) evaluation.problem = modelText(evaluation.problem, 2_000)
    if (rawDiagnostic) {
      rawArtifactId = this.options.artifacts.write({
        workflowId: subject.workflowId,
        taskId: task.id,
        kind: 'review_report',
        name: `review-${task.id}-${subject.headCommit.slice(0, 12)}.txt`,
        // Keep a useful no-answer/malformed-output diagnostic without
        // persisting arbitrary model reasoning or sensitive worktree text.
        content: evaluation.output ? JSON.stringify(evaluation.output, null, 2) : JSON.stringify({
          status: evaluation.status,
          problem: evaluation.problem,
          rawLength: rawDiagnostic.length,
          rawSha256: rawDiagnostic.sha256,
        }, null, 2),
      }).id
    }

    this.repos.verification.addReview({
      runId,
      workflowId: subject.workflowId,
      taskId: task.id,
      attemptId: subject.attemptId,
      headCommit: subject.headCommit,
      reviewerAgentId: reviewer,
      modelId,
      status: evaluation.status,
      overall: evaluation.output?.overall ?? 'unclear',
      criteria: evaluation.output?.criteria ?? criteria.map((criterion) => ({ criterion, verdict: 'unclear' as const, evidence: '' })),
      findings: evaluation.output?.findings ?? [],
      problem: evaluation.problem,
      rawArtifactId,
    })
    this.repos.verification.addCheck({
      runId,
      kind: 'review',
      name: 'independent review',
      status: evaluation.status === 'valid' ? (evaluation.approves ? 'passed' : 'failed') : evaluation.status === 'invalid' ? 'failed' : 'error',
      artifactId: rawArtifactId,
      details: { reviewerAgentId: reviewer, modelId, status: evaluation.status, overall: evaluation.output?.overall ?? 'unclear', problem: evaluation.problem },
    })
    return evaluation
  }

  private settle(
    runId: string,
    subject: VerificationSubject,
    task: Task,
    attempt: DispatchAttempt,
    decision: Decision,
    diffHash: string | null
  ): VerificationOutcome {
    const repo = this.repos.verification
    const at = this.clock.now()
    let status: VerificationRunStatus
    let failureClass: VerificationFailureClass | null = null
    let reason: string | null = null
    let retryScheduled = false

    if (decision.kind === 'pass') {
      try {
        runInTransaction(this.options.database, this.outbox, () => {
          this.tasks.completeReview(task.id, {
            actor: VERIFICATION_ACTOR,
            reason: `verification run ${runId} passed at ${subject.headCommit}`,
            at,
          })
          repo.updateRun(runId, { status: 'passed', finishedAt: at })
        })
        status = 'passed'
      } catch (error) {
        status = 'error'
        failureClass = 'internal_error'
        reason = `task could not be completed: ${boundedReason(error)}`
        repo.updateRun(runId, { status, failureClass, failureReason: reason, finishedAt: at })
      }
    } else if (decision.kind === 'fail' && ATTEMPT_FAILING_CLASSES.includes(decision.failureClass)) {
      status = 'failed'
      failureClass = decision.failureClass
      reason = boundedReason(decision.reason)
      try {
        retryScheduled = runInTransaction(this.options.database, this.outbox, () => {
          repo.updateRun(runId, { status, failureClass, failureReason: reason, finishedAt: at })
          return this.failAttempt(task, attempt, decision.failureClass, reason!, at, !decision.manualOnly)
        })
      } catch (error) {
        status = 'error'
        reason = `verification failed (${decision.failureClass}) but the task could not be failed: ${boundedReason(error)}`
        repo.updateRun(runId, { status, failureClass, failureReason: reason, finishedAt: at })
      }
    } else {
      status = decision.kind === 'hold' ? decision.status : 'error'
      failureClass = decision.failureClass
      reason = boundedReason(decision.reason)
      repo.updateRun(runId, { status, failureClass, failureReason: reason, finishedAt: at })
    }

    try {
      this.workflows.recompute(subject.workflowId)
    } catch {
      // recompute is best effort; the scheduler re-evaluates on its next tick
    }
    if (this.options.ticker) void this.options.ticker.tick(subject.workflowId).catch(() => undefined)
    const fresh = this.repos.tasks.getById(task.id)!
    return { runId, status, passed: status === 'passed', failureClass, reason, diffHash, taskStatus: fresh.status, retryScheduled }
  }

  /**
   * review -> failed with the classified reason, the attempt reclassified, and
   * (E1 policy) a bounded retry when the class is retryable and attempts
   * remain: failed -> ready after backoff. Security / scope failures never retry.
   */
  private failAttempt(task: Task, attempt: DispatchAttempt, failure: VerificationFailureClass, reason: string, at: number, allowAutoRetry = true): boolean {
    const ledgerClass = ledgerFailureClass(failure)
    const text = boundedReason(`verification ${failure}: ${reason}`)
    this.tasks.transition(task.id, 'review', 'failed', {
      reason: text,
      actor: VERIFICATION_ACTOR,
      patch: { failureReason: `${ledgerClass}: ${text}`, resultSummary: null },
    })
    this.repos.dispatch.reclassifyTerminal(attempt.id, ledgerClass, text, at)
    const workflow = this.repos.workflows.getById(task.workflowId)
    const cancelled = !workflow || Boolean(workflow.cancelRequestedAt) || isTerminalWorkflowStatus(workflow.status)
    // Reviewer protocol failures must never automatically re-run a successful
    // worker or an approved verification command. A human may retry the task.
    if (!allowAutoRetry || failure === 'review_invalid' || failure === 'reviewer_not_independent') return false
    if (!isRetryableFailure(ledgerClass) || attempt.attempt >= attempt.maxAttempts || cancelled) return false
    this.repos.dispatch.setRetryNotBefore(attempt.id, at + computeRetryBackoffMs(attempt.attempt, this.backoff), at)
    this.tasks.transition(task.id, 'failed', 'ready', {
      reason: `retry ${attempt.attempt + 1}/${attempt.maxAttempts} after verification ${failure}`,
      actor: VERIFICATION_ACTOR,
    })
    return true
  }
}
