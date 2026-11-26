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
import { isAncestor, listWorktrees, resolveCommit, runGit, samePath, statusEntries } from '../verification/git'
import { assertUserActor, stableHash, USER_ACTOR } from '../verification/verification-profile-service'

export const MERGE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000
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

/**
 * Human merge approval bound to exact revisions:
 * {repoPath, sourceRef, sourceHeadSha, targetBranch, targetHeadSha, diffHash}.
 *
 * - Only actor 'user' (the renderer IPC on behalf of the human) can approve
 *   or execute; an agent never can.
 * - executeMerge re-reads every bound value; ANY difference marks the
 *   approval stale (the shared approval row is expired) and refuses.
 * - The target branch must exist. If it is checked out in any worktree that
 *   worktree must be completely clean (user work is never touched) and the
 *   merge is `git merge --no-ff` there; otherwise only a fast-forward update
 *   (compare-and-swap on the ref) is allowed.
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
    const targetHeadSha = await resolveCommit(repoPath, `refs/heads/${targetBranch}`)
    if (!targetHeadSha) throw new ForgeErrorImpl('NOT_FOUND', 'Target branch does not exist.', { targetBranch })
    const diffHash = (await computeDiffFacts(repoPath, run.baseCommit, sourceHeadSha)).diffHash
    return MergeBindingSchema.parse({ repoPath, sourceRef, sourceHeadSha, targetBranch, targetHeadSha, diffHash })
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
    const hash = hashMergeBinding(workflowId, run.id, binding)
    const changed = this.repos.verification.getRun(run.verificationRunId ?? '')?.changedFiles ?? []
    const overlapNote = run.overlaps.length
      ? ` ATTENTION: ${run.overlaps.length} file overlap(s) between tasks (${run.overlaps.map((overlap) => `${overlap.taskIds.join('+')}: ${overlap.files.join(', ')}`).join('; ').slice(0, 1_000)}).`
      : ''
    return runInTransaction(this.options.database, this.outbox, () => {
      for (const open of this.repos.integration.listMergeApprovals(workflowId)) {
        if (open.status === 'pending' || open.status === 'approved') this.markStale(open, 'superseded by a newer merge approval request')
      }
      const approval = this.repos.approvals.create({
        workflowId,
        actionType: 'git_merge',
        requestedAction: `Merge ${binding.sourceRef} @ ${binding.sourceHeadSha.slice(0, 12)} into ${binding.targetBranch} @ ${binding.targetHeadSha.slice(0, 12)}`,
        reason: `Integration of workflow ${workflowId} passed verification; merging into the target branch requires explicit human approval.`,
        affectedFiles: changed.slice(0, 500),
        proposedCommand: `git merge --no-ff ${binding.sourceHeadSha} (into ${binding.targetBranch} in ${binding.repoPath}; never pushed)`,
        impact: `Merges ${changed.length} changed file(s) (diff sha256 ${binding.diffHash}) into ${binding.targetBranch}.${overlapNote}`,
        actionPayloadHash: hash,
        proposedPatchRef: run.diffArtifactId,
        requestedBy,
        expiresAt: this.clock.now() + MERGE_APPROVAL_TTL_MS,
      })
      return this.repos.integration.insertMergeApproval({ workflowId, integrationRunId: run.id, approvalId: approval.id, binding, bindingHash: hash, requestedBy })
    })
  }

  /** User decision. The binding is re-validated first: approving a stale request is impossible. */
  async approve(mergeApprovalId: string, actor: string, note?: string): Promise<MergeApproval> {
    assertUserActor(actor, 'approve a merge')
    const record = this.requireMergeApproval(mergeApprovalId)
    if (record.status !== 'pending') throw new ForgeErrorImpl('CONFLICT', `Merge approval is "${record.status}".`, { mergeApprovalId })
    await this.assertCurrent(record)
    const decided = this.options.approvals.decide(record.approvalId, 'approved', USER_ACTOR, note ?? null, record.bindingHash)
    if (!decided || decided.status !== 'approved') {
      throw new ForgeErrorImpl('CONFLICT', 'The merge approval could not be recorded (expired or already decided).', { mergeApprovalId })
    }
    const approved = this.repos.integration.transitionMergeApproval(record.id, 'pending', 'approved', { decidedBy: USER_ACTOR })
    if (!approved) throw new ForgeErrorImpl('CONFLICT', 'Merge approval changed concurrently.', { mergeApprovalId })
    return approved
  }

  reject(mergeApprovalId: string, actor: string, note?: string): MergeApproval {
    assertUserActor(actor, 'reject a merge')
    const record = this.requireMergeApproval(mergeApprovalId)
    this.options.approvals.decide(record.approvalId, 'rejected', USER_ACTOR, note ?? null, record.bindingHash)
    const rejected = this.repos.integration.transitionMergeApproval(record.id, ['pending', 'approved'], 'rejected', { decidedBy: USER_ACTOR })
    if (!rejected) throw new ForgeErrorImpl('CONFLICT', `Merge approval is "${record.status}".`, { mergeApprovalId })
    // An already-approved row cannot be re-decided; expire it so it can never be consumed.
    this.repos.integration.expireApproval(record.approvalId, 'merge rejected by user')
    return rejected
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

    // Decide the merge mode and refuse unsafe targets BEFORE consuming the approval.
    const target = (await listWorktrees(binding.repoPath)).find((entry) => entry.branch === `refs/heads/${binding.targetBranch}`)
    if (target) {
      const dirty = await statusEntries(target.path)
      if (dirty.length > 0) {
        throw new ForgeErrorImpl('CONFLICT', `The target branch "${binding.targetBranch}" is checked out at ${target.path} with uncommitted changes. Commit or stash them; Forge never touches uncommitted work.`, {
          mergeApprovalId,
          worktreePath: target.path,
          changes: dirty.length,
        })
      }
    } else if (!(await isAncestor(binding.repoPath, binding.targetHeadSha, binding.sourceHeadSha))) {
      throw new ForgeErrorImpl('CONFLICT', `The target branch "${binding.targetBranch}" is not checked out and cannot be fast-forwarded to the integration head. Check it out in a clean worktree so Forge can create a merge commit there.`, {
        mergeApprovalId,
      })
    }

    // Single use: consume first; a failure afterwards requires a new approval.
    const consumed = runInTransaction(this.options.database, this.outbox, () => {
      const used = this.options.approvals.consume(record.approvalId, record.bindingHash, 'git_merge')
      if (!used) return null
      return this.repos.integration.transitionMergeApproval(record.id, 'approved', 'consumed')
    })
    if (!consumed) throw new ForgeErrorImpl('CONFLICT', 'Merge approval was already used.', { mergeApprovalId })

    let mergeCommitSha: string
    let mode: MergeResult['mode']
    if (target) {
      const head = await resolveCommit(target.path, 'HEAD')
      if (head !== binding.targetHeadSha) throw new ForgeErrorImpl('CONFLICT', 'The target branch moved; nothing was merged. Renew the approval.', { mergeApprovalId })
      const message = `Forge: merge workflow ${record.workflowId}\n\nIntegration ${binding.sourceRef} @ ${binding.sourceHeadSha}\nDiff sha256 ${binding.diffHash}\nApproved by ${USER_ACTOR} (approval ${record.approvalId})`
      const merge = await runGit(target.path, ['merge', '--no-ff', '--no-edit', '--no-verify', '-m', message, binding.sourceHeadSha], { identity: true, allowFailure: true })
      if (merge.exitCode !== 0) {
        await runGit(target.path, ['merge', '--abort'], { allowFailure: true })
        throw new ForgeErrorImpl('CONFLICT', 'The merge into the target branch conflicted and was aborted; the target is unchanged. Re-integrate on the new target head.', {
          mergeApprovalId,
          stderr: merge.stderr.slice(0, 2_000),
        })
      }
      mergeCommitSha = (await resolveCommit(target.path, 'HEAD'))!
      const parents = (await runGit(target.path, ['rev-list', '--parents', '-n', '1', mergeCommitSha])).stdout.trim().split(/\s+/).slice(1)
      if (parents[0] !== binding.targetHeadSha || parents[1] !== binding.sourceHeadSha) {
        throw new ForgeErrorImpl('INTERNAL', 'Unexpected merge commit parents.', { mergeCommitSha, parents })
      }
      mode = 'merge_in_worktree'
    } else {
      // Fast-forward only, compare-and-swap on the old value: never rewrites history.
      await runGit(binding.repoPath, ['update-ref', '-m', `forge: fast-forward ${binding.targetBranch} to integration ${binding.sourceHeadSha}`, `refs/heads/${binding.targetBranch}`, binding.sourceHeadSha, binding.targetHeadSha])
      mergeCommitSha = binding.sourceHeadSha
      mode = 'fast_forward'
    }

    runInTransaction(this.options.database, this.outbox, () => {
      this.repos.integration.transitionMergeApproval(record.id, 'consumed', 'consumed', {
        mergeCommitSha,
        mergeMode: mode,
        mergeWorktreePath: target?.path ?? null,
      })
      this.repos.integration.updateRun(record.integrationRunId, { status: 'merged' })
      this.workflows.transition(record.workflowId, 'awaiting_merge_approval', 'completed', {
        actor: USER_ACTOR,
        reason: `merged into ${binding.targetBranch} as ${mergeCommitSha} (${mode})`,
        patch: { completedAt: this.clock.now() },
      })
    })
    return { mergeApprovalId: record.id, mergeCommitSha, mode, targetBranch: binding.targetBranch, worktreePath: target?.path ?? null }
  }

  /** Re-reads the bound values; any difference => stale + APPROVAL_REQUIRED. */
  private async assertCurrent(record: MergeApproval): Promise<MergeBinding> {
    if (hashMergeBinding(record.workflowId, record.integrationRunId, record.binding) !== record.bindingHash) {
      this.markStale(record, 'stored binding does not match its hash')
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', 'Merge approval binding was altered; renew it.', { mergeApprovalId: record.id })
    }
    let reason: string | null = null
    let current: MergeBinding | null = null
    try {
      const workflow = this.requireWorkflow(record.workflowId)
      const run = this.readyRun(workflow)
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
    if (reason) {
      this.markStale(record, reason)
      throw new ForgeErrorImpl('APPROVAL_REQUIRED', `Merge approval is stale: ${reason}. Request and approve a new merge.`, { mergeApprovalId: record.id, staleReason: reason })
    }
    return current!
  }

  private markStale(record: MergeApproval, reason: string): void {
    this.repos.integration.transitionMergeApproval(record.id, ['pending', 'approved'], 'stale', { staleReason: reason.slice(0, 2_000) })
    this.repos.integration.expireApproval(record.approvalId, `stale: ${reason}`.slice(0, 2_000))
  }

  private requireMergeApproval(id: string): MergeApproval {
    const record = this.repos.integration.getMergeApproval(id)
    if (!record) throw new ForgeErrorImpl('NOT_FOUND', 'Merge approval not found.', { mergeApprovalId: id })
    return record
  }
}
