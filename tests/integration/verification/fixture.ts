import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { DeliveryReportService } from '../../../electron/integration/delivery-report'
import { IntegrationService } from '../../../electron/integration/integration-service'
import { MergeApprovalService } from '../../../electron/integration/merge-approval-service'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import { VerificationArtifactStore } from '../../../electron/verification/artifact-store'
import { VerificationCommandRunner } from '../../../electron/verification/command-runner'
import type { AttemptResult, AttemptResultSource, ReviewerPort, ReviewerResponse, ReviewRequest, VerificationSubject } from '../../../electron/verification/ports'
import { VerificationProfileService } from '../../../electron/verification/verification-profile-service'
import { VerificationService } from '../../../electron/verification/verification-service'
import type { DispatchAttempt, Project, Task, VerificationCommand, VerificationProfile, Workflow, Worktree } from '../../../src/shared/domain'

/** Runs real git with a fixed test identity. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export const CHECK_SCRIPT = [
  "const fs = require('fs')",
  "if (fs.existsSync('FAIL_TESTS')) { console.error('unit tests failed: FAIL_TESTS present'); process.exit(1) }",
  "if (fs.existsSync('a.txt') && fs.existsSync('b.txt') && fs.readFileSync('a.txt', 'utf8').includes('INCOMPATIBLE') && fs.readFileSync('b.txt', 'utf8').includes('INCOMPATIBLE')) { console.error('integration incompatibility'); process.exit(2) }",
  "console.log('all checks passed')",
].join('\n')

export const CHECK_COMMAND: VerificationCommand = { name: 'unit tests', executable: 'node', args: ['check.js'], timeoutMs: 30_000 }

export type ReviewBehaviour = (request: ReviewRequest) => ReviewerResponse | Promise<ReviewerResponse>

export function metResponse(request: ReviewRequest, reviewerAgentId = 'reviewer-instance-1'): ReviewerResponse {
  return {
    reviewerAgentId,
    modelId: 'fake/reviewer',
    rawOutput: JSON.stringify({
      criteria: request.acceptanceCriteria.map((criterion) => ({ criterion, verdict: 'met', evidence: 'seen in diff' })),
      findings: [],
      overall: 'pass',
    }),
  }
}

/** Fake reviewer (tests only): records every request; behaviour is configurable. */
export class FakeReviewer implements ReviewerPort {
  readonly requests: ReviewRequest[] = []
  behaviour: ReviewBehaviour = (request) => metResponse(request)

  async review(request: ReviewRequest): Promise<ReviewerResponse> {
    this.requests.push(request)
    return this.behaviour(request)
  }
}

export class MapAttemptResults implements AttemptResultSource {
  readonly map = new Map<string, AttemptResult>()
  get(attemptId: string): AttemptResult | null {
    return this.map.get(attemptId) ?? null
  }
}

export interface PreparedTask {
  task: Task
  attempt: DispatchAttempt
  worktree: Worktree
  subject: VerificationSubject
  headCommit: string
}

export interface PrepareTaskInput {
  objective?: string
  fileOwnership: string[]
  acceptanceCriteria?: string[]
  /** path -> content (null deletes). */
  files: Record<string, string | null>
  dependencies?: string[]
  agentId?: string
  maxAttempts?: number
  earlierPolicyViolation?: boolean
  /** What the executor claims it changed (defaults to the real file list). */
  reportedFiles?: string[]
  /** Runs after `git add -A`, before the commit (e.g. stage a symlink entry via plumbing). */
  afterStage?: (worktreePath: string) => void
  /** Leave a file uncommitted in the worktree. */
  uncommitted?: Record<string, string>
}

export interface Fixture {
  base: string
  repo: string
  bogusRemote: string
  context: ForgeContext
  project: Project
  workflow: Workflow
  baseCommit: string
  approvals: ApprovalService
  policy: CommandPolicy
  execution: LocalExecutionService
  worktrees: WorktreeManager
  attemptResults: MapAttemptResults
  profiles: VerificationProfileService
  runner: VerificationCommandRunner
  artifacts: VerificationArtifactStore
  reviewer: FakeReviewer
  verification: VerificationService
  integration: IntegrationService
  merges: MergeApprovalService
  reports: DeliveryReportService
  approveProfile(commands?: VerificationCommand[]): VerificationProfile
  prepareTask(input: PrepareTaskInput): Promise<PreparedTask>
  refreshWorkflow(): Workflow
}

export async function withFixture<T>(fn: (fixture: Fixture) => Promise<T>, options: { checkoutBranch?: string; reviewer?: ReviewerPort; waitForEarlierAttempts?: (taskId: string, attemptNumber: number) => Promise<void> } = {}): Promise<T> {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-verify-')))
  const repo = path.join(base, 'repo')
  const bogusRemote = path.join(base, 'bogus-remote.git')
  fs.mkdirSync(repo, { recursive: true })
  git(repo, '-c', 'init.defaultBranch=main', 'init')
  git(repo, 'config', 'core.autocrlf', 'false')
  // Symlinks are materialised as plain files so tests can stage mode-120000 entries portably.
  git(repo, 'config', 'core.symlinks', 'false')
  // A remote that does not exist: any push/fetch attempt would fail or create it.
  git(repo, 'remote', 'add', 'origin', bogusRemote)
  fs.writeFileSync(path.join(repo, 'check.js'), `${CHECK_SCRIPT}\n`)
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n')
  fs.writeFileSync(path.join(repo, 'shared.txt'), Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n') + '\n')
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'initial')
  const baseCommit = git(repo, 'rev-parse', 'HEAD')
  if (options.checkoutBranch) git(repo, 'checkout', '-b', options.checkoutBranch)

  const context = createForgeContext(path.join(base, 'userData'))
  const { repositories, events, logger, database } = context
  const assignmentProfile = repositories.agentProfiles.create('coder', {
    name: 'Fixture Coder', role: 'backend', specialization: 'verification fixture',
    systemInstructions: 'Follow the task.', skills: [], model: null,
    toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file', 'run_command'],
    filesystem: { writableGlobs: [], readOnly: false },
    budgets: { tokenBudget: 100_000, timeoutMs: 600_000, maxRetries: 2 },
    maxConcurrentInstances: 1,
  }, false)
  const project = repositories.projects.upsert({ name: 'Demo', path: repo, defaultBranch: 'main' })
  let workflow = repositories.workflows.create({ projectId: project.id, objective: 'Verification flow', baseCommit, baseBranch: 'main' })
  repositories.workflows.transitionStatus(workflow.id, 'planning', 'awaiting_approval', { reason: 'test' })
  workflow = repositories.workflows.transitionStatus(workflow.id, 'awaiting_approval', 'executing', { reason: 'test' }).workflow

  const approvals = new ApprovalService(repositories, events)
  const policy = new CommandPolicy(approvals)
  const execution = new LocalExecutionService({
    repositories,
    events,
    logger,
    approvals,
    policy,
    artifactDirectory: path.join(base, 'execution-artifacts'),
    maxOutputBytes: 64 * 1024,
    defaultTimeoutMs: 30_000,
  })
  const worktrees = new WorktreeManager({ repositories, events, logger, approvals, rootDirectory: path.join(base, 'worktrees') })
  const attemptResults = new MapAttemptResults()
  const profiles = new VerificationProfileService({ database, repositories, approvals, commandPolicy: policy })
  const runner = new VerificationCommandRunner({ repositories, approvals, execution })
  const artifacts = new VerificationArtifactStore(repositories, path.join(base, 'verification-artifacts'))
  const reviewer = new FakeReviewer()
  const verification = new VerificationService({ database, repositories, profiles, runner, reviewer: options.reviewer ?? reviewer, attemptResults, artifacts, ...(options.waitForEarlierAttempts ? { waitForEarlierAttempts: options.waitForEarlierAttempts } : {}) })
  const integration = new IntegrationService({ database, repositories, worktrees, profiles, runner, artifacts })
  const merges = new MergeApprovalService({ database, repositories, approvals })
  const reports = new DeliveryReportService(repositories, artifacts, attemptResults)

  const fixture: Fixture = {
    base,
    repo,
    bogusRemote,
    context,
    project,
    workflow,
    baseCommit,
    approvals,
    policy,
    execution,
    worktrees,
    attemptResults,
    profiles,
    runner,
    artifacts,
    reviewer,
    verification,
    integration,
    merges,
    reports,
    approveProfile(commands = [CHECK_COMMAND]) {
      const profile = profiles.requestApproval({ projectId: project.id, workflowId: workflow.id, commands, requestedBy: 'detector' })
      return profiles.approve(profile.id, 'user')
    },
    async prepareTask(input) {
      const task = repositories.tasks.create({
        workflowId: workflow.id,
        objective: input.objective ?? `Change ${Object.keys(input.files).join(', ')}`,
        taskType: 'coding',
        acceptanceCriteria: input.acceptanceCriteria ?? ['The requested files are changed'],
        fileOwnership: input.fileOwnership,
        dependencies: input.dependencies ?? [],
        maxAttempts: input.maxAttempts ?? 3,
      })
      repositories.tasks.transitionStatus(task.id, 'pending', 'ready', { reason: 'test' })
      const worktree = await worktrees.create({ workflowId: workflow.id, taskId: task.id, sourceRepository: repo, baseRef: baseCommit })
      for (const [file, content] of Object.entries(input.files)) {
        const target = path.join(worktree.path, file)
        if (content === null) fs.rmSync(target, { force: true })
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, content)
        }
      }
      git(worktree.path, 'add', '-A')
      input.afterStage?.(worktree.path)
      git(worktree.path, 'commit', '-m', `task ${task.id}`)
      const headCommit = git(worktree.path, 'rev-parse', 'HEAD')
      for (const [file, content] of Object.entries(input.uncommitted ?? {})) fs.writeFileSync(path.join(worktree.path, file), content)

      const now = Date.now()
      const fresh = repositories.tasks.getById(task.id)!
      repositories.taskAssignments.insert({
        id: `asg-${task.id}`, workflowId: workflow.id, taskId: task.id,
        profile: assignmentProfile, mode: 'manual', source: 'user', actor: 'test',
        rationale: 'verification fixture', suggestedRole: null,
      })
      const claimInput = {
        workflowId: workflow.id,
        taskId: task.id,
        attempt: fresh.attemptCount + 1,
        assignmentId: `asg-${task.id}`,
        profileId: 'coder',
        profileVersion: 1,
        leaseOwner: 'test',
        leaseExpiresAt: now + 3_600_000,
        timeoutMs: 600_000,
        maxAttempts: input.maxAttempts ?? 3,
        deadlineAt: now + 3_600_000,
      }
      if (input.earlierPolicyViolation) {
        const prior = repositories.dispatch.insertClaimed(claimInput)
        repositories.dispatch.tryTransition(prior.id, 'claimed', 'failed', { failureClass: 'security_violation', finishedAt: now })
        claimInput.attempt++
      }
      const claimed = repositories.dispatch.insertClaimed(claimInput)
      repositories.tasks.transitionStatus(task.id, 'ready', 'running', { reason: 'test', patch: { attemptCount: claimed.attempt, worktreeId: worktree.id } })
      repositories.dispatch.tryTransition(claimed.id, 'claimed', 'running', { worktreeId: worktree.id, worktreePath: worktree.path })
      repositories.dispatch.recordAttemptAgent(claimed.id, {
        agentId: input.agentId ?? `implementer-${task.id}`,
        modelId: 'fake/implementer',
        baseCommit,
      })
      const attempt = repositories.dispatch.tryTransition(claimed.id, 'running', 'succeeded', { finishedAt: Date.now(), leaseExpiresAt: null })!
      repositories.tasks.transitionStatus(task.id, 'running', 'review', { reason: 'attempt succeeded' })
      attemptResults.map.set(attempt.id, {
        baseCommit,
        headCommit,
        changedFiles: input.reportedFiles ?? Object.keys(input.files),
        agentId: input.agentId ?? `implementer-${task.id}`,
        modelId: 'fake/implementer',
      })
      return { task: repositories.tasks.getById(task.id)!, attempt, worktree, subject: verification.subjectForAttempt(attempt.id), headCommit }
    },
    refreshWorkflow() {
      return repositories.workflows.getById(workflow.id)!
    },
  }

  try {
    return await fn(fixture)
  } finally {
    execution.dispose()
    disposeForgeContext(context)
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

/** sha256 of `git diff --binary --full-index` computed independently of Forge. */
export function independentDiffHash(cwd: string, base: string, head: string): string {
  const output = execFileSync(
    'git',
    ['-C', cwd, '-c', 'core.quotePath=false', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--binary', '--full-index', base, head, '--'],
    { windowsHide: true }
  )
  return createHash('sha256').update(output).digest('hex')
}
