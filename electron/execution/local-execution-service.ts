import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  ExecutionKindSchema,
  StructuredCommandSchema,
  type EventType,
  type ExecutionJobView,
  type ExecutionKind,
  type ExecutionStatus,
  type StartExecutionRequest,
  type StructuredCommand,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { StructuredLogger } from '../observability/logger'
import type { Repositories } from '../persistence/repositories'
import type { ApprovalService } from '../security/approval-service'
import { formatCommand } from '../security/approval-service'
import type { CommandPolicy } from '../security/command-policy'
import { ProcessOutputRedactor, redactCommandParts, redactCredentialText } from '../security/credential-redaction'

export interface LocalExecutionServiceOptions {
  repositories: Repositories
  events: TypedEventBus
  logger: StructuredLogger
  approvals: ApprovalService
  policy: CommandPolicy
  artifactDirectory: string
  maxConcurrentJobs?: number
  maxOutputBytes?: number
  defaultTimeoutMs?: number
}

interface ExecutionJob {
  id: string
  request: StartExecutionRequest
  command: StructuredCommand
  cwd: string
  timeoutMs: number
  status: ExecutionStatus
  exitCode: number | null
  stdout: string
  stderr: string
  stdoutBytes: number
  stderrBytes: number
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  stdoutRedactor: ProcessOutputRedactor
  stderrRedactor: ProcessOutputRedactor
  sequence: number
  truncated: boolean
  startedAt: number | null
  finishedAt: number | null
  error?: string
  started: boolean
  settled: boolean
  timedOut: boolean
  cancelRequested: boolean
  child: ChildProcess | null
  timer: ReturnType<typeof setTimeout> | null
  termination: Promise<void> | null
  resolve: (view: ExecutionJobView) => void
  reject: (error: ForgeErrorImpl) => void
  promise: Promise<ExecutionJobView>
}

const MAX_TIMEOUT_MS = 60 * 60 * 1000
const BASE_ENV_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'] as const
const COMMAND_ENV_ALLOWLIST = new Set(['NODE_ENV', 'CI', 'TZ', 'LANG', 'LC_ALL', 'TERM'])
const TASKKILL_TIMEOUT_MS = 5000
const CHILD_EXIT_TIMEOUT_MS = 2000

function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs)
    timer.unref?.()
    child.once('close', done)
    function done(): void {
      clearTimeout(timer)
      child.removeListener('close', done)
      resolve()
    }
  })
}

function killWindowsProcessTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (success: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(success)
    }
    const child = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(false)
    }, TASKKILL_TIMEOUT_MS)
    timer.unref?.()
    child.once('error', () => finish(false))
    child.once('close', (code) => finish(code === 0))
  })
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function eventTypeFor(status: ExecutionStatus): EventType {
  switch (status) {
    case 'completed':
      return 'execution:completed'
    case 'failed':
      return 'execution:failed'
    case 'cancelled':
      return 'execution:cancelled'
    case 'timed_out':
      return 'execution:timed_out'
    default:
      return 'execution:started'
  }
}

function errorFor(job: ExecutionJob, status: ExecutionStatus): ForgeErrorImpl {
  const details = {
    executionId: job.id,
    workflowId: job.request.workflowId,
    exitCode: job.exitCode,
    status,
  }
  if (status === 'timed_out') {
    return new ForgeErrorImpl('TIMEOUT', `Execution timed out after ${job.timeoutMs}ms.`, details)
  }
  if (status === 'cancelled') {
    return new ForgeErrorImpl('CONFLICT', job.error ?? 'Execution was cancelled.', details)
  }
  return new ForgeErrorImpl('INTERNAL', job.error ?? `Command failed with exit code ${job.exitCode}.`, details)
}

/**
 * Runs authorized StructuredCommands as child processes without a shell.
 * Every job is queued, bounded, timed, capped and persisted as an artifact.
 */
export class LocalExecutionService {
  private readonly jobs = new Map<string, ExecutionJob>()
  private readonly queue: ExecutionJob[] = []
  private readonly repositories: Repositories
  private readonly events: TypedEventBus
  private readonly logger: StructuredLogger
  private readonly approvals: ApprovalService
  private readonly policy: CommandPolicy
  private readonly artifactDirectory: string
  private readonly maxConcurrentJobs: number
  private readonly maxOutputBytes: number
  private readonly defaultTimeoutMs: number
  private activeJobs = 0
  private disposed = false

  constructor(options: LocalExecutionServiceOptions) {
    this.repositories = options.repositories
    this.events = options.events
    this.logger = options.logger
    this.approvals = options.approvals
    this.policy = options.policy
    this.artifactDirectory = options.artifactDirectory
    this.maxConcurrentJobs = positiveInteger(options.maxConcurrentJobs, 2)
    this.maxOutputBytes = positiveInteger(options.maxOutputBytes, 1024 * 1024)
    this.defaultTimeoutMs = positiveInteger(options.defaultTimeoutMs, 30_000)
    fs.mkdirSync(this.artifactDirectory, { recursive: true })
  }

  async execute(request: StartExecutionRequest): Promise<ExecutionJobView> {
    if (this.disposed) {
      throw new ForgeErrorImpl('CONFLICT', 'Execution service has been disposed.')
    }
    if (!request || typeof request.workflowId !== 'string' || request.workflowId.length === 0) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'A workflowId is required.')
    }
    let kind: ExecutionKind
    try {
      kind = ExecutionKindSchema.parse(request.kind)
    } catch {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Invalid execution kind.', { kind: request.kind })
    }
    let command: StructuredCommand
    try {
      command = StructuredCommandSchema.parse(request.command)
    } catch (error) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Invalid structured command.', {
        message: error instanceof Error ? error.message : String(error),
      })
    }

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'timeoutMs must be a positive integer within the allowed limit.', {
        timeoutMs,
      })
    }

    const agent = request.agentId ? this.repositories.agents.getById(request.agentId) : null
    if (!agent) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Execution requires a registered agent.', {
        agentId: request.agentId ?? null,
      })
    }
    if (request.workflowId !== agent.workflowId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Execution workflow does not match the agent.', {
        agentId: agent.id,
        workflowId: request.workflowId,
        agentWorkflowId: agent.workflowId,
      })
    }
    if ((request.worktreeId ?? null) !== (agent.worktreeId ?? null)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Execution worktree does not match the agent assignment.', {
        agentId: agent.id,
        worktreeId: request.worktreeId ?? null,
        assignedWorktreeId: agent.worktreeId ?? null,
      })
    }
    if ((request.taskId ?? null) !== (agent.assignedTaskId ?? null)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Execution task does not match the agent assignment.', {
        agentId: agent.id,
        taskId: request.taskId ?? null,
        assignedTaskId: agent.assignedTaskId ?? null,
      })
    }

    const authorized = this.policy.authorize(agent, command, {
      tool: request.tool,
      ...(request.approvalId ? { approvalId: request.approvalId } : {}),
      ...(request.worktreeId ? { worktreeId: request.worktreeId } : {}),
    })

    const commandToRun = authorized.command
    if (authorized.approval) {
      const consumed = this.approvals.consume(authorized.approval.id, authorized.hash)
      if (!consumed) {
        throw new ForgeErrorImpl('CONFLICT', 'Approval has already been used or is no longer valid.', {
          approvalId: authorized.approval.id,
        })
      }
    }

    if (this.queue.length >= this.maxConcurrentJobs * 4) {
      throw new ForgeErrorImpl('CONFLICT', 'Execution queue is full.')
    }

    const record = this.repositories.executions.start({
      workflowId: request.workflowId,
      taskId: request.taskId ?? null,
      agentId: request.agentId ?? null,
      worktreeId: request.worktreeId ?? null,
      approvalId: authorized.approval?.id ?? null,
      kind,
      command: formatCommand(commandToRun),
      workingDirectory: authorized.cwd,
      timeoutMs,
    })
    // The repository creates the authoritative id; align its status with the queue state.
    this.repositories.executions.finish(record.id, 'queued', null, null)

    const job = this.createJob(record.id, request, commandToRun, authorized.cwd, timeoutMs)
    this.jobs.set(job.id, job)

    this.emit(job, 'execution:queued', {
      status: 'queued',
      kind,
      tool: request.tool,
      command: record.command,
      hash: authorized.hash,
    })
    this.logger.info('execution:queued', { executionId: job.id, workflowId: request.workflowId, kind })

    this.queue.push(job)
    this.drain()
    return job.promise
  }

  get(id: string): ExecutionJobView | null {
    const job = this.jobs.get(id)
    return job ? this.view(job) : null
  }

  list(): ExecutionJobView[] {
    return [...this.jobs.values()].map((job) => this.view(job))
  }

  cancel(id: string): void {
    const job = this.jobs.get(id)
    if (!job || job.settled || job.cancelRequested) return
    if (!job.started) {
      const index = this.queue.indexOf(job)
      if (index >= 0) this.queue.splice(index, 1)
      this.finishJob(job, 'cancelled', null, 'Execution cancelled before start.')
      return
    }
    job.cancelRequested = true
    this.terminateChild(job, 'cancelled', 'SIGTERM')
  }

  terminate(id: string): void {
    const job = this.jobs.get(id)
    if (!job || job.settled) return
    if (!job.started) {
      this.cancel(id)
      return
    }
    job.cancelRequested = true
    this.terminateChild(job, 'cancelled', 'SIGKILL')
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await Promise.all([...this.jobs.values()].map((job) => job.termination).filter((value): value is Promise<void> => Boolean(value)))
      return
    }
    this.disposed = true
    this.queue.length = 0
    const pending: Promise<void>[] = []
    for (const job of [...this.jobs.values()]) {
      if (job.settled) continue
      if (!job.started || !job.child) {
        this.finishJob(job, 'cancelled', null, 'Execution service was disposed.')
        continue
      }
      job.cancelRequested = true
      pending.push(this.terminateChild(job, 'cancelled', 'SIGKILL', 'Execution service was disposed.'))
    }
    await Promise.all(pending)
  }

  private createJob(
    id: string,
    request: StartExecutionRequest,
    command: StructuredCommand,
    cwd: string,
    timeoutMs: number
  ): ExecutionJob {
    let resolve!: (view: ExecutionJobView) => void
    let reject!: (error: ForgeErrorImpl) => void
    const promise = new Promise<ExecutionJobView>((res, rej) => {
      resolve = res
      reject = rej
    })
    return {
      id,
      request,
      command,
      cwd,
      timeoutMs,
      status: 'created',
      exitCode: null,
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      stdoutRedactor: new ProcessOutputRedactor(),
      stderrRedactor: new ProcessOutputRedactor(),
      sequence: 0,
      truncated: false,
      startedAt: null,
      finishedAt: null,
      started: false,
      settled: false,
      timedOut: false,
      cancelRequested: false,
      child: null,
      timer: null,
      termination: null,
      resolve,
      reject,
      promise,
    }
  }

  private drain(): void {
    if (this.disposed) return
    while (this.activeJobs < this.maxConcurrentJobs && this.queue.length > 0) {
      const job = this.queue.shift()
      if (!job || job.settled) continue
      this.startJob(job)
    }
  }

  private startJob(job: ExecutionJob): void {
    job.started = true
    job.status = 'running'
    job.startedAt = Date.now()
    this.activeJobs += 1

    this.repositories.executions.finish(job.id, 'running', null, null)
    const display = redactCommandParts(job.command.executable, job.command.args)
    const cwd = redactCredentialText(job.cwd)
    this.emit(job, 'execution:started', { status: 'running', cwd })
    this.emit(job, 'command:started', {
      executionId: job.id,
      command: formatCommand(job.command),
      ...display,
      cwd,
    })
    this.logger.info('command:started', { executionId: job.id, executable: job.command.executable, cwd: job.cwd })

    try {
      const options: SpawnOptions = {
        cwd: job.cwd,
        env: this.buildEnv(job.command.env) as NodeJS.ProcessEnv,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
      const child: ChildProcess = spawn(job.command.executable, job.command.args, options)
      job.child = child

      child.stdout?.on('data', (chunk: Buffer) => this.appendOutput(job, 'stdout', chunk))
      child.stderr?.on('data', (chunk: Buffer) => this.appendOutput(job, 'stderr', chunk))
      child.on('error', (error: Error) => {
        void this.finishAfterTermination(job, () => this.finishJob(job, 'failed', null, error.message))
      })
      child.on('close', (code: number | null) => {
        void this.finishAfterTermination(job, () => {
          if (job.settled) return
          job.exitCode = code
          this.finishJob(job, this.statusForClose(job), code)
        })
      })

      job.timer = setTimeout(() => {
        job.timedOut = true
        this.terminateChild(job, 'timed_out', 'SIGTERM')
      }, job.timeoutMs)
      job.timer.unref?.()
    } catch (error) {
      this.finishJob(job, 'failed', null, error instanceof Error ? error.message : String(error))
    }
  }

  private statusForClose(job: ExecutionJob): ExecutionStatus {
    if (job.timedOut) return 'timed_out'
    if (job.cancelRequested || job.error) return job.error && !job.cancelRequested ? 'failed' : 'cancelled'
    if (job.child?.signalCode) return 'failed'
    return job.exitCode === 0 ? 'completed' : 'failed'
  }

  private terminateChild(
    job: ExecutionJob,
    reason: 'timed_out' | 'cancelled',
    signal: NodeJS.Signals,
    message = 'Execution was cancelled.'
  ): Promise<void> {
    if (job.termination) return job.termination
    const child = job.child
    job.termination = (async () => {
      if (child && child.pid && process.platform === 'win32') {
        const treeKilled = await killWindowsProcessTree(child.pid)
        if (treeKilled) await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(signal) } catch { /* The process may already have exited. */ }
          await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL') } catch { /* The process may already have exited. */ }
            await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
          }
        }
      } else if (child) {
        try { child.kill(signal) } catch { /* The process may already have exited. */ }
        await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch { /* The process may already have exited. */ }
          await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
        }
      }
      if (!job.settled) {
        this.finishJob(job, reason, child?.exitCode ?? null, reason === 'timed_out' ? undefined : message)
      }
    })()
    return job.termination
  }

  private async finishAfterTermination(job: ExecutionJob, finish: () => void): Promise<void> {
    if (job.settled) return
    if (job.termination) await job.termination
    finish()
  }

  private appendOutput(job: ExecutionJob, stream: 'stdout' | 'stderr', chunk: Buffer): void {
    if (job.settled) return
    const decoder = stream === 'stdout' ? job.stdoutDecoder : job.stderrDecoder
    const redactor = stream === 'stdout' ? job.stdoutRedactor : job.stderrRedactor
    this.recordOutput(job, stream, redactor.push(decoder.write(chunk)))
  }

  private recordOutput(job: ExecutionJob, stream: 'stdout' | 'stderr', safeText: string): void {
    if (!safeText) return
    const bytes = Buffer.from(safeText, 'utf8')
    const remaining = this.maxOutputBytes - job.stdoutBytes - job.stderrBytes
    if (remaining <= 0) {
      job.truncated = true
      return
    }
    const kept = bytes.subarray(0, remaining)
    if (kept.length < bytes.length) job.truncated = true
    const text = kept.toString('utf8')
    if (stream === 'stdout') {
      job.stdout += text
      job.stdoutBytes += kept.length
    } else {
      job.stderr += text
      job.stderrBytes += kept.length
    }
    job.sequence += 1
    this.emit(job, 'execution:output', {
      stream,
      chunk: text,
      sequence: job.sequence,
      truncated: job.truncated,
    })
  }

  private flushOutput(job: ExecutionJob): void {
    this.recordOutput(job, 'stdout', job.stdoutRedactor.push(job.stdoutDecoder.end()) + job.stdoutRedactor.end())
    this.recordOutput(job, 'stderr', job.stderrRedactor.push(job.stderrDecoder.end()) + job.stderrRedactor.end())
  }

  private finishJob(job: ExecutionJob, status: ExecutionStatus, exitCode: number | null, error?: string): void {
    if (job.settled) return
    job.settled = true
    job.status = status
    job.exitCode = exitCode
    job.finishedAt = Date.now()
    if (error) job.error = redactCredentialText(error)
    this.flushOutput(job)
    if (job.timer) clearTimeout(job.timer)
    job.timer = null

    const outputRef = this.writeArtifact(job)
    try {
      this.repositories.executions.finish(job.id, status, exitCode, outputRef)
    } catch (error) {
      this.logger.error('execution:persist:failed', {
        executionId: job.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }

    if (job.started && job.child) {
      this.emit(job, 'command:completed', {
        executionId: job.id,
        status,
        exitCode,
        durationMs: job.startedAt === null ? 0 : job.finishedAt - job.startedAt,
      })
    }
    this.emit(job, eventTypeFor(status), {
      status,
      exitCode,
      ...(job.error ? { error: job.error } : {}),
    })
    this.logger.info(eventTypeFor(status), {
      executionId: job.id,
      workflowId: job.request.workflowId,
      status,
      exitCode,
    })

    if (job.started) this.activeJobs = Math.max(0, this.activeJobs - 1)
    if (status === 'completed') {
      job.resolve(this.view(job))
    } else {
      job.reject(errorFor(job, status))
    }
    this.drain()
  }

  private writeArtifact(job: ExecutionJob): string | null {
    const content = [
      '=== stdout ===',
      job.stdout,
      '',
      '=== stderr ===',
      job.stderr,
      '',
      ...(job.truncated ? ['[output truncated]', ''] : []),
    ].join('\n')
    try {
      const filePath = path.join(this.artifactDirectory, `${job.id}.log`)
      fs.writeFileSync(filePath, content, 'utf8')
      const artifact = this.repositories.artifacts.create({
        workflowId: job.request.workflowId,
        taskId: job.request.taskId ?? null,
        agentId: job.request.agentId ?? null,
        kind: 'log',
        name: `execution-${job.id}.log`,
        filePath,
        checksum: createHash('sha256').update(content, 'utf8').digest('hex'),
        sizeBytes: Buffer.byteLength(content, 'utf8'),
      })
      return artifact.id
    } catch (error) {
      this.logger.error('execution:artifact:failed', {
        executionId: job.id,
        message: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  private buildEnv(commandEnv: Record<string, string> | undefined): Record<string, string> {
    const env: Record<string, string> = {}
    for (const key of BASE_ENV_KEYS) {
      const match = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === key.toLowerCase())
      if (match && process.env[match] !== undefined) env[match] = process.env[match]!
    }
    for (const [key, value] of Object.entries(commandEnv ?? {})) {
      const upper = key.toUpperCase()
      if (COMMAND_ENV_ALLOWLIST.has(upper) || upper.startsWith('FORGE_')) env[key] = value
    }
    return env
  }

  private emit(job: ExecutionJob, type: EventType, payload: Record<string, unknown>): void {
    this.events.emit({
      workflowId: job.request.workflowId,
      taskId: job.request.taskId ?? null,
      agentId: job.request.agentId ?? null,
      type,
      correlationId: job.id,
      payload: { executionId: job.id, ...payload },
    })
  }

  private view(job: ExecutionJob): ExecutionJobView {
    return {
      id: job.id,
      status: job.status,
      exitCode: job.exitCode,
      stdout: job.stdout,
      stderr: job.stderr,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      ...(job.error ? { error: job.error } : {}),
      worktreeId: job.request.worktreeId ?? null,
    }
  }
}
