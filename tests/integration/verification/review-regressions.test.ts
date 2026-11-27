/**
 * Independent QA review of task F (verification, integration, merge approval).
 *
 * "DEFECT" tests assert the behaviour the spec / security model requires and
 * are EXPECTED TO FAIL on forge/task/f-verification @ bfec8f1: each failure is
 * evidence of a finding in .forge-review.md. "CONTROL" tests are bypass
 * attempts that the implementation correctly refuses (expected to pass).
 *
 * Everything runs in temp repos / temp DBs via the task-F fixture.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertLocalOnly } from '../../../electron/verification/git'
import { scanAddedLines } from '../../../electron/verification/static-checks'
import { git, withFixture } from './fixture'

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'

describe('task F review - DEFECTS (expected to fail until fixed)', () => {
  it('DEFECT F-R1: an added line whose content starts with "++ " is mistaken for a +++ file header and never scanned', async () => {
    // unit level: exactly what git emits for a new file containing "++ AKIA..."
    const diff = [
      'diff --git a/src/k.txt b/src/k.txt',
      'new file mode 100644',
      'index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111',
      '--- /dev/null',
      '+++ b/src/k.txt',
      '@@ -0,0 +1 @@',
      `+++ ${AWS_KEY}`,
      '',
    ].join('\n')
    expect(scanAddedLines(diff).map((finding) => finding.rule)).toContain('aws_access_key_id')

    // end to end: verifyTask must not pass a diff that adds a key
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/k.txt': `++ ${AWS_KEY}\n` } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.failureClass).toBe('secret_detected')
      expect(outcome.passed).toBe(false)
    })
  }, 120_000)

  it('DEFECT F-R2: a secret inside a binary (NUL-containing) added file is never scanned', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/blob.bin': `\u0000\u0000creds=${AWS_KEY}\n` } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.failureClass).toBe('secret_detected')
      expect(outcome.passed).toBe(false)
    })
  }, 120_000)

  it('DEFECT F-R3: an in-scope .gitattributes "-diff" hides a text secret from the scanner', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({
        fileOwnership: ['src', '.gitattributes'],
        files: { '.gitattributes': '*.txt -diff\n', 'src/creds.txt': `aws_key = ${AWS_KEY}\n` },
      })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.failureClass).toBe('secret_detected')
      expect(outcome.passed).toBe(false)
    })
  }, 120_000)

  it('DEFECT F-R4: merge into the checked-out target silently overwrites an IGNORED user file (clean-check misses ignored files)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['cfg'], files: { 'cfg/local.json': '{"from":"task"}\n' } })
      expect((await f.verification.verifyTask(prepared.subject)).passed).toBe(true)
      const integrated = await f.integration.integrate(f.workflow.id)
      expect(integrated.status, integrated.reason ?? '').toBe('ready')

      // The user's own, locally ignored config file in the main checkout (target 'main' is checked out here).
      fs.appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), '\ncfg/local.json\n')
      fs.mkdirSync(path.join(f.repo, 'cfg'), { recursive: true })
      const userContent = '{"from":"user","apiToken":"local-only"}\n'
      fs.writeFileSync(path.join(f.repo, 'cfg', 'local.json'), userContent)
      expect(git(f.repo, 'status', '--porcelain')).toBe('') // "clean" per git status

      const request = await f.merges.requestApproval(f.workflow.id)
      await f.merges.approve(request.id, 'user')
      await f.merges.executeMerge(request.id, 'user').catch(() => undefined)

      // Spec F-5: never touch uncommitted user work. Either refuse, or leave the file byte-identical.
      expect(fs.readFileSync(path.join(f.repo, 'cfg', 'local.json'), 'utf8')).toBe(userContent)
    })
  }, 180_000)

  it('DEFECT F-R5: a verification profile may contain "git push"; once approved it runs through the runner and changes a remote', async () => {
    await withFixture(async (f) => {
      // Make the configured remote a real (local, bare) repository so a push would be observable.
      execFileSync('git', ['init', '--bare', f.bogusRemote], { windowsHide: true, stdio: 'ignore' })
      const pushCommand = { name: 'push', executable: 'git', args: ['push', 'origin', 'HEAD'], timeoutMs: 30_000 }
      let refused = false
      try {
        f.approveProfile([pushCommand])
      } catch {
        refused = true
      }
      if (!refused) {
        const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/a.txt': 'a\n' } })
        await f.verification.verifyTask(prepared.subject)
      }
      const remoteRefs = execFileSync('git', ['--git-dir', f.bogusRemote, 'for-each-ref'], { encoding: 'utf8', windowsHide: true }).trim()
      // Forge "never pushes": the profile must be refused, or at least the remote must be unchanged.
      expect({ refused, remoteRefs }).toMatchObject({ remoteRefs: '' })
    })
  }, 120_000)

  it('DEFECT F-R6 (minor): assertLocalOnly is bypassed when a global option with a value precedes the subcommand', () => {
    expect(() => assertLocalOnly(['-c', 'protocol.allow=always', 'fetch', 'origin'])).toThrow()
    expect(() => assertLocalOnly(['-C', '/tmp', 'push'])).toThrow()
  })
})

describe('task F review - CONTROLS (bypass attempts that must be refused)', () => {
  it('scope violation via rename (D+A) and delete outside ownership is detected', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/README.md': '# demo\n', 'README.md': null } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.passed).toBe(false)
      expect(outcome.failureClass).toBe('scope_violation')
      expect(outcome.reason).toContain('README.md')
    })
  }, 120_000)

  it('verification profile commands edited in the DB after approval => no approved profile, nothing passes', async () => {
    await withFixture(async (f) => {
      const profile = f.approveProfile()
      f.context.database.db
        .prepare('UPDATE verification_profiles SET commands_json = ? WHERE id = ?')
        .run(JSON.stringify([{ name: 'unit tests', executable: 'node', args: ['--version'], timeoutMs: 30_000 }]), profile.id)
      expect(f.profiles.getApproved(f.project.id)).toBeNull()
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/a.txt': 'a\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'profile_not_approved', taskStatus: 'review' })
    })
  }, 120_000)

  it('verification profile approval decided by a non-user actor is never honoured', async () => {
    await withFixture(async (f) => {
      const profile = f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [{ name: 't', executable: 'node', args: ['check.js'], timeoutMs: 30_000 }], requestedBy: 'agent-x' })
      expect(() => f.profiles.approve(profile.id, 'agent-x')).toThrow()
      f.approvals.decide(profile.approvalId, 'approved', 'agent-x', null, profile.commandsHash)
      f.context.database.db.prepare("UPDATE verification_profiles SET status = 'approved' WHERE id = ?").run(profile.id)
      expect(f.profiles.getApproved(f.project.id)).toBeNull()
    })
  }, 60_000)

  it('a derived run_tests approval cannot be reused by a later verifier agent or replayed', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/a.txt': 'a\n' } })
      expect((await f.verification.verifyTask(prepared.subject)).passed).toBe(true)
      const used = f.context.repositories.approvals
        .listByWorkflow(f.workflow.id)
        .find((approval) => approval.actionType === 'command_execution' && approval.status === 'consumed')
      expect(used).toBeDefined()
      expect(used!.decidedBy).toMatch(/^verification-profile:/)
      const original = f.context.repositories.agents.getById(used!.agentId!)!
      const fresh = f.runner.createVerifierAgent({ workflowId: f.workflow.id, taskId: prepared.task.id, worktreePath: prepared.worktree.path })
      for (const agent of [original, fresh]) {
        await expect(
          f.execution.execute({
            workflowId: f.workflow.id,
            taskId: prepared.task.id,
            agentId: agent.id,
            worktreeId: null,
            kind: 'test',
            tool: 'run_tests',
            command: { executable: 'node', args: ['check.js'], cwd: agent.workingDirectory },
            timeoutMs: 30_000,
            approvalId: used!.id,
          })
        ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
      }
    })
  }, 120_000)
})

