import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { git, independentDiffHash, withFixture, type Fixture, type PrepareTaskInput } from '../verification/fixture'

const SHARED_LINES = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)

function sharedWith(changes: Record<number, string>): string {
  return SHARED_LINES.map((line, index) => changes[index + 1] ?? line).join('\n') + '\n'
}

/** Prepares + verifies tasks (fake reviewer approves) so the workflow reaches integration_review. */
async function verifiedTasks(f: Fixture, inputs: PrepareTaskInput[]): Promise<string[]> {
  const ids: string[] = []
  const prepared = []
  for (const input of inputs) prepared.push(await f.prepareTask(input))
  for (const entry of prepared) {
    const outcome = await f.verification.verifyTask(entry.subject)
    expect(outcome.passed, outcome.reason ?? '').toBe(true)
    ids.push(entry.task.id)
  }
  return ids
}

function remoteSnapshot(f: Fixture) {
  return {
    url: git(f.repo, 'config', '--get', 'remote.origin.url'),
    remoteRefs: git(f.repo, 'for-each-ref', 'refs/remotes'),
    bogusRemoteExists: fs.existsSync(f.bogusRemote),
  }
}

describe('IntegrationService (real git)', () => {
  it('two tasks conflicting on one file: conflict recorded, merge aborted, workflow blocked, repo state clean', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const [first, second] = await verifiedTasks(f, [
        { fileOwnership: ['shared.txt'], files: { 'shared.txt': sharedWith({ 5: 'FIRST' }) } },
        { fileOwnership: ['shared.txt'], files: { 'shared.txt': sharedWith({ 5: 'SECOND' }) } },
      ])
      expect(f.refreshWorkflow().status).toBe('integration_review')
      const mainBefore = git(f.repo, 'rev-parse', 'main')

      const outcome = await f.integration.integrate(f.workflow.id)

      expect(outcome.status).toBe('conflict')
      expect(outcome.conflict).toMatchObject({ taskIds: [first, second], files: ['shared.txt'] })
      expect(f.context.repositories.integration.listConflicts(f.workflow.id)).toHaveLength(1)
      expect(f.refreshWorkflow()).toMatchObject({ status: 'blocked' })
      expect(f.refreshWorkflow().failureReason).toContain('shared.txt')
      // never auto-resolved: integration worktree clean, at the first task's merge commit, no conflict markers
      const run = f.context.repositories.integration.getRun(outcome.runId)!
      expect(git(run.worktreePath!, 'status', '--porcelain')).toBe('')
      expect(run.mergedTasks.map((merged) => merged.taskId)).toEqual([first])
      expect(git(run.worktreePath!, 'rev-parse', 'HEAD')).toBe(run.mergedTasks[0].mergeCommit)
      expect(fs.readFileSync(path.join(run.worktreePath!, 'shared.txt'), 'utf8')).not.toContain('<<<<<<<')
      expect(fs.existsSync(path.join(run.worktreePath!, '.git', 'MERGE_HEAD'))).toBe(false)
      // the target branch and the user's checkout are untouched
      expect(git(f.repo, 'rev-parse', 'main')).toBe(mainBefore)
      expect(git(f.repo, 'status', '--porcelain')).toBe('')
      // the overlap was also flagged
      expect(outcome.overlaps).toEqual([{ taskIds: [first, second], files: ['shared.txt'] }])
    })
  }, 120_000)

  it('clean integration in dependency order => awaiting_merge_approval with the correct diffHash; overlaps flagged', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const [a, b] = await verifiedTasks(f, [
        { fileOwnership: ['shared.txt', 'a.txt'], files: { 'shared.txt': sharedWith({ 2: 'A edit' }), 'a.txt': 'A\n' } },
        { fileOwnership: ['shared.txt', 'b.txt'], files: { 'shared.txt': sharedWith({ 28: 'B edit' }), 'b.txt': 'B\n' } },
      ])
      expect(f.refreshWorkflow().status).toBe('integration_review')
      // `a` was created first but depends on `b`: dependency order must merge b first.
      f.context.database.db.prepare('UPDATE tasks SET dependencies = ? WHERE id = ?').run(JSON.stringify([b]), a)

      const outcome = await f.integration.integrate(f.workflow.id)
      expect(outcome.status, outcome.reason ?? '').toBe('ready')
      expect(f.refreshWorkflow().status).toBe('awaiting_merge_approval')
      const run = f.context.repositories.integration.getRun(outcome.runId)!
      expect(run.mergeOrder).toEqual([b, a])
      expect(run.mergedTasks.map((merged) => merged.taskId)).toEqual([b, a])
      expect(run.branch).toBe(`forge/${f.workflow.id}/integration`)
      expect(outcome.diffHash).toBe(independentDiffHash(f.repo, f.baseCommit, run.headCommit!))
      expect(outcome.overlaps).toEqual([{ taskIds: [b, a], files: ['shared.txt'] }])
      // merges are real --no-ff merge commits by the Forge identity
      for (const merged of run.mergedTasks) {
        expect(git(f.repo, 'rev-list', '--parents', '-n', '1', merged.mergeCommit).split(' ')).toHaveLength(3)
        expect(git(f.repo, 'log', '-1', '--format=%an <%ae>', merged.mergeCommit)).toBe('Forge AI <forge-ai@localhost>')
      }
      const merged = fs.readFileSync(path.join(run.worktreePath!, 'shared.txt'), 'utf8')
      expect(merged).toContain('A edit')
      expect(merged).toContain('B edit')
      // integration verification ran the approved commands on the integrated tree
      const verification = f.context.repositories.verification.getRun(run.verificationRunId!)!
      expect(verification).toMatchObject({ scope: 'integration', status: 'passed', headCommit: run.headCommit })
      expect(f.context.repositories.verification.listChecks(verification.id).filter((check) => check.kind === 'command').map((check) => check.exitCode)).toEqual([0])
    })
  }, 120_000)

  it('verification failure on the integrated tree blocks the workflow', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      await verifiedTasks(f, [
        { fileOwnership: ['a.txt'], files: { 'a.txt': 'INCOMPATIBLE\n' } },
        { fileOwnership: ['b.txt'], files: { 'b.txt': 'INCOMPATIBLE\n' } },
      ])
      const outcome = await f.integration.integrate(f.workflow.id)
      expect(outcome.status).toBe('verification_failed')
      expect(f.refreshWorkflow().status).toBe('blocked')
      const run = f.context.repositories.integration.getRun(outcome.runId)!
      const checks = f.context.repositories.verification.listChecks(run.verificationRunId!)
      expect(checks.find((check) => check.kind === 'command')).toMatchObject({ status: 'failed', exitCode: 2 })
    })
  }, 120_000)
})

async function readyForMerge(f: Fixture): Promise<void> {
  f.approveProfile()
  await verifiedTasks(f, [
    { fileOwnership: ['a.txt'], files: { 'a.txt': 'A\n' } },
    { fileOwnership: ['b.txt'], files: { 'b.txt': 'B\n' } },
  ])
  const outcome = await f.integration.integrate(f.workflow.id)
  expect(outcome.status, outcome.reason ?? '').toBe('ready')
}

describe('MergeApprovalService (real git)', () => {
  it('approval, then the target branch moves => stale => refused => re-approval works; never pushes', async () => {
    await withFixture(async (f) => {
      await readyForMerge(f)
      const remoteBefore = remoteSnapshot(f)
      const request = await f.merges.requestApproval(f.workflow.id)
      expect(request.binding).toMatchObject({ targetBranch: 'main', sourceRef: `refs/heads/forge/${f.workflow.id}/integration`, targetHeadSha: f.baseCommit })
      expect(f.context.repositories.approvals.getById(request.approvalId)).toMatchObject({ actionType: 'git_merge', actionPayloadHash: request.bindingHash, status: 'pending' })
      await f.merges.approve(request.id, 'user')

      // The user commits on main after approving.
      fs.writeFileSync(path.join(f.repo, 'README.md'), '# demo\nuser change\n')
      git(f.repo, 'commit', '-am', 'user work on main')
      const movedMain = git(f.repo, 'rev-parse', 'main')

      await expect(f.merges.executeMerge(request.id, 'user')).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
      const stale = f.context.repositories.integration.getMergeApproval(request.id)!
      expect(stale.status).toBe('stale')
      expect(stale.staleReason).toContain('targetHeadSha')
      expect(f.context.repositories.approvals.getById(request.approvalId)!.status).toBe('expired')
      expect(git(f.repo, 'rev-parse', 'main')).toBe(movedMain)
      await expect(f.merges.executeMerge(request.id, 'user')).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })

      // Renewed approval binds the new target head and succeeds.
      const renewed = await f.merges.requestApproval(f.workflow.id)
      expect(renewed.binding.targetHeadSha).toBe(movedMain)
      await f.merges.approve(renewed.id, 'user')
      const result = await f.merges.executeMerge(renewed.id, 'user')
      expect(result.mode).toBe('merge_in_worktree')
      expect(git(f.repo, 'rev-parse', 'main')).toBe(result.mergeCommitSha)
      expect(git(f.repo, 'rev-list', '--parents', '-n', '1', result.mergeCommitSha).split(' ').slice(1)).toEqual([movedMain, renewed.binding.sourceHeadSha])
      expect(fs.readFileSync(path.join(f.repo, 'a.txt'), 'utf8')).toBe('A\n')
      expect(fs.readFileSync(path.join(f.repo, 'README.md'), 'utf8')).toContain('user change')
      expect(f.refreshWorkflow().status).toBe('completed')
      expect(f.context.repositories.integration.getMergeApproval(renewed.id)).toMatchObject({ status: 'consumed', mergeCommitSha: result.mergeCommitSha })
      expect(f.context.repositories.approvals.getById(renewed.approvalId)!.status).toBe('consumed')

      // Single use.
      await expect(f.merges.executeMerge(renewed.id, 'user')).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(f.merges.approve(renewed.id, 'user')).rejects.toMatchObject({ code: 'CONFLICT' })

      // No remote operation ever happened.
      expect(remoteSnapshot(f)).toEqual(remoteBefore)
      expect(remoteBefore.bogusRemoteExists).toBe(false)
      expect(remoteBefore.remoteRefs).toBe('')
    })
  }, 180_000)

  it('approval, then the integration branch changes => stale', async () => {
    await withFixture(async (f) => {
      await readyForMerge(f)
      const request = await f.merges.requestApproval(f.workflow.id)
      await f.merges.approve(request.id, 'user')
      const run = f.context.repositories.integration.latestRun(f.workflow.id)!
      fs.writeFileSync(path.join(run.worktreePath!, 'sneaky.txt'), 'x\n')
      git(run.worktreePath!, 'add', 'sneaky.txt')
      git(run.worktreePath!, 'commit', '-m', 'unverified change on the integration branch')
      const mainBefore = git(f.repo, 'rev-parse', 'main')
      await expect(f.merges.executeMerge(request.id, 'user')).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
      const stale = f.context.repositories.integration.getMergeApproval(request.id)!
      expect(stale.status).toBe('stale')
      expect(stale.staleReason).toMatch(/sourceHeadSha|diffHash/)
      expect(git(f.repo, 'rev-parse', 'main')).toBe(mainBefore)
      // A new request is refused too: the branch no longer matches the verified integration diff.
      await expect(f.merges.requestApproval(f.workflow.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    })
  }, 180_000)

  it('dirty target worktree => refused, user changes untouched, approval not consumed', async () => {
    await withFixture(async (f) => {
      await readyForMerge(f)
      const request = await f.merges.requestApproval(f.workflow.id)
      await f.merges.approve(request.id, 'user')
      fs.writeFileSync(path.join(f.repo, 'README.md'), '# demo\nUNCOMMITTED USER EDIT\n')
      fs.writeFileSync(path.join(f.repo, 'notes.txt'), 'untracked user notes\n')
      const mainBefore = git(f.repo, 'rev-parse', 'main')

      await expect(f.merges.executeMerge(request.id, 'user')).rejects.toMatchObject({ code: 'CONFLICT' })

      expect(fs.readFileSync(path.join(f.repo, 'README.md'), 'utf8')).toBe('# demo\nUNCOMMITTED USER EDIT\n')
      expect(fs.readFileSync(path.join(f.repo, 'notes.txt'), 'utf8')).toBe('untracked user notes\n')
      expect(fs.existsSync(path.join(f.repo, 'a.txt'))).toBe(false)
      expect(git(f.repo, 'rev-parse', 'main')).toBe(mainBefore)
      expect(f.context.repositories.integration.getMergeApproval(request.id)!.status).toBe('approved')
      expect(f.context.repositories.approvals.getById(request.approvalId)!.status).toBe('approved')
      expect(f.refreshWorkflow().status).toBe('awaiting_merge_approval')
    })
  }, 180_000)

  it('only the user can approve or execute; agents and Forge actors cannot', async () => {
    await withFixture(async (f) => {
      await readyForMerge(f)
      const request = await f.merges.requestApproval(f.workflow.id)
      for (const actor of ['agent-impl-1', 'forge-verification', 'forge-integration', 'User']) {
        await expect(f.merges.approve(request.id, actor)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      }
      expect(f.context.repositories.integration.getMergeApproval(request.id)!.status).toBe('pending')
      await expect(f.merges.executeMerge(request.id, 'user')).rejects.toMatchObject({ code: 'CONFLICT' }) // not approved yet
      await f.merges.approve(request.id, 'user')
      await expect(f.merges.executeMerge(request.id, 'agent-impl-1')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      // An approval decided by anyone but the user (e.g. written straight through ApprovalService) is not honoured.
      const other = await f.merges.requestApproval(f.workflow.id)
      f.approvals.decide(other.approvalId, 'approved', 'agent-impl-1', null, other.bindingHash)
      f.context.database.db.prepare("UPDATE merge_approvals SET status = 'approved' WHERE id = ?").run(other.id)
      await expect(f.merges.executeMerge(other.id, 'user')).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
      expect(git(f.repo, 'rev-parse', 'main')).toBe(f.baseCommit)

      // A user rejection after approval kills the approval for good.
      const third = await f.merges.requestApproval(f.workflow.id)
      await f.merges.approve(third.id, 'user')
      f.merges.reject(third.id, 'user')
      expect(f.context.repositories.approvals.getById(third.approvalId)!.status).toBe('expired')
      await expect(f.merges.executeMerge(third.id, 'user')).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(git(f.repo, 'rev-parse', 'main')).toBe(f.baseCommit)
    })
  }, 180_000)

  it('target not checked out: fast-forward only (no history rewrite), and a delivery report is produced', async () => {
    await withFixture(
      async (f) => {
        await readyForMerge(f)
        expect(git(f.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('dev')
        const request = await f.merges.requestApproval(f.workflow.id)
        await f.merges.approve(request.id, 'user')
        const result = await f.merges.executeMerge(request.id, 'user')
        expect(result).toMatchObject({ mode: 'fast_forward', worktreePath: null })
        expect(git(f.repo, 'rev-parse', 'main')).toBe(request.binding.sourceHeadSha)
        expect(git(f.repo, 'merge-base', '--is-ancestor', f.baseCommit, 'main')).toBe('')
        expect(git(f.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('dev')

        const report = f.reports.generate(f.workflow.id)
        const json = report.json as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
        expect(json.merge).toMatchObject({ mergeCommitSha: result.mergeCommitSha, mode: 'fast_forward', targetBranch: 'main' })
        expect(json.tasks).toHaveLength(2)
        expect(json.tasks[0].assignments).toEqual([])
        expect(json.tasks[0].attempts[0]).toMatchObject({ profile: 'coder@1', state: 'succeeded', modelId: 'fake/implementer' })
        expect(json.verification.filter((run: { scope: string; status: string }) => run.scope === 'task' && run.status === 'passed')).toHaveLength(2)
        expect(json.verification.find((run: { scope: string }) => run.scope === 'integration').checks.length).toBeGreaterThan(0)
        expect(json.approvals.find((approval: { actionType: string }) => approval.actionType === 'git_merge')).toMatchObject({ status: 'consumed', decidedBy: 'user', hash: request.bindingHash })
        expect(json.approvals.find((approval: { actionType: string }) => approval.actionType === 'config_change')).toMatchObject({ status: 'approved', decidedBy: 'user' })
        expect(report.markdown).toContain('## Merge')
        expect(report.markdown).toContain(result.mergeCommitSha)
        expect(report.markdown).toContain('Nothing was pushed.')
        expect(fs.readFileSync(report.jsonArtifact.filePath, 'utf8')).toContain(result.mergeCommitSha)
        expect(f.context.repositories.artifacts.getById(report.markdownArtifact.id)!.kind).toBe('summary')
      },
      { checkoutBranch: 'dev' }
    )
  }, 180_000)

  it('target not checked out and diverged: refused (never force-updated)', async () => {
    await withFixture(
      async (f) => {
        await readyForMerge(f)
        // main diverges while not checked out (commit on main via a temporary worktree-free plumbing commit)
        const tree = git(f.repo, 'rev-parse', `${f.baseCommit}^{tree}`)
        const diverged = git(f.repo, 'commit-tree', tree, '-p', f.baseCommit, '-m', 'diverged')
        git(f.repo, 'update-ref', 'refs/heads/main', diverged)
        const request = await f.merges.requestApproval(f.workflow.id)
        await f.merges.approve(request.id, 'user')
        await expect(f.merges.executeMerge(request.id, 'user')).rejects.toMatchObject({ code: 'CONFLICT' })
        expect(git(f.repo, 'rev-parse', 'main')).toBe(diverged)
        expect(f.context.repositories.integration.getMergeApproval(request.id)!.status).toBe('approved')
      },
      { checkoutBranch: 'dev' }
    )
  }, 180_000)
})
