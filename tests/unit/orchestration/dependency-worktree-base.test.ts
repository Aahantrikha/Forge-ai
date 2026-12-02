import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEPENDENCY_CONTEXT_REF_STALE_MS, sweepStaleDependencyContextRefs } from '../../../electron/orchestration/dependency-worktree-base'
import { WorktreeManagerProvisioner, type WorktreeManagerLike } from '../../../electron/orchestration/ports'
import { assertNoConfiguredMergeDrivers } from '../../../electron/verification/git'
import { createGitFixture, removeDirectoryWithRetry, runGit as runFixtureGit } from '../../integration/git-worktrees/git-fixture'

const fixtures: string[] = []

afterEach(async () => {
  while (fixtures.length > 0) await removeDirectoryWithRetry(fixtures.pop()!)
})

describe('dependency worktree context refs', () => {
  it('rejects configured merge drivers without exposing or executing their command', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-merge-driver-policy-'))
    fixtures.push(root)
    const repo = await createGitFixture(path.join(root, 'repo'))
    const marker = path.join(repo.root, 'merge-driver-marker')
    const command = `node -e "require('fs').writeFileSync('${path.basename(marker)}','ran')"`
    await repo.git('config', 'merge.forge-marker.driver', command)

    await expect(assertNoConfiguredMergeDrivers(repo.root)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'Forge refuses to run configured Git merge drivers.',
    })
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('allows built-in merge behavior when no custom merge driver is configured', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-merge-driver-builtins-'))
    fixtures.push(root)
    const repo = await createGitFixture(path.join(root, 'repo'))

    await expect(assertNoConfiguredMergeDrivers(repo.root)).resolves.toBeUndefined()
  })

  it('rejects a linked worktree-only merge driver without executing its marker command', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-worktree-merge-driver-'))
    fixtures.push(root)
    const repo = await createGitFixture(path.join(root, 'repo'))
    await runFixtureGit(repo.root, 'config', 'extensions.worktreeConfig', 'true')
    const worktree = path.join(root, 'integration-worktree')
    await runFixtureGit(repo.root, 'worktree', 'add', '--detach', worktree, 'HEAD')
    const markerName = 'worktree-driver-marker'
    const command = `node -e "require('fs').writeFileSync('${markerName}','ran')"`
    await runFixtureGit(worktree, 'config', '--worktree', 'merge.forge-marker.driver', command)

    await expect(assertNoConfiguredMergeDrivers(worktree)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'Forge refuses to run configured Git merge drivers.',
    })
    expect(fs.existsSync(path.join(worktree, markerName))).toBe(false)
  })

  it('preserves fresh refs owned by another process and removes stale orphan refs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-dependency-refs-'))
    fixtures.push(root)
    const repo = await createGitFixture(path.join(root, 'repo'))
    const now = Date.now()
    const fresh = `refs/forge/dependency-contexts/${now}-11111111-1111-4111-8111-111111111111`
    const stale = `refs/forge/dependency-contexts/${now - DEPENDENCY_CONTEXT_REF_STALE_MS - 1}-22222222-2222-4222-8222-222222222222`
    await repo.git('update-ref', fresh, (await repo.git('rev-parse', 'HEAD')).trim())
    await repo.git('update-ref', stale, (await repo.git('rev-parse', 'HEAD')).trim())

    await sweepStaleDependencyContextRefs(repo.root, now)

    const remaining = (await repo.git('for-each-ref', '--format=%(refname)', 'refs/forge/dependency-contexts')).trim().split(/\r?\n/)
    expect(remaining).toContain(fresh)
    expect(remaining).not.toContain(stale)
  })

  it('releases its pinned context when worktree creation fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-dependency-provision-'))
    fixtures.push(root)
    const repo = await createGitFixture(path.join(root, 'repo'))
    const commit = (await repo.git('rev-parse', 'HEAD')).trim()
    const ref = `refs/forge/dependency-contexts/${Date.now()}-33333333-3333-4333-8333-333333333333`
    await repo.git('update-ref', ref, commit)
    const manager: WorktreeManagerLike = {
      async create() { throw new Error('synthetic worktree create failure') },
      async requestCleanup() { throw new Error('cleanup should not be called') },
    }
    const provisioner = new WorktreeManagerProvisioner(
      manager,
      async () => ({ sourceRepository: repo.root, baseRef: commit, dependencyContextRefs: [{ ref, commit }] }),
      () => [repo.root]
    )

    await expect(provisioner.provision('workflow', 'task', 'coding')).rejects.toThrow('synthetic worktree create failure')
    expect((await repo.git('for-each-ref', '--format=%(refname)', 'refs/forge/dependency-contexts')).trim()).toBe('')
  })
})
