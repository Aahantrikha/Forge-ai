/**
 * Independent QA re-review of task F fixes (forge/task/f-verification @ 2870724).
 * "PROBE" tests assert required behaviour of the NEW code paths and fail when
 * a regression / bypass exists. "CONTROL" tests confirm a defence holds.
 * Temp repos / temp DBs only (task-F fixture).
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertLocalOnly } from '../../../electron/verification/git'
import { git, withFixture, type Fixture } from './fixture'

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'

async function integrateSingleTask(f: Fixture, files: Record<string, string>, fileOwnership: string[]): Promise<void> {
  f.approveProfile()
  const prepared = await f.prepareTask({ fileOwnership, files })
  const verified = await f.verification.verifyTask(prepared.subject)
  expect(verified.passed, verified.reason ?? '').toBe(true)
  const integrated = await f.integration.integrate(f.workflow.id)
  expect(integrated.status, integrated.reason ?? '').toBe('ready')
}

describe('task F re-review - PROBES', () => {
  it('PROBE N1: an ignored user file differing only in case from a merged path (case-insensitive FS) is not overwritten', async () => {
    await withFixture(async (f) => {
      await integrateSingleTask(f, { 'CFG/Local.json': '{"from":"task"}\n' }, ['CFG'])
      fs.appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), '\ncfg/local.json\n')
      fs.mkdirSync(path.join(f.repo, 'cfg'), { recursive: true })
      const userContent = '{"from":"user","apiToken":"local-only"}\n'
      fs.writeFileSync(path.join(f.repo, 'cfg', 'local.json'), userContent)
      expect(git(f.repo, 'status', '--porcelain')).toBe('')
      const request = await f.merges.requestApproval(f.workflow.id)
      await f.merges.approve(request.id, 'user')
      await f.merges.executeMerge(request.id, 'user').catch(() => undefined)
      // On a case-insensitive FS both names are the same file: it must be refused or left intact.
      const onDisk = fs.readdirSync(path.join(f.repo)).find((entry) => entry.toLowerCase() === 'cfg')!
      const file = fs.readdirSync(path.join(f.repo, onDisk)).find((entry) => entry.toLowerCase() === 'local.json')!
      expect(fs.readFileSync(path.join(f.repo, onDisk, file), 'utf8')).toBe(userContent)
    })
  }, 180_000)

  it('PROBE N2: the merge into the user checkout honours the repository .gitattributes (eol) like the user\'s own git would', async () => {
    await withFixture(async (f) => {
      await integrateSingleTask(f, { '.gitattributes': '*.txt text eol=crlf\n', 'a.txt': 'line one\nline two\n' }, ['.gitattributes', 'a.txt'])
      const request = await f.merges.requestApproval(f.workflow.id)
      await f.merges.approve(request.id, 'user')
      const result = await f.merges.executeMerge(request.id, 'user')
      expect(result.mode).toBe('merge_in_worktree')
      // What plain `git checkout` would write for this tree:
      const expected = 'line one\r\nline two\r\n'
      expect(fs.readFileSync(path.join(f.repo, 'a.txt'), 'utf8')).toBe(expected)
    })
  }, 180_000)

  it('PROBE N3: registerQuietRequester refuses an agent that is not a Forge verifier (e.g. an implementing coder agent)', async () => {
    await withFixture(async (f) => {
      const coder = f.context.repositories.agents.create({
        workflowId: f.workflow.id,
        role: 'coder',
        systemInstructions: 'implementer',
        modelConfig: { providerId: 'x', modelId: 'y' },
        worktreeId: null,
        assignedTaskId: null,
        availableTools: ['run_tests', 'execute_command'],
        filesystemPermissions: { roots: [f.repo], writableOwnership: ['**'] },
        workingDirectory: f.repo,
      })
      expect(() => f.approvals.registerQuietRequester(coder.id, 'verifier:fake@v1')).toThrow()
    })
  }, 60_000)

  it('PROBE N4 (minor): assertLocalOnly refuses a network subcommand reached through a -c alias', () => {
    expect(() => assertLocalOnly(['-c', 'alias.sync=push', 'sync', 'origin'])).toThrow()
    expect(() => assertLocalOnly(['-c', 'alias.get=!git fetch', 'get'])).toThrow()
  })

  it('PROBE N5 (minor): a secret in a UTF-16LE encoded added file is detected', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const utf16 = [...`aws = ${AWS_KEY}\n`].map((char) => `${char}\u0000`).join('')
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/creds.txt': `\ufeff${utf16}` } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.passed).toBe(false)
      expect(outcome.failureClass).toBe('secret_detected')
    })
  }, 120_000)
})

describe('task F re-review - CONTROLS', () => {
  it('a blob over the scan limit is held (blocked, task stays in review), never passed', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const big = 'x'.repeat(2 * 1024 * 1024 + 10) + '\n'
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/big.txt': big } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'blocked', taskStatus: 'review', failureClass: 'unscannable_content' })
    })
  }, 180_000)

  it('an over-limit blob that also carries a key fails outright (added-line scan of the --text diff)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const big = 'x'.repeat(2 * 1024 * 1024 + 10) + `\n${AWS_KEY}\n`
      const prepared = await f.prepareTask({ fileOwnership: ['src'], files: { 'src/big.txt': big } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'secret_detected' })
    })
  }, 180_000)

  it('assertLocalOnly: -c / -C / --git-dir values and protocol overrides are handled', () => {
    expect(() => assertLocalOnly(['-c', 'protocol.allow=always', 'fetch'])).toThrow()
    expect(() => assertLocalOnly(['-C', 'dir', 'push'])).toThrow()
    expect(() => assertLocalOnly(['--git-dir', 'x', 'PUSH'])).toThrow()
    expect(() => assertLocalOnly(['-cprotocol.file.allow=always', 'status'])).toThrow()
    expect(() => assertLocalOnly(['-c', 'core.x=1', 'status'])).not.toThrow()
  })

  it('profiles refuse git and package-manager publish/git verbs', async () => {
    await withFixture(async (f) => {
      const bad = [
        { name: 'g', executable: 'git', args: ['status'], timeoutMs: 1_000 },
        { name: 'g2', executable: 'C:\\Program Files\\Git\\cmd\\git.exe', args: ['status'], timeoutMs: 1_000 },
        { name: 'p', executable: 'npm', args: ['publish'], timeoutMs: 1_000 },
        { name: 'p2', executable: 'npx', args: ['--yes', 'npm', 'publish'], timeoutMs: 1_000 },
        { name: 'p3', executable: 'npm', args: ['exec', 'git', 'push'], timeoutMs: 1_000 },
      ]
      const accepted: string[] = []
      for (const command of bad) {
        try {
          f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [command], requestedBy: 'r' })
          accepted.push(command.name)
        } catch {
          // refused
        }
      }
      // npm exec git ... is reported (informational) if accepted.
      expect(accepted.filter((name) => name !== 'p3')).toEqual([])
      console.info('accepted profile commands:', accepted)
    })
  }, 60_000)
})
