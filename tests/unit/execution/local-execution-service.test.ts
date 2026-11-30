import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { killWindowsProcessTree } from '../../../electron/execution/windows-process-tree'
import type { StartExecutionRequest, StructuredCommand } from '../../../src/shared/domain'
import { ForgeErrorImpl, type ForgeErrorCode } from '../../../src/shared/errors'
import { withExecutionFixture, type ExecutionFixture } from './helpers'

function command(cwd: string, args: string[]): StructuredCommand {
  return { executable: process.execPath, args, cwd }
}

async function waitForFile(filePath: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!fs.existsSync(filePath)) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${filePath}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function childTreeCommand(fixture: ExecutionFixture): { target: StructuredCommand; pidFile: string; sentinel: string; armFile: string } {
  const pidFile = path.join(fixture.base, 'grandchild.pid')
  const sentinel = path.join(fixture.base, 'grandchild-survived.txt')
  const armFile = path.join(fixture.base, 'arm-grandchild.txt')
  const script = [
    "const { spawn } = require('node:child_process')",
    "const fs = require('node:fs')",
    `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(`const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(armFile)})) { clearInterval(timer); fs.writeFileSync(${JSON.stringify(sentinel)}, 'late') } }, 20)`)}], { windowsHide: true, stdio: 'ignore' })`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))`,
    'setInterval(() => {}, 1000)',
  ].join('\n')
  const scriptPath = path.join(fixture.worktreePath, 'spawn-grandchild.js')
  fs.writeFileSync(scriptPath, script)
  return { target: command(fixture.worktreePath, [scriptPath]), pidFile, sentinel, armFile }
}

async function expectGrandchildStopped(sentinel: string, armFile: string): Promise<void> {
  fs.writeFileSync(armFile, 'check')
  await new Promise((resolve) => setTimeout(resolve, 1900))
  expect(fs.existsSync(sentinel)).toBe(false)
}

function request(fixture: ExecutionFixture, target: StructuredCommand, overrides: Partial<StartExecutionRequest> = {}): StartExecutionRequest {
  return {
    workflowId: fixture.workflow.id,
    taskId: fixture.task.id,
    agentId: fixture.agent.id,
    worktreeId: fixture.worktree.id,
    kind: 'command',
    command: target,
    tool: 'execute_command',
    ...overrides,
  }
}

async function expectRejection(promise: Promise<unknown>, code: ForgeErrorCode): Promise<ForgeErrorImpl> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeErrorImpl)
    expect((error as ForgeErrorImpl).code).toBe(code)
    return error as ForgeErrorImpl
  }
  throw new Error(`Expected rejection with code ${code}`)
}

describe('LocalExecutionService', () => {
  it.skipIf(process.platform !== 'win32')('stops many descendants within one bounded tree cleanup', async () => {
    await withExecutionFixture(async (fixture) => {
      const pids = path.join(fixture.base, 'many-grandchildren.txt')
      const armFile = path.join(fixture.base, 'arm-many-grandchildren.txt')
      const sentinels = Array.from({ length: 8 }, (_, index) => path.join(fixture.base, `survived-${index}.txt`))
      const script = [
        "const { spawn } = require('node:child_process')",
        "const fs = require('node:fs')",
        `const sentinels = ${JSON.stringify(sentinels)}`,
        `const armFile = ${JSON.stringify(armFile)}`,
        "const children = sentinels.map((file) => spawn(process.execPath, ['-e', `const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(armFile)})) { clearInterval(timer); fs.writeFileSync(${JSON.stringify(file)}, 'late') } }, 20)`], { windowsHide: true, stdio: 'ignore' }))",
        `fs.writeFileSync(${JSON.stringify(pids)}, children.map((child) => child.pid).join(','))`,
        'setInterval(() => {}, 1000)',
      ].join('\n')
      const parent = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: 'ignore' })
      try {
        await waitForFile(pids, 15_000)
        expect(await killWindowsProcessTree(parent.pid!)).toBe(true)
        fs.writeFileSync(armFile, 'check')
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(sentinels.map((file) => fs.existsSync(file))).toEqual(Array(8).fill(false))
      } finally {
        parent.kill('SIGKILL')
      }
    })
  }, 45_000)

  it('runs an approved command and persists structured records, artifacts and events', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, [
        '-e',
        'process.stdout.write("hello"); process.stderr.write("warn")',
      ])
      const approvalId = fixture.approve(target)
      const pending = fixture.service.execute(request(fixture, target, { approvalId }))
      expect(fixture.service.list()).toHaveLength(1)

      const view = await pending
      expect(view).toMatchObject({
        status: 'completed',
        exitCode: 0,
        stdout: 'hello',
        stderr: 'warn',
        worktreeId: fixture.worktree.id,
      })
      expect(view.startedAt).toBeGreaterThan(0)
      expect(view.finishedAt).toBeGreaterThanOrEqual(view.startedAt!)
      expect(fixture.service.get(view.id)).toEqual(view)

      const record = fixture.repositories.executions.getById(view.id)
      expect(record).toMatchObject({
        workflowId: fixture.workflow.id,
        taskId: fixture.task.id,
        agentId: fixture.agent.id,
        worktreeId: fixture.worktree.id,
        kind: 'command',
        status: 'completed',
        exitCode: 0,
        workingDirectory: fs.realpathSync.native(fixture.worktreePath),
      })
      expect(record!.command).toContain('node.exe')
      expect(record!.outputRef).toBeTruthy()

      const artifact = fixture.repositories.artifacts.getById(record!.outputRef!)!
      expect(fs.existsSync(artifact.filePath)).toBe(true)
      expect(fs.readFileSync(artifact.filePath, 'utf8')).toContain('hello')

      const events = fixture.repositories.events.listByWorkflow(fixture.workflow.id)
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining([
          'approval:required',
          'approval:completed',
          'execution:queued',
          'execution:started',
          'command:started',
          'execution:output',
          'command:completed',
          'execution:completed',
        ])
      )
      for (const type of ['execution:queued', 'execution:started', 'command:started', 'execution:completed'] as const) {
        expect(fixture.eventsOf(type)[0].payload.executionId).toBe(view.id)
      }
      const output = fixture.eventsOf('execution:output')
      expect(output.some((event) => event.payload.chunk === 'hello' && event.payload.stream === 'stdout')).toBe(true)
      expect(output.some((event) => event.payload.chunk === 'warn' && event.payload.stream === 'stderr')).toBe(true)
    })
  })

  it('redacts split stdout and stderr before renderer events, SQLite history and the log artifact', async () => {
    await withExecutionFixture(async (fixture) => {
      const credential = ['AKIA', 'Q7XZ', 'R2LM', 'N4PB', 'W8KD'].join('')
      const otherCredential = 'synthetic-password-value'
      const body = 'synthetic-private-key-body'
      const keyHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
      const keyFooter = ['-----END ', 'PRIVATE KEY-----'].join('')
      const script = `
process.stdout.write('starting\\n' + ${JSON.stringify(credential.slice(0, 9))});
process.stderr.write('pass');
setTimeout(() => {
  process.stdout.write(${JSON.stringify(credential.slice(9) + '\n' + keyHeader + '\n' + body)});
  process.stderr.write('word =');
  setTimeout(() => {
    process.stdout.write(${JSON.stringify('\n' + keyFooter + '\nfinished')});
    process.stderr.write(${JSON.stringify(' ' + otherCredential)});
  }, 40);
}, 40);
`
      fs.writeFileSync(path.join(fixture.worktreePath, 'emit.js'), script)
      const target = command(fixture.worktreePath, ['emit.js'])
      const live: unknown[] = []
      const off = fixture.events.on('execution:output', (event) => live.push(event.payload))
      const view = await fixture.service.execute(request(fixture, target, { approvalId: fixture.approve(target) }))
      off()
      const record = fixture.repositories.executions.getById(view.id)!
      const artifact = fixture.repositories.artifacts.getById(record.outputRef!)!
      const history = fixture.eventsOf('execution:output').map((event) => event.payload)
      expect(history).toEqual(live)
      const surfaces = [JSON.stringify(view), JSON.stringify(live), JSON.stringify(history), fs.readFileSync(artifact.filePath, 'utf8')]
      for (const surface of surfaces) {
        expect(surface).toContain('***REDACTED***')
        expect(surface).not.toContain(credential)
        expect(surface).not.toContain(credential.slice(0, 9))
        expect(surface).not.toContain(credential.slice(9))
        expect(surface).not.toContain(otherCredential)
        expect(surface).not.toContain(body)
      }
      expect(view.stdout).toContain('starting')
      expect(view.stdout).toContain('finished')
    })
  })

  it('masks credential arguments in approvals and command events while executing exact approved argv', async () => {
    await withExecutionFixture(async (fixture) => {
      const token = 'synthetic-option-value'
      const inline = 'synthetic-inline-value'
      fs.writeFileSync(path.join(fixture.worktreePath, 'argv-check.js'), [
        "const fs = require('node:fs')",
        "const expected = fs.readFileSync('expected-argv.txt', 'utf8')",
        "if (process.argv.slice(2).join('|') !== expected) process.exitCode = 3",
      ].join('\n'))
      const args = ['--token', token, '--client-secret=' + inline]
      fs.writeFileSync(path.join(fixture.worktreePath, 'expected-argv.txt'), args.join('|'))
      const target = command(fixture.worktreePath, ['argv-check.js', ...args])
      const approvalId = fixture.approve(target)
      expect(fixture.approvals.isApproved(approvalId, fixture.approvalHash(target))).toBe(true)
      expect(fixture.approvals.isApproved(approvalId, fixture.approvalHash({ ...target, args: ['argv-check.js', '--token', 'different'] }))).toBe(false)

      const view = await fixture.service.execute(request(fixture, target, { approvalId }))
      const approval = fixture.repositories.approvals.getById(approvalId)!
      const record = fixture.repositories.executions.getById(view.id)!
      const event = fixture.eventsOf('command:started')[0]
      expect(view.exitCode).toBe(0)
      expect(approval.proposedCommand).toContain('--token ***REDACTED*** --client-secret=***REDACTED***')
      expect(event.payload.args).toEqual(['argv-check.js', '--token', '***REDACTED***', '--client-secret=***REDACTED***'])
      const surfaces = JSON.stringify([approval, record, fixture.repositories.events.listByWorkflow(fixture.workflow.id)])
      expect(surfaces).not.toContain(token)
      expect(surfaces).not.toContain(inline)
    })
  })

  it('marks a non-zero exit as failed and rejects with a ForgeError', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, ['-e', 'process.stderr.write("boom"); process.exitCode = 3'])
      const approvalId = fixture.approve(target)
      const pending = fixture.service.execute(request(fixture, target, { approvalId }))
      const error = await expectRejection(pending, 'INTERNAL')
      expect(error.message).toContain('exit code 3')

      const view = fixture.service.list()[0]
      expect(view).toMatchObject({ status: 'failed', exitCode: 3 })
      expect(view.stderr).toContain('boom')
      expect(fixture.repositories.executions.getById(view.id)?.status).toBe('failed')
      expect(fixture.eventsOf('execution:failed')[0].payload.executionId).toBe(view.id)
    })
  })

  it('enforces timeouts and kills the process', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, ['-e', 'setInterval(() => {}, 1000)'])
      const approvalId = fixture.approve(target)
      const error = await expectRejection(
        fixture.service.execute(request(fixture, target, { approvalId, timeoutMs: 80 })),
        'TIMEOUT'
      )
      expect(error.message).toContain('timed out')

      const view = fixture.service.list()[0]
      expect(view.status).toBe('timed_out')
      expect(fixture.repositories.executions.getById(view.id)?.status).toBe('timed_out')
      expect(fixture.eventsOf('execution:timed_out')).toHaveLength(1)
    })
  })

  it.skipIf(process.platform !== 'win32')('kills grandchild processes before a timed out job settles', async () => {
    await withExecutionFixture(async (fixture) => {
      const { target, pidFile, sentinel, armFile } = childTreeCommand(fixture)
      const pending = fixture.service.execute(request(fixture, target, {
        approvalId: fixture.approve(target), timeoutMs: 5_000,
      }))
      await waitForFile(pidFile)
      let failure: ForgeErrorImpl
      try {
        await pending
        throw new Error('Expected timeout to reject the running execution.')
      } catch (error) {
        expect(error).toBeInstanceOf(ForgeErrorImpl)
        failure = error as ForgeErrorImpl
      }
      if (failure!.code === 'INTERNAL') {
        expect(failure!.message).toContain('Process tree cleanup could not be confirmed')
        expect(fixture.service.get(fixture.service.list()[0].id)?.status).toBe('failed')
        fs.writeFileSync(armFile, 'check')
        await waitForFile(sentinel)
      } else {
        expect(failure!.code).toBe('TIMEOUT')
        await expectGrandchildStopped(sentinel, armFile)
      }
    })
  })

  it('cancels a running execution and rejects its promise', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, ['-e', 'setInterval(() => {}, 1000)'])
      const approvalId = fixture.approve(target)
      const pending = fixture.service.execute(request(fixture, target, { approvalId }))
      const job = fixture.service.list()[0]
      expect(job.status).toBe('running')

      fixture.service.cancel(job.id)
      await expectRejection(pending, 'CONFLICT')

      expect(fixture.service.get(job.id)?.status).toBe('cancelled')
      expect(fixture.eventsOf('execution:cancelled')).toHaveLength(1)
      expect(fixture.repositories.executions.getById(job.id)?.status).toBe('cancelled')
    })
  })

  it.skipIf(process.platform !== 'win32')('kills grandchild processes before a cancelled job settles', async () => {
    await withExecutionFixture(async (fixture) => {
      const { target, pidFile, sentinel, armFile } = childTreeCommand(fixture)
      const pending = fixture.service.execute(request(fixture, target, { approvalId: fixture.approve(target) }))
      const job = fixture.service.list()[0]
      await waitForFile(pidFile)
      fixture.service.cancel(job.id)
      let failure: ForgeErrorImpl
      try {
        await pending
        throw new Error('Expected cancellation to reject the running execution.')
      } catch (error) {
        expect(error).toBeInstanceOf(ForgeErrorImpl)
        failure = error as ForgeErrorImpl
      }
      if (failure!.code === 'INTERNAL') {
        expect(failure!.message).toContain('Process tree cleanup could not be confirmed')
        expect(fixture.service.get(job.id)?.status).toBe('failed')
        fs.writeFileSync(armFile, 'check')
        await waitForFile(sentinel)
      } else {
        expect(failure!.code).toBe('CONFLICT')
        expect(fixture.service.get(job.id)?.status).toBe('cancelled')
        await expectGrandchildStopped(sentinel, armFile)
      }
    })
  })

  it('rejects invalid working directories and workspace escapes before starting', async () => {
    await withExecutionFixture(async (fixture) => {
      const invalid = command(path.join(fixture.base, 'missing-directory'), ['-e', '0'])
      await expectRejection(fixture.service.execute(request(fixture, invalid)), 'PERMISSION_DENIED')

      const escaped = command(fixture.base, ['-e', '0'])
      await expectRejection(fixture.service.execute(request(fixture, escaped)), 'PERMISSION_DENIED')

      const fileAsDirectory = command(path.join(fixture.worktreePath, 'not-a-dir.txt'), ['-e', '0'])
      fs.writeFileSync(fileAsDirectory.cwd, 'x', 'utf8')
      await expectRejection(fixture.service.execute(request(fixture, fileAsDirectory)), 'PERMISSION_DENIED')

      expect(fixture.service.list()).toHaveLength(0)
      expect(fixture.repositories.events.listByWorkflow(fixture.workflow.id)).toHaveLength(0)
    })
  })

  it('denies execution for an agent without the execute_command tool', async () => {
    await withExecutionFixture(async (fixture) => {
      const limited = fixture.repositories.agents.create({
        workflowId: fixture.workflow.id,
        role: 'research',
        systemInstructions: 'Read only',
        modelConfig: { providerId: 'opencode', modelId: 'test-model' },
        assignedTaskId: fixture.task.id,
        availableTools: ['read_file'],
        filesystemPermissions: { roots: [fixture.worktreePath], writableOwnership: [] },
        workingDirectory: fixture.worktreePath,
      })
      const target = command(fixture.worktreePath, ['-e', '0'])
      const error = await expectRejection(
        fixture.service.execute(request(fixture, target, { agentId: limited.id, worktreeId: undefined })),
        'PERMISSION_DENIED'
      )
      expect(error.details).toMatchObject({ tool: 'execute_command', agentId: limited.id })
      expect(fixture.service.list()).toHaveLength(0)
    })
  })

  it('requires approval first and then runs the exact approved command', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, ['-e', 'process.stdout.write("approved")'])
      const error = await expectRejection(fixture.service.execute(request(fixture, target)), 'APPROVAL_REQUIRED')
      const approvalId = error.details?.approvalId as string
      expect(fixture.repositories.approvals.getById(approvalId)).toMatchObject({
        status: 'pending',
        actionPayloadHash: fixture.approvalHash(target),
      })

      fixture.approvals.decide(approvalId, 'approved', 'user', null, fixture.approvalHash(target))
      const view = await fixture.service.execute(request(fixture, target, { approvalId }))
      expect(view).toMatchObject({ status: 'completed', stdout: 'approved', exitCode: 0 })
      expect(fixture.repositories.executions.getById(view.id)?.approvalId).toBe(approvalId)
      expect(fixture.repositories.approvals.getById(approvalId)?.status).toBe('consumed')
      expect(fixture.approvals.isApproved(approvalId, fixture.approvalHash(target))).toBe(false)
    })
  })

  it('caps streamed and final output at maxOutputBytes', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, ['-e', 'process.stdout.write(Buffer.alloc(9000, 120))'])
      const approvalId = fixture.approve(target)
      const view = await fixture.service.execute(request(fixture, target, { approvalId }))
      const limit = 4096

      expect(view.stdout.length).toBeLessThanOrEqual(limit)
      expect(fixture.eventsOf('execution:output').reduce((total, event) => total + String(event.payload.chunk).length, 0)).toBeLessThanOrEqual(limit)
      expect(fixture.eventsOf('execution:output').some((event) => event.payload.truncated === true)).toBe(true)
      const record = fixture.repositories.executions.getById(view.id)!
      expect(fs.readFileSync(fixture.repositories.artifacts.getById(record.outputRef!)!.filePath, 'utf8')).toContain(
        '[output truncated]'
      )
    })
  })

  it('disposes active jobs and rejects their promises', async () => {
    await withExecutionFixture(async (fixture) => {
      const target = command(fixture.worktreePath, ['-e', 'setInterval(() => {}, 1000)'])
      const approvalId = fixture.approve(target)
      const pending = fixture.service.execute(request(fixture, target, { approvalId }))
      const id = fixture.service.list()[0].id

      await fixture.service.dispose()
      await fixture.service.dispose()
      await expectRejection(pending, 'CONFLICT')
      expect(fixture.service.get(id)?.status).toBe('cancelled')
      await expectRejection(fixture.service.execute(request(fixture, target, { approvalId })), 'CONFLICT')
    })
  })

  it.skipIf(process.platform !== 'win32')('awaits the whole child tree before dispose settles jobs', async () => {
    await withExecutionFixture(async (fixture) => {
      const { target, pidFile, sentinel, armFile } = childTreeCommand(fixture)
      const pending = fixture.service.execute(request(fixture, target, { approvalId: fixture.approve(target) }))
      await waitForFile(pidFile)
      await fixture.service.dispose()
      await expectRejection(pending, 'CONFLICT')
      await expectGrandchildStopped(sentinel, armFile)
    })
  })
})
