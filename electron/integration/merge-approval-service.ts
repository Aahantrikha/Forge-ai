import fs from 'node:fs'
import {
  MergeBindingSchema,
  type IntegrationRun,
  type MergeApproval,
  type MergeBinding,
  type MergeResult,
  type Workflow,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { systemClock, type Clock, type EventPublisher } from '../orchestration/ports'
import { EventOutbox, runInTransaction } from '../orchestration/task-state-machine'
import { WorkflowStateMachine } from '../orchestration/workflow-state-machine'
import type { ApprovalService } from '../security/approval-service'
import { computeDiffFacts } from '../verification/diff-facts'
import { COMMIT_SHA, isAncestor, listWorktrees, resolveCommit, runGit, samePath, statusEntries } from '../verification/git'
import { assertUserActor, stableHash, USER_ACTOR } from '../verification/verification-profile-service'

import { requireEligibleTasks } from './integration-service'

export const MERGE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000
export const MERGE_ACTOR = 'forge-merge'
/** Refusal reason when the target moved since integration (lead decision R8): integrate again. */
export const TARGET_MOVED_REINTEGRATE = 'target_moved_reintegrate'
const SAFE_BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\.lock(?:\/|$))[A-Za-z0-9._/-]{1,200}(?<![./])$/

export interface MergeApprovalServiceOptions {
  database: ForgeDatabase
  repositories: Repositories
  approvals: ApprovalService
  events?: EventPublisher
  clock?: Clock
}

export function hashMergeBinding(workflowId: string, integrationRunId: string, binding: MergeBinding): string {
  return stableHash({ kind: 'git_merge', workflowId, integrationRunId, binding })
}

function splitZ(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0)
}

/**
 * Paths a merge would write that collide with untracked or ignored files in
 * the target worktree (pure). `occupied` entries may be directories (ending
 * in '/', from `ls-files --directory`).
 */
export interface PathComparison {
  /** NTFS / APFS / core.ignorecase: `CFG/Local.json` and `cfg/local.json` are the same file. */
  caseInsensitive: boolean
  /** macOS / core.precomposeunicode: compare Unicode NFC forms. */
  normalizeUnicode: boolean
}

/** Comparison key for a repo-relative path under the given file-system semantics. */
export function pathKey(value: string, comparison: PathComparison): string {
  let key = value.replace(/\\/g, '/')
  if (comparison.normalizeUnicode) key = key.normalize('NFC')
  if (comparison.caseInsensitive) key = key.normalize('NFC').toLowerCase()
  return key
}

export function collidingPaths(
  touched: readonly string[],
  occupied: readonly string[],
  comparison: PathComparison = { caseInsensitive: false, normalizeUnicode: false }
): string[] {
  const hits = new Set<string>()
  const files = touched.map((file) => ({ file, key: pathKey(file, comparison) }))
  for (const entry of occupied) {
    const normalized = pathKey(entry, comparison)
    const asDir = normalized.endsWith('/') ? normalized : `${normalized}/`
    const bare = normalized.replace(/\/$/, '')
    for (const { file, key } of files) {
      // exact file, file inside an untracked/ignored directory, or an untracked/ignored file below a path the merge writes as a file
      if (key === bare || key.startsWith(asDir) || bare.startsWith(`${key}/`)) hits.add(file)
    }
  }
  return [...hits].sort()
}

async function gitBool(cwd: string, key: string): Promise<boolean> {
  const result = await runGit(cwd, ['config', '--type=bool', '--get', key], { allowFailure: true })
  return result.exitCode === 0 && result.stdout.trim() === 'true'
}

/**
 * How the target worktree's file system compares names. Case-insensitive on
 * Windows/macOS or when core.ignorecase is set; NFC-normalised on macOS or
 * when core.precomposeunicode is set. Errs towards treating more names as equal.
 */
export async function pathComparisonFor(worktreePath: string): Promise<PathComparison> {
  const platformInsensitive = process.platform === 'win32' || process.platform === 'darwin'
  return {
    caseInsensitive: platformInsensitive || (await gitBool(worktreePath, 'core.ignorecase')),
    normalizeUnicode: process.platform === 'darwin' || (await gitBool(worktreePath, 'core.precomposeunicode')),
  }
}

/**
 * Human merge approval bound to exact revisions:
 * {repoPath, sourceRef, sourceHeadSha, targetBranch, targetHeadSha, diffHash}.
 *
 * - Only actor 'user' (renderer IPC on behalf of the human) can approve,
 *   reject or execute; an agent never can.
 * - Any difference between the bound and the current values marks the
 *   approval stale (the shared approval is invalidated through
 *   ApprovalService, emitting approval:completed) and refuses.
 * - R8: the target head must equal the integration base, so the merged tree
 *   is exactly the tree the verification commands ran on; otherwise refuse
 *   with `target_moved_reintegrate` (IntegrationService.reintegrate).
 * - Checked-out target: the merge commit is built OFF-TREE (merge-tree +
 *   commit-tree, both parents), its tree must equal the verified integration
 *   tree; the worktree must be clean and no path the merge writes may exist
 *   there as an untracked or IGNORED file; the branch is then advanced with a
 *   fast-forward-only update, re-checking cleanliness immediately before.
 *   Nothing ever runs reset-style commands over user files.
 * - Target not checked out: compare-and-swap fast-forward of the ref only.
 * - Never pushes, never rewrites history, single use.
 */
export class MergeApprovalService {
  private readonly workflows: WorkflowStateMachine
  private readonly outbox: EventOutbox
  private readonly clock: Clock

  constructor(private readonly options: MergeApprovalServiceOptions) {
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

  /** One DB transaction; workflow events and approval events reach listeners only after it commits. */
  private tx<T>(fn: () => T): T {
    return this.options.approvals.withDeferredEvents(() => runInTransaction(this.options.database, this.outbox, fn))
  }

  private readyRun(workflow: Workflow): IntegrationRun {
    const run = this.repos.integration.latestRun(workflow.id)
    if (!run || run.status !== 'ready' || !run.branch || !run.diffHash) {
      throw new ForgeErrorImpl('CONFLICT', 'The workflow has no verified integration awaiting merge.', { workflowId: workflow.id })
    }
    return run
  }

  private requireWorkflow(workflowId: string): Workflow {
    const workflow = this.repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
    if (workflow.status !== 'awaiting_merge_approval') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}", expected "awaiting_merge_approval".`, { workflowId })
    }
    return workflow
  }

  private assertEligible(workflowId: string): void {
    this.requireWorkflow(workflowId)
    requireEligibleTasks(this.repos, workflowId)
  }

  /** Reads every value an approval is bound to from git, now. */
  async currentBinding(workflow: Workflow, run: IntegrationRun): Promise<MergeBinding> {
    const project = this.repos.projects.getById(workflow.projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: workflow.projectId })
    const repoPath = fs.realpathSync.native(project.path)
    const targetBranch = workflow.baseBranch ?? project.defaultBranch
    if (!targetBranch || !SAFE_BRANCH.test(targetBranch)) {
      throw new ForgeErrorImpl('CONFLICT', 'The workflow has no valid target branch.', { workflowId: workflow.id, targetBranch })
    }
    const sourceRef = `refs/heads/${run.branch}`
    const sourceHeadSha = await resolveCommit(repoPath, sourceRef)
    if (!sourceHeadSha) throw new ForgeErrorImpl('NOT_FOUND', 'Integration branch does not exist.', { sourceRef })
    if (sourceHeadSha !== run.headCommit) {
      throw new ForgeErrorImpl('CONFLICT', 'The integration branch no longer points to the verified source commit.', { sourceRef })
    }
    const targetHeadSha = await resolveCommit(repoPath, `refs/heads/${targetBranch}`)
    if (!targetHeadSha) throw new ForgeErrorImpl('NOT_FOUND', 'Target branch does not exist.', { targetBranch })
    const diffHash = (await computeDiffFacts(repoPath, run.baseCommit, sourceHeadSha)).diffHash
    this.assertEligible(workflow.id)
    return MergeBindingSchema.parse({ repoPath, sourceRef, sourceHeadSha, targetBranch, targetHeadSha, diffHash })
  }

  /** R8: the target must still be exactly the base the integration was built and verified on. */
  private assertTargetUnmoved(workflow: Workflow, run: IntegrationRun, binding: MergeBinding): void {
    if (binding.targetHeadSha !== run.baseCommit || (workflow.baseCommit && workflow.baseCommit !== run.baseCommit)) {
      throw new ForgeErrorImpl(
        'CONFLICT',
        `The target branch "${binding.targetBranch}" moved since integration (${run.baseCommit.slice(0, 12)} -> ${binding.targetHeadSha.slice(0, 12)}). Re-run integration on the new target head; the merged tree must be a verified tree.`,
        { reason: TARGET_MOVED_REINTEGRATE, integrationBase: run.baseCommit, targetHeadSha: binding.targetHeadSha }
      )
    }
  }

  /** Creates a pending `git_merge` approval for the current integration state. Older open requests become stale. */
  async requestApproval(workflowId: string, requestedBy = 'forge'): Promise<MergeApproval> {
    const workflow = this.requireWorkflow(workflowId)
    const run = this.readyRun(workflow)
    const binding = await this.currentBinding(workflow, run)
    if (binding.diffHash !== run.diffHash) {
      throw new ForgeErrorImpl('CONFLICT', 'The integration branch no longer matches the verified integration diff.', {
        workflowId,
        expected: run.diffHash,
        actual: binding.diffHash,
      })
    }
    this.assertTargetUnmoved(workflow, run, binding)
    const hash = hashMergeBinding(workflowId, run.id, binding)
    const changed = this.repos.verification.getRun(run.verificationRunId ?? '')?.changedFiles ?? []
    const overlapNote = run.overlaps.length
      ? ` ATTENTION: ${run.overlaps.length} file overlap(s) between tasks (${run.overlaps.map((overlap) => `${overlap.taskIds.join('+')}: ${overlap.files.join(', ')}`).join('; ').slice(0, 1_000)}).`
      : ''
    return this.tx(() => {
      this.assertEligible(workflowId)
      for (const open of this.repos.integration.listMergeApprovals(workflowId)) {
        if (open.status === 'pending' || open.status === 'approved') this.markStale(open, 'superseded by a newer merge approval request')
      }
      const approval = this.repos.approvals.create({
        workflowId,
        actionType: 'git_merge',
        requestedAction: `Merge ${binding.sourceRef} @ ${binding.sourceHeadSha.slice(0, 12)} into ${binding.targetBranch} @ ${binding.targetHeadSha.slice(0, 12)}`,
        reason: `Integration of workflow ${workflowId} passed verification; merging into the target branch requires explicit human approval.`,
        affectedFiles: changed.slice(0, 500),
        proposedCommand: `merge commit (parents ${binding.targetHeadSha.slice(0, 12)} + ${binding.sourceHeadSha.slice(0, 12)}) on ${binding.targetBranch} in ${binding.repoPath}; never pushed`,
        impact: `Merges ${changed.length} changed file(s) (diff sha256 ${binding.diffHash}) into ${binding.targetBranch}.${overlapNote}`,
        actionPayloadHash: hash,
        proposedPatchRef: run.diffArtifactId,
        requestedBy,
        expiresAt: this.clock.now() + MERGE_APPROVAL_TTL_MS,
      })
      return this.repos.integration.insertMergeApproval({ workflowId, integrationRunId: run.id, approvalId: approval.id, binding, bindingHash: hash, requestedBy })
    })
  }

  /** User decision. The binding is re-validated first; the shared approval and the merge row change atomically (R10). */
  async approve(mergeApprovalId: string, actor: string, note?: string): Promise<MergeApproval> {
    assertUserActor(actor, 'approve a merge')
    const record = this.requireMergeApproval(mergeApprovalId)
    if (record.status !== 'pending') throw new ForgeErrorImpl('CONFLICT', `Merge approval is "${record.status}".`, { mergeApprovalId })
    await this.assertCurrent(record)
    return this.tx(() => {
      this.assertEligible(record.workflowId)
      const decided = this.options.approvals.decide(record.approvalId, 'approved', USER_ACTOR, note ?? null, record.bindingHash)
      if (!decided || decided.status !== 'approved') {
        throw new ForgeErrorImpl('CONFLICT', 'The merge approval could not be recorded (expired or already decided).', { mergeApprovalId })
      }
      const approved = this.repos.integration.transitionMergeApproval(record.id, 'pending', 'approved', { decidedBy: USER_ACTOR })
      if (!approved) throw new ForgeErrorImpl('CONFLICT', 'Merge approval changed concurrently.', { mergeApprovalId })
      return approved
    })
  }

  reject(mergeApprovalId: string, actor: string, note?: string): MergeApproval {
    assertUserActor(actor, 'reject a merge')
    const record = this.requireMergeApproval(mergeApprovalId)
    return this.tx(() => {
      const rejected = this.repos.integration.transitionMergeApproval(record.id, ['pending', 'approved'], 'rejected', { decidedBy: USER_ACTOR })
      if (!rejected) throw new ForgeErrorImpl('CONFLICT', `Merge approval is "${record.status}".`, { mergeApprovalId })
      const current = this.repos.approvals.getById(record.approvalId)
      if (current?.status === 'pending') this.options.approvals.decide(record.approvalId, 'rejected', USER_ACTOR, note ?? null, record.bindingHash)
      // An already-approved decision cannot be re-decided: invalidate it so it can never be consumed.
      else this.options.approvals.invalidate(record.approvalId, 'merge rejected by user', USER_ACTOR)
      return rejected
    })
  }

  /** Executes an approved merge after re-reading every bound value. */
  async executeMerge(mergeApprovalId: string, actor: string): Promise<MergeResult> {
    assertUserActor(actor, 'execute a merge')
    const record = this.requireMergeApproval(mergeApprovalId)
    if (record.status !== 'approved') {
      throw new ForgeErrorImpl(record.status === 'stale' ? 'APPROVAL_REQUIRED' : 'CONFLICT', `Merge approval is "${record.status}"; a new approval is required.`, {
        mergeApprovalId,
        status: record.status,
      })
    }
    const approvalRow = this.repos.approvals.getById(record.approvalId)
    if (!this.options.approvals.isApproved(record.approvalId, record.bindingHash, 'git_merge') || approvalRow?.decidedBy !== USER_ACTOR) {
      this.markStale(record, 'the underlying approval is no longer a valid user approval (expired, consumed or altered)')
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'Merge approval is no longer valid; renew it.', { mergeApprovalId })
    }
    const binding = await this.assertCurrent(record)

    // Plan and refuse unsafe targets BEFORE consuming the approval.
    const target = (await listWorktrees(binding.repoPath)).find((entry) => entry.branch === `refs/heads/${binding.targetBranch}`)
    let mergeTree: string | null = null
    if (target) {
      mergeTree = await this.offTreeMerge(binding)
      await this.assertTargetWorktreeSafe(record.id, target.path, binding)
    } else if (!(await isAncestor(binding.repoPath, binding.targetHeadSha, binding.sourceHeadSha))) {
      throw new ForgeErrorImpl('CONFLICT', `The target branch "${binding.targetBranch}" is not checked out and cannot be fast-forwarded to the integration head. Check it out in a clean worktree so Forge can create a merge commit there.`, {
        mergeApprovalId,
      })
    }

    const mode: MergeResult['mode'] = target ? 'merge_in_worktree' : 'fast_forward'
    const commitSha = mergeTree ? await this.prepareMergeCommit(record, binding, mergeTree) : binding.sourceHeadSha
    const intent = { commitSha, mode, worktreePath: target?.path ?? null }

    // Record the exact intended ref value in the same transaction as consumption.
    // Restart recovery can confirm this result without re-running a merge.
    this.tx(() => {
      this.assertEligible(record.workflowId)
      const used = this.options.approvals.consume(record.approvalId, record.bindingHash, 'git_merge')
      const consumed = used && this.repos.integration.transitionMergeApproval(record.id, 'approved', 'consumed')
      if (!consumed) throw new ForgeErrorImpl('CONFLICT', 'Merge approval was already used.', { mergeApprovalId })
      this.repos.integration.recordMergeIntent(record.id, intent)
    })

    try {
      if (target) {
        await this.advanceCheckedOutTarget(record, target.path, binding, commitSha)
      } else {
        const checkedOut = (await listWorktrees(binding.repoPath)).some((entry) => entry.branch === `refs/heads/${binding.targetBranch}`)
        if (checkedOut) throw new ForgeErrorImpl('CONFLICT', 'The target branch was checked out after confirmation.', { mergeApprovalId })
        this.assertEligible(record.workflowId)
        // Compare-and-swap on the old ref prevents rewriting a moved branch.
        await runGit(binding.repoPath, ['update-ref', '-m', `forge: fast-forward ${binding.targetBranch} to integration ${binding.sourceHeadSha}`, `refs/heads/${binding.targetBranch}`, commitSha, binding.targetHeadSha])
      }
    } catch (error) {
      // The subprocess can fail or be interrupted after Git updates the ref.
      const confirmed = await this.reconcileConsumed(record)
      if (confirmed) return confirmed
      throw error
    }
    const confirmed = await this.reconcileConsumed(record)
    if (confirmed) return confirmed
    throw new ForgeErrorImpl('CONFLICT', 'Git did not leave the target at the approved result. Inspect the target and renew the approval.', { mergeApprovalId })
  }

  /** Reconcile interrupted merge state from Git. Recovery never mutates Git. */
  async recoverInterrupted(onError?: (error: unknown) => void): Promise<void> {
    for (const record of this.repos.integration.listUnconfirmedMergeApprovals()) {
      try {
        await this.reconcileConsumed(record, true)
      } catch (error) {
        if (!onError) throw error
        onError(error)
      }
    }
  }

  private async reconcileConsumed(record: MergeApproval, recovering = false): Promise<MergeResult | null> {
    const intent = this.repos.integration.getMergeIntent(record.id)
    const binding = record.binding
    const approval = this.repos.approvals.getById(record.approvalId)
    if (!intent || approval?.status !== 'consumed' || approval.actionType !== 'git_merge' || approval.decidedBy !== USER_ACTOR
      || approval.actionPayloadHash !== record.bindingHash
      || hashMergeBinding(record.workflowId, record.integrationRunId, binding) !== record.bindingHash) {
      return null
    }
    const head = await resolveCommit(binding.repoPath, `refs/heads/${binding.targetBranch}`)
    if (head !== intent.commitSha) {
      const reason = head === binding.targetHeadSha
        ? 'The target is still at the approved starting commit. Request a new merge approval.'
        : 'The target changed before the approved result could be confirmed.'
      this.repos.integration.transitionMergeApproval(record.id, 'consumed', 'stale', { staleReason: reason })
      return null
    }
    const workflow = this.repos.workflows.getById(record.workflowId)
    const run = this.repos.integration.latestRun(record.workflowId)
    if (!workflow || !['awaiting_merge_approval', 'failed'].includes(workflow.status) || run?.id !== record.integrationRunId || run.status !== 'ready') return null
    const invalidated = this.tx(() => {
      let reason = workflow.status === 'failed' ? workflow.failureReason ?? 'Workflow failed.' : null
      if (!reason) {
        try {
          requireEligibleTasks(this.repos, record.workflowId)
        } catch (error) {
          if (!(error instanceof ForgeErrorImpl) || error.code !== 'CONFLICT') throw error
          reason = error.message
        }
      }
      const completed = this.repos.integration.transitionMergeApproval(record.id, 'consumed', 'consumed', {
        mergeCommitSha: intent.commitSha,
        mergeMode: intent.mode,
        mergeWorktreePath: intent.worktreePath,
      })
      if (!completed) throw new ForgeErrorImpl('CONFLICT', 'Merge result changed concurrently.', { mergeApprovalId: record.id })
      if (reason) {
        const failureReason = `Git advanced the target to ${intent.commitSha}, but workflow acceptance failed. ${reason}`
        this.repos.integration.updateRun(record.integrationRunId, { status: 'error', failureReason })
        if (workflow.status === 'awaiting_merge_approval') {
          this.workflows.transition(record.workflowId, 'awaiting_merge_approval', 'failed', {
            actor: MERGE_ACTOR, reason: failureReason, patch: { failureReason, completedAt: this.clock.now() },
          })
        }
        return failureReason
      }
      this.repos.integration.updateRun(record.integrationRunId, { status: 'merged' })
      this.workflows.transition(record.workflowId, 'awaiting_merge_approval', 'completed', {
        actor: USER_ACTOR,
        reason: `merged into ${binding.targetBranch} as ${intent.commitSha} (${intent.mode})`,
        patch: { completedAt: this.clock.now() },
      })
      this.outbox.defer(this.repos.events.append({
        workflowId: record.workflowId,
        type: 'merge:completed',
        correlationId: record.id,
        payload: { mergeApprovalId: record.id, mergeSha: intent.commitSha, mode: intent.mode, targetBranch: binding.targetBranch },
      }))
    })
    if (invalidated) {
      if (recovering) return null
      throw new ForgeErrorImpl('CONFLICT', invalidated, { mergeApprovalId: record.id, mergeCommitSha: intent.commitSha })
    }
    return { mergeApprovalId: record.id, mergeCommitSha: intent.commitSha, mode: intent.mode, targetBranch: binding.targetBranch, worktreePath: intent.worktreePath }
  }

  /**
   * Computes the merge result without touching any worktree. Its tree must be
   * exactly the verified integration tree (guaranteed by R8; asserted here).
   */
  private async offTreeMerge(binding: MergeBinding): Promise<string> {
    const merged = await runGit(binding.repoPath, ['merge-tree', '--write-tree', '--no-messages', binding.targetHeadSha, binding.sourceHeadSha], { allowFailure: true })
    const tree = merged.stdout.trim().split(/\s+/)[0] ?? ''
    if (merged.exitCode !== 0 || !COMMIT_SHA.test(tree)) {
      throw new ForgeErrorImpl('CONFLICT', 'The integration does not merge cleanly into the target; nothing was changed. Re-run integration.', { exitCode: merged.exitCode })
    }
    const verifiedTree = (await runGit(binding.repoPath, ['rev-parse', '--verify', `${binding.sourceHeadSha}^{tree}`])).stdout.trim()
    if (tree !== verifiedTree) {
      throw new ForgeErrorImpl('CONFLICT', 'The merged tree differs from the verified integration tree; nothing was changed. Re-run integration.', {
        reason: TARGET_MOVED_REINTEGRATE,
        mergedTree: tree,
        verifiedTree,
      })
    }
    return tree
  }

  /**
   * The checked-out target must be clean, at the bound head, not mid-merge,
   * and no path the merge writes may exist as an untracked or IGNORED file
   * (git would silently overwrite ignored files). Pure refusal: changes nothing.
   */
  private async assertTargetWorktreeSafe(mergeApprovalId: string, worktreePath: string, binding: MergeBinding): Promise<void> {
    const refuse = (message: string, details: Record<string, unknown> = {}): never => {
      throw new ForgeErrorImpl('CONFLICT', `${message} Forge never touches uncommitted or ignored user files; nothing was changed.`, { mergeApprovalId, worktreePath, ...details })
    }
    const dirty = await statusEntries(worktreePath)
    if (dirty.length > 0) refuse(`The target branch "${binding.targetBranch}" is checked out at ${worktreePath} with uncommitted changes. Commit or stash them.`, { changes: dirty.length })
    const branch = await runGit(worktreePath, ['symbolic-ref', '--quiet', 'HEAD'], { allowFailure: true })
    if (branch.stdout.trim() !== `refs/heads/${binding.targetBranch}`) refuse('The approved branch is no longer checked out in this worktree.')
    if ((await resolveCommit(worktreePath, 'HEAD')) !== binding.targetHeadSha) refuse('The target worktree HEAD is not the approved target head.')
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD']) {
      if (await resolveCommit(worktreePath, marker)) refuse(`The target worktree has an operation in progress (${marker}).`)
    }
    const touched = splitZ((await runGit(worktreePath, ['diff', '--no-renames', '--name-only', '-z', binding.targetHeadSha, binding.sourceHeadSha, '--'])).stdout)
    const untracked = splitZ((await runGit(worktreePath, ['ls-files', '-z', '--others', '--exclude-standard'])).stdout)
    const ignored = splitZ((await runGit(worktreePath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])).stdout)
    const collisions = collidingPaths(touched, [...untracked, ...ignored], await pathComparisonFor(worktreePath))
    if (collisions.length > 0) {
      refuse(`The merge would overwrite untracked or ignored files in ${worktreePath}: ${collisions.slice(0, 20).join(', ')}. Move them away first.`, { collisions: collisions.slice(0, 200) })
    }
  }

  /** Creates and validates the merge commit without modifying refs or worktrees. */
  private async prepareMergeCommit(record: MergeApproval, binding: MergeBinding, tree: string): Promise<string> {
    const message = `Forge: merge workflow ${record.workflowId}\n\nIntegration ${binding.sourceRef} @ ${binding.sourceHeadSha}\nDiff sha256 ${binding.diffHash}\nApproved by ${USER_ACTOR} (approval ${record.approvalId})`
    const commit = (await runGit(binding.repoPath, ['commit-tree', tree, '-p', binding.targetHeadSha, '-p', binding.sourceHeadSha, '-m', message], { identity: true })).stdout.trim()
    if (!COMMIT_SHA.test(commit)) throw new ForgeErrorImpl('INTERNAL', 'commit-tree returned no commit.', {})
    const parents = (await runGit(binding.repoPath, ['rev-list', '--parents', '-n', '1', commit])).stdout.trim().split(/\s+/).slice(1)
    if (parents[0] !== binding.targetHeadSha || parents[1] !== binding.sourceHeadSha) {
      throw new ForgeErrorImpl('INTERNAL', 'Unexpected merge commit parents.', { commit, parents })
    }
    return commit
  }

  /** Advances the checked-out branch by fast-forward after a final safety check. */
  private async advanceCheckedOutTarget(record: MergeApproval, worktreePath: string, binding: MergeBinding, commit: string): Promise<void> {
    // R7: re-check immediately before touching the worktree.
    await this.assertTargetWorktreeSafe(record.id, worktreePath, binding)
    this.assertEligible(record.workflowId)
    // Writes the USER's worktree: normal attribute handling (eol, filters) exactly like the user's own git; hooks stay disabled.
    const advanced = await runGit(worktreePath, ['merge', '--ff-only', '--no-edit', '--no-verify', commit], { identity: true, allowFailure: true, attributes: 'repository' })
    const head = await resolveCommit(worktreePath, 'HEAD')
    if (advanced.exitCode !== 0 || head !== commit) {
      throw new ForgeErrorImpl('CONFLICT', 'The target branch could not be fast-forwarded to the prepared merge commit; the worktree was left as git left it (no reset was run). Inspect it and renew the approval.', {
        mergeApprovalId: record.id,
        stderr: advanced.stderr.slice(0, 2_000),
        head,
        commit,
      })
    }
  }

  /** Re-reads the bound values; any difference => stale + APPROVAL_REQUIRED; a moved target => target_moved_reintegrate. */
  private async assertCurrent(record: MergeApproval): Promise<MergeBinding> {
    if (hashMergeBinding(record.workflowId, record.integrationRunId, record.binding) !== record.bindingHash) {
      this.markStale(record, 'stored binding does not match its hash')
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'Merge approval binding was altered; renew it.', { mergeApprovalId: record.id })
    }
    let reason: string | null = null
    let current: MergeBinding | null = null
    let workflow: Workflow | null = null
    let run: IntegrationRun | null = null
    try {
      workflow = this.requireWorkflow(record.workflowId)
      run = this.readyRun(workflow)
      if (run.id !== record.integrationRunId) reason = 'a newer integration run exists'
      else current = await this.currentBinding(workflow, run)
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
    if (current) {
      const changed = (Object.keys(record.binding) as Array<keyof MergeBinding>).filter((key) => {
        if (key === 'repoPath') return !samePath(record.binding.repoPath, current!.repoPath)
        return record.binding[key] !== current![key]
      })
      if (changed.length > 0) {
        reason = changed.map((key) => `${key} changed (${String(record.binding[key]).slice(0, 16)} -> ${String(current![key]).slice(0, 16)})`).join('; ')
      }
    }
    if (current && workflow && run) {
      try {
        this.assertTargetUnmoved(workflow, run, current)
      } catch (error) {
        this.markStale(record, `${TARGET_MOVED_REINTEGRATE}: ${reason ?? 'target moved'}`)
        throw error
      }
    }
    if (reason) {
      this.markStale(record, reason)
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', `Merge approval is stale: ${reason}. Request and approve a new merge.`, { mergeApprovalId: record.id, staleReason: reason })
    }
    return current!
  }

  /** Marks the merge row stale and invalidates the shared approval through ApprovalService (emits approval:completed). */
  private markStale(record: MergeApproval, reason: string): void {
    this.tx(() => {
      this.repos.integration.transitionMergeApproval(record.id, ['pending', 'approved'], 'stale', { staleReason: reason.slice(0, 2_000) })
      this.options.approvals.invalidate(record.approvalId, `stale: ${reason}`.slice(0, 2_000), MERGE_ACTOR)
    })
  }

  private requireMergeApproval(id: string): MergeApproval {
    const record = this.repos.integration.getMergeApproval(id)
    if (!record) throw new ForgeErrorImpl('NOT_FOUND', 'Merge approval not found.', { mergeApprovalId: id })
    return record
  }
}
