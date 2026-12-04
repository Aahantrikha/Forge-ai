import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { ApprovalService } from '../../../electron/security/approval-service'
import type { CreateWorktreeInput, ForgeEvent } from '../../../src/shared/domain'
import { createGitFixture, removeDirectoryWithRetry, runGit, type GitFixture } from './git-fixture'

interface Harness {
  base: string
  source: string
  worktreeRoot: string
  workflowId: string
  context: ForgeContext
  manager: WorktreeManager
  approvals: ApprovalService
  sourceGit: GitFixture
  events: ForgeEvent[]
  cleanup(): Promise<void>
}

const harnesses: Harness[] = []

async function makeHarness(): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-worktree-manager-'))
  const source = path.join(base, 'source')
  const worktreeRoot = path.join(base, 'managed-worktrees')
  fs.mkdirSync(source, { recursive: true })
  fs.mkdirSync(worktreeRoot, { recursive: true })

  const sourceGit = await createGitFixture(source)
  const context = createForgeContext(path.join(base, 'user-data'))
  const project = context.repositories.projects.upsert({ name: 'Fixture', path: source })
  const workflowId = 'wf-worktree-integration'
  context.repositories.workflows.create({ id: workflowId, projectId: project.id, objective: 'worktree integration' })

  const approvals = new ApprovalService(context.repositories, context.events)
  const manager = new WorktreeManager({
    repositories: context.repositories,
    events: context.events,
    logger: context.logger,
    approvals,
    rootDirectory: worktreeRoot,
    gitTimeoutMs: 10_000,
  })

  const events: ForgeEvent[] = []
  const unsubscribe = context.events.on('*', (event) => events.push(event))

  const harness: Harness = {
    base,
    source,
    worktreeRoot,
    workflowId,
    context,
    manager,
    approvals,
    sourceGit,
    events,
    cleanup: async () => {
      unsubscribe()
      disposeForgeContext(context)
      await removeDirectoryWithRetry(base)
    },
  }
  harnesses.push(harness)
  return harness
}

function eventsOf(harness: Harness, type: ForgeEvent['type']): ForgeEvent[] {
  return harness.events.filter((event) => event.type === type)
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup()
  }
})

describe('WorktreeManager integration', () => {
  it('does not run configured repository hooks while creating a worktree', async () => {
    const harness = await makeHarness()
    const { manager, source, sourceGit, worktreeRoot } = harness
    const hookDirectory = path.join(harness.base, 'repository-hooks')
    const marker = path.join(hookDirectory, 'post-checkout-ran')
    fs.mkdirSync(hookDirectory, { recursive: true })
    const quoteShell = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    const hookPath = path.join(hookDirectory, 'post-checkout')
    fs.writeFileSync(hookPath, `#!/bin/sh\nprintf ran > ${quoteShell(marker.replace(/\\/g, '/'))}\n`, 'utf8')
    if (process.platform !== 'win32') fs.chmodSync(hookPath, 0o755)
    await sourceGit.git('config', 'core.hooksPath', hookDirectory)

    const worktree = await manager.create({ sourceRepository: source, branch: 'feature/no-hook' })

    expect(worktree.path.startsWith(`${worktreeRoot}${path.sep}`)).toBe(true)
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('creates a real git worktree, persists it, and emits worktree:created', async () => {
    const harness = await makeHarness()
    const { manager, source, worktreeRoot, workflowId } = harness

    const worktree = await manager.create({
      workflowId,
      sourceRepository: source,
      branch: 'feature/initial',
    })

    expect(worktree.branch).toBe('feature/initial')
    expect(worktree.workflowId).toBe(workflowId)
    expect(worktree.sourceRepository).toBe(fs.realpathSync.native(source))
    expect(worktree.path.startsWith(`${worktreeRoot}${path.sep}`)).toBe(true)
    expect(worktree.baseCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(worktree.status).toBe('active')
    expect(worktree.gitState).toBe('clean')
    expect(fs.existsSync(path.join(worktree.path, 'README.md'))).toBe(true)
    expect(await harness.sourceGit.git('worktree', 'list', '--porcelain')).toContain('feature/initial')

    expect(eventsOf(harness, 'worktree:created')).toHaveLength(1)
    expect(eventsOf(harness, 'worktree:created')[0].payload).toEqual({
      worktreeId: worktree.id,
      sourceRepository: worktree.sourceRepository,
      path: worktree.path,
      branch: worktree.branch,
      baseCommit: worktree.baseCommit,
      workflowId,
      agentId: null,
      taskId: null,
    })

    expect((await manager.list()).map((item) => item.id)).toContain(worktree.id)
    const inspection = await manager.inspect(worktree.id)
    expect(inspection).toMatchObject({
      worktreeId: worktree.id,
      branch: 'feature/initial',
      gitState: 'clean',
      hasChanges: false,
      modified: [],
      untracked: [],
      conflicted: [],
    })
  })

  it('generates sanitized, collision-free branches and rejects unsafe ones', async () => {
    const harness = await makeHarness()
    const { context, manager, source, workflowId } = harness
    context.repositories.agents.create({
      id: 'agent-alpha',
      workflowId,
      role: 'coder',
      systemInstructions: 'test agent',
      modelConfig: { providerId: 'opencode', modelId: 'test-model' },
      workingDirectory: source,
    })

    const first = await manager.create({ workflowId, agentId: 'agent-alpha', sourceRepository: source })
    const second = await manager.create({ workflowId, agentId: 'agent-alpha', sourceRepository: source })
    expect(first.branch).toBe(`forge/${workflowId}/agent-alpha`)
    expect(second.branch).toBe(`forge/${workflowId}/agent-alpha-2`)

    await harness.sourceGit.git('branch', 'custom/taken')
    await expect(manager.create({ sourceRepository: source, branch: 'custom/taken' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })

    const unsafeBranches = [
      '../escape',
      '-leading-dash',
      'refs/heads/nested',
      'has space',
      'back\\slash',
      'reflog@{1}',
      'locked.lock',
      'double..dot',
      'control\nchar',
    ]
    for (const branch of unsafeBranches) {
      await expect(manager.create({ sourceRepository: source, branch })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      })
    }
  })

  it('rejects non-git, traversal, and relative source paths and ignores supplied target paths', async () => {
    const harness = await makeHarness()
    const { manager, source, base } = harness
    const plainDirectory = path.join(base, 'plain-directory')
    fs.mkdirSync(plainDirectory, { recursive: true })

    await expect(manager.create({ sourceRepository: plainDirectory })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(manager.create({ sourceRepository: path.join(base, 'missing-repo') })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(manager.create({ sourceRepository: 'relative/repo' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    })
    await expect(
      manager.create({ sourceRepository: `${source}${path.sep}..${path.sep}source` })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(manager.create({ sourceRepository: source, baseRef: '../bad' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    })

    const arbitraryTarget = path.join(base, 'arbitrary-target')
    await expect(
      manager.create({
        sourceRepository: source,
        path: arbitraryTarget,
      } as CreateWorktreeInput & { path: string })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    expect(fs.existsSync(arbitraryTarget)).toBe(false)
  })

  it('detects modified and untracked files, updates state once, and returns a unified diff', async () => {
    const harness = await makeHarness()
    const { context, manager, source } = harness
    const worktree = await manager.create({ sourceRepository: source, branch: 'feature/status' })

    fs.writeFileSync(path.join(worktree.path, 'README.md'), 'changed\n', 'utf-8')
    fs.writeFileSync(path.join(worktree.path, 'notes.txt'), 'untracked\n', 'utf-8')

    const inspection = await manager.getStatus(worktree.id)
    expect(inspection.hasChanges).toBe(true)
    expect(inspection.gitState).toBe('modified')
    expect(inspection.modified.map((change) => change.path)).toContain('README.md')
    expect(inspection.untracked.map((change) => change.path)).toContain('notes.txt')

    const record = context.repositories.worktrees.getById(worktree.id)
    expect(record).toMatchObject({ status: 'modified', gitState: 'modified' })
    expect(eventsOf(harness, 'worktree:modified')).toHaveLength(1)
    await manager.inspect(worktree.id)
    expect(eventsOf(harness, 'worktree:modified')).toHaveLength(1)

    const diff = await manager.getDiff(worktree.id)
    expect(diff.diff).toContain('diff --git a/README.md b/README.md')
    expect(diff.diff).toContain('-initial')
    expect(diff.diff).toContain('+changed')
    expect(diff.files.map((change) => change.path)).toContain('README.md')

    const credential = ['AKIA', 'Q7XZ', 'R2LM', 'N4PB', 'W8KD'].join('')
    fs.writeFileSync(path.join(worktree.path, 'README.md'), credential + '\n', 'utf-8')
    const protectedDiff = await manager.getDiff(worktree.id)
    expect(protectedDiff.diff).toMatch(/withheld/i)
    expect(protectedDiff.diff).not.toContain(credential)
    expect(protectedDiff.files).toEqual([{ path: 'README.md', status: 'M' }])
  })

  it('lists only registered paths that are still real git worktrees', async () => {
    const harness = await makeHarness()
    const { manager, source } = harness
    const first = await manager.create({ sourceRepository: source, branch: 'feature/first' })
    const second = await manager.create({ sourceRepository: source, branch: 'feature/second' })

    const listedBefore = (await manager.list()).map((item) => item.id)
    expect(listedBefore).toHaveLength(2)
    expect(listedBefore).toContain(first.id)
    expect(listedBefore).toContain(second.id)

    await harness.sourceGit.git('worktree', 'remove', first.path)

    const listedAfter = (await manager.list()).map((item) => item.id)
    expect(listedAfter).not.toContain(first.id)
    expect(listedAfter).toContain(second.id)
    await expect(manager.inspect(first.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('refuses dirty cleanup without force and performs authorized cleanup with force', async () => {
    const harness = await makeHarness()
    const { context, manager, source, workflowId, approvals } = harness
    const worktree = await manager.create({
      sourceRepository: source,
      branch: 'feature/dirty',
      workflowId,
    })

    fs.writeFileSync(path.join(worktree.path, 'README.md'), 'dirty\n', 'utf-8')
    await expect(manager.requestCleanup(worktree.id)).rejects.toMatchObject({ code: 'CONFLICT' })

    expect(fs.existsSync(worktree.path)).toBe(true)
    expect(context.repositories.worktrees.getById(worktree.id)?.status).not.toBe('removed')
    expect(eventsOf(harness, 'worktree:cleanup_requested')).toHaveLength(1)
    expect(eventsOf(harness, 'worktree:cleanup_completed')).toHaveLength(0)
    expect(await harness.sourceGit.git('branch', '--list', 'feature/dirty')).toContain('feature/dirty')

    await runGit(worktree.path, 'add', '-A')
    await runGit(worktree.path, 'commit', '--quiet', '-m', 'worktree commit')

    await expect(manager.requestCleanup(worktree.id, { force: true })).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
    })
    const pending = context.repositories.approvals.listPending()[0]
    expect(pending).toMatchObject({ actionType: 'worktree_cleanup', status: 'pending' })
    approvals.decide(pending.id, 'approved', 'user', null, pending.actionPayloadHash)

    const removed = await manager.requestCleanup(worktree.id, {
      force: true,
      approvalId: pending.id,
    })
    expect(removed.status).toBe('removed')
    expect(removed.removedAt).toEqual(expect.any(Number))
    expect(fs.existsSync(worktree.path)).toBe(false)
    expect(await harness.sourceGit.git('branch', '--list', 'feature/dirty')).toBe('')

    expect(eventsOf(harness, 'worktree:cleanup_completed')).toHaveLength(1)
    expect(eventsOf(harness, 'worktree:cleanup_completed')[0].payload).toMatchObject({
      worktreeId: worktree.id,
      branch: 'feature/dirty',
      force: true,
    })
    expect((await manager.list()).map((item) => item.id)).not.toContain(worktree.id)
  })

  it('rejects registered paths outside the managed root', async () => {
    const harness = await makeHarness()
    const { context, manager, source, workflowId } = harness
    const record = context.repositories.worktrees.create({
      id: 'outside-root',
      workflowId,
      sourceRepository: source,
      path: source,
      branch: 'forge/outside-root',
      baseCommit: 'abc123',
    })

    await expect(manager.inspect(record.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(manager.requestCleanup(record.id, { force: true })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(fs.existsSync(source)).toBe(true)
  })

  it('returns structured NOT_FOUND errors for unknown worktree ids', async () => {
    const harness = await makeHarness()
    const { manager } = harness

    await expect(manager.inspect('missing-worktree')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(manager.getStatus('missing-worktree')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(manager.getDiff('missing-worktree')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(manager.requestCleanup('missing-worktree')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
