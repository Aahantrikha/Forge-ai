import { execFile, type ExecFileOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  newId,
  type CleanupWorktreeInput,
  type CreateWorktreeInput,
  type EventType,
  type Worktree,
  type WorktreeDiff,
  type WorktreeFileChange,
  type WorktreeGitState,
  type WorktreeInspection,
  type WorktreeStatus,
} from '../../src/shared/domain'
import { ForgeErrorImpl, type ForgeErrorCode } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { StructuredLogger } from '../observability/logger'
import type { Repositories } from '../persistence/repositories'
import type { ApprovalService } from '../security/approval-service'
import { DIFF_WITHHELD, inspectDiffText, safeDiffPath } from '../verification/diff-publication'
import { isNonRegularChange, parseRawZ, pathProblem, REGULAR_FILE_MODES } from '../verification/diff-facts'
import { runGit } from '../verification/git'
import { isEnvFile } from '../verification/static-checks'

const execFileAsync = promisify(execFile) as (
  file: string,
  args: string[],
  options: ExecFileOptions
) => Promise<{ stdout: string; stderr: string }>

const DEFAULT_GIT_TIMEOUT_MS = 15_000
const MAX_BRANCH_LENGTH = 200
const SAFE_REF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const COMMIT_HASH = /^[0-9a-fA-F]{40,64}$/

let worktreeHooksDirectory: string | null = null

function emptyWorktreeHooksDirectory(): string {
  if (worktreeHooksDirectory && fs.existsSync(worktreeHooksDirectory)) return worktreeHooksDirectory
  worktreeHooksDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-worktree-nohooks-'))
  return worktreeHooksDirectory
}

interface GitResult {
  stdout: string
  stderr: string
}

interface WorktreeListEntry {
  path: string
  head?: string
  branch?: string
  detached?: boolean
  prunable?: boolean
}

interface StatusChanges {
  modified: WorktreeFileChange[]
  untracked: WorktreeFileChange[]
  conflicted: WorktreeFileChange[]
  hasChanges: boolean
  gitState: WorktreeGitState
}

export interface WorktreeManagerOptions {
  repositories: Repositories
  events: TypedEventBus
  logger: StructuredLogger
  approvals: ApprovalService
  rootDirectory?: string
  gitTimeoutMs?: number
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function hasControlChars(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0)
    return code <= 0x1f || code === 0x7f
  })
}

function nodeErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code ?? '')
  }
  return undefined
}

function gitErrorDetails(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== 'object') return { cause: describeError(error) }
  const candidate = error as { stdout?: unknown; stderr?: unknown; code?: unknown; killed?: boolean }
  return {
    cause: describeError(error),
    stdout: typeof candidate.stdout === 'string' ? candidate.stdout.trim() : '',
    stderr: typeof candidate.stderr === 'string' ? candidate.stderr.trim() : '',
    exitCode: typeof candidate.code === 'number' ? candidate.code : undefined,
    killed: candidate.killed === true,
  }
}

function forgeError(
  error: unknown,
  fallback: { code: ForgeErrorCode; message: string; details?: Record<string, unknown> }
): ForgeErrorImpl {
  if (error instanceof ForgeErrorImpl) return error
  const nodeCode = nodeErrorCode(error)
  let code = fallback.code
  if (nodeCode === 'ENOENT') code = 'NOT_FOUND'
  else if (nodeCode === 'EACCES' || nodeCode === 'EPERM') code = 'PERMISSION_DENIED'
  else if (nodeCode === 'ETIMEDOUT') code = 'TIMEOUT'
  else if (nodeCode?.startsWith('SQLITE_CONSTRAINT')) code = 'CONFLICT'
  return new ForgeErrorImpl(code, fallback.message, {
    ...fallback.details,
    cause: describeError(error),
    ...(nodeCode ? { nodeCode } : {}),
  })
}

function recoded(
  error: unknown,
  code: ForgeErrorCode,
  message: string,
  details: Record<string, unknown>
): ForgeErrorImpl {
  const previous = error instanceof ForgeErrorImpl ? { code: error.code, message: error.message } : undefined
  return new ForgeErrorImpl(code, message, {
    ...details,
    ...gitErrorDetails(error),
    ...(previous ? { previous } : {}),
  })
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new ForgeErrorImpl('INVALID_ARGUMENT', message, details)
}

function conflict(message: string, details: Record<string, unknown> = {}): never {
  throw new ForgeErrorImpl('CONFLICT', message, details)
}

function notFound(message: string, details: Record<string, unknown> = {}): never {
  throw new ForgeErrorImpl('NOT_FOUND', message, details)
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  if (relative === '') return true
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false
  return !path.isAbsolute(relative)
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  if (a === b) return true
  return process.platform === 'win32' && a.toLowerCase() === b.toLowerCase()
}

function assertSafePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(`${label} must be a non-empty string.`, { [label]: value })
  }
  const trimmed = value.trim()
  if (hasControlChars(trimmed)) {
    invalid(`${label} contains unsupported control characters.`, { [label]: trimmed })
  }
  if (!path.isAbsolute(trimmed)) {
    invalid(`${label} must be an absolute path.`, { [label]: trimmed })
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    invalid(`${label} must not contain path traversal segments.`, { [label]: trimmed })
  }
  return trimmed
}

function canonicalDirectory(value: string, label: string): string {
  const safe = assertSafePath(value, label)
  let real: string
  try {
    real = fs.realpathSync.native(path.resolve(safe))
  } catch (error) {
    throw forgeError(error, {
      code: 'NOT_FOUND',
      message: `${label} does not exist.`,
      details: { [label]: safe },
    })
  }
  let stats: fs.Stats
  try {
    stats = fs.statSync(real)
  } catch (error) {
    throw forgeError(error, {
      code: 'NOT_FOUND',
      message: `${label} cannot be inspected.`,
      details: { [label]: safe, canonicalPath: real },
    })
  }
  if (!stats.isDirectory()) {
    invalid(`${label} must be a directory.`, { [label]: safe, canonicalPath: real })
  }
  return real
}

function validateOptionalId(value: string | null | undefined, label: string): void {
  if (value === undefined || value === null) return
  if (typeof value !== 'string' || value.trim().length === 0 || hasControlChars(value)) {
    invalid(`${label} must be a non-empty string without control characters.`, { [label]: value })
  }
}

function sanitizeBranchPart(value: string, maxLength = 64): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, maxLength)
    .replace(/-+$|\.+$/g, '')
  return cleaned || 'id'
}

function validateBranch(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid('branch must be a non-empty string.', { branch: value })
  }
  const branch = value.trim()
  if (
    hasControlChars(branch) ||
    /\s/.test(branch) ||
    branch.includes('\\') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.toLowerCase().includes('.lock') ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.startsWith('refs/heads/') ||
    branch.length > MAX_BRANCH_LENGTH
  ) {
    invalid('branch is not a safe Git branch name.', { branch })
  }
  const segments = branch.split('/')
  if (segments.some((segment) => segment.length === 0 || !SAFE_REF_SEGMENT.test(segment) || segment.endsWith('.'))) {
    invalid('branch contains an unsafe path segment.', { branch })
  }
  return branch
}

function validateBaseRef(value: string | undefined): string {
  const baseRef = value === undefined ? 'HEAD' : value.trim()
  if (baseRef.length === 0) invalid('baseRef must be a non-empty string.', { baseRef: value })
  if (
    hasControlChars(baseRef) ||
    baseRef.includes('..') ||
    baseRef.includes('@{') ||
    baseRef.includes('\\') ||
    baseRef.startsWith('-')
  ) {
    invalid('baseRef is not a safe Git revision.', { baseRef })
  }
  return baseRef
}

function isConflictCode(code: string): boolean {
  return code.includes('U') || code === 'AA' || code === 'DD'
}

function parseStatus(output: string): Omit<StatusChanges, 'gitState' | 'hasChanges'> {
  const modified: WorktreeFileChange[] = []
  const untracked: WorktreeFileChange[] = []
  const conflicted: WorktreeFileChange[] = []
  const fields = output.split('\0')

  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]
    if (entry.length < 4) continue
    const code = entry.slice(0, 2)
    const filePath = entry.slice(3)
    if (code[0] === 'R' || code[0] === 'C') index += 1
    const change: WorktreeFileChange = { path: filePath, status: code.trim() || code[0] }
    if (code === '??') untracked.push(change)
    else if (isConflictCode(code)) conflicted.push(change)
    else modified.push(change)
  }

  return { modified, untracked, conflicted }
}

function deriveState(changes: Omit<StatusChanges, 'gitState' | 'hasChanges'>): StatusChanges {
  const gitState: WorktreeGitState = changes.conflicted.length > 0
    ? 'conflicted'
    : changes.modified.length > 0
      ? 'modified'
      : changes.untracked.length > 0
        ? 'untracked'
        : 'clean'
  return {
    ...changes,
    hasChanges: changes.modified.length + changes.untracked.length + changes.conflicted.length > 0,
    gitState,
  }
}

function deriveStatus(gitState: WorktreeGitState): WorktreeStatus {
  if (gitState === 'conflicted') return 'dirty'
  if (gitState === 'clean') return 'active'
  return 'modified'
}

function hadChanges(record: Worktree): boolean {
  return record.gitState !== 'clean' || record.status === 'modified' || record.status === 'dirty'
}

function unquoteGitPath(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string
    } catch {
      return value.slice(1, -1)
    }
  }
  return value
}

function parseWorktreeList(output: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = []
  let current: WorktreeListEntry | null = null

  for (const line of output.split(/\r?\n/)) {
    if (line.length === 0) continue
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: unquoteGitPath(line.slice('worktree '.length)) }
      continue
    }
    if (!current) continue
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length)
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length)
    else if (line === 'detached') current.detached = true
    else if (line.startsWith('prunable')) current.prunable = true
  }
  if (current) entries.push(current)
  return entries
}

export class WorktreeManager {
  private readonly repositories: Repositories
  private readonly events: TypedEventBus
  private readonly logger: StructuredLogger
  private readonly approvals: ApprovalService
  private readonly rootDirectory: string
  private readonly canonicalRootDirectory: string
  private readonly gitTimeoutMs: number

  constructor(options: WorktreeManagerOptions) {
    if (!options?.repositories || !options.events || !options.logger || !options.approvals) {
      invalid('WorktreeManager requires repositories, events, logger, and approvals.')
    }
    this.repositories = options.repositories
    this.events = options.events
    this.logger = options.logger
    this.approvals = options.approvals

    if (options.gitTimeoutMs !== undefined && (!Number.isFinite(options.gitTimeoutMs) || options.gitTimeoutMs <= 0)) {
      invalid('gitTimeoutMs must be a positive number.', { gitTimeoutMs: options.gitTimeoutMs })
    }
    this.gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS

    const requestedRoot = options.rootDirectory ?? path.join(os.tmpdir(), 'forge-worktrees')
    const safeRoot = assertSafePath(requestedRoot, 'rootDirectory')
    const resolvedRoot = path.resolve(safeRoot)
    try {
      fs.mkdirSync(resolvedRoot, { recursive: true })
    } catch (error) {
      throw forgeError(error, {
        code: 'PERMISSION_DENIED',
        message: 'Unable to create the managed worktree root directory.',
        details: { rootDirectory: safeRoot },
      })
    }
    this.rootDirectory = resolvedRoot
    this.canonicalRootDirectory = canonicalDirectory(resolvedRoot, 'rootDirectory')
  }

  getManagedRoot(): string {
    return this.canonicalRootDirectory
  }

  async create(input: CreateWorktreeInput): Promise<Worktree> {
    return this.run('create', { sourceRepository: input?.sourceRepository }, async () => {
      if (!input || typeof input !== 'object') invalid('input must be an object.')
      validateOptionalId(input.workflowId, 'workflowId')
      validateOptionalId(input.agentId, 'agentId')
      validateOptionalId(input.taskId, 'taskId')
      if ('path' in input) {
        invalid('Worktree target paths cannot be supplied; they are generated by the manager.', {
          attemptedPath: (input as CreateWorktreeInput & { path?: unknown }).path,
        })
      }

      const sourceRepository = await this.resolveSource(input.sourceRepository)
      const baseCommit = await this.resolveBaseCommit(sourceRepository, input.baseRef)
      const branch = await this.selectBranch(sourceRepository, input)

      const id = newId()
      const worktreePath = path.join(this.rootDirectory, id)
      const canonicalWorktreePath = path.join(this.canonicalRootDirectory, id)
      const relativePath = path.relative(this.rootDirectory, worktreePath)
      if (
        !isWithin(this.rootDirectory, worktreePath) ||
        !isWithin(this.canonicalRootDirectory, canonicalWorktreePath) ||
        relativePath !== id
      ) {
        throw new ForgeErrorImpl('INTERNAL', 'Generated worktree path escaped the managed root directory.', {
          rootDirectory: this.rootDirectory,
          canonicalRootDirectory: this.canonicalRootDirectory,
          worktreePath,
        })
      }
      if (this.repositories.worktrees.getByPath(worktreePath) || fs.existsSync(worktreePath)) {
        conflict('Generated worktree path is already in use.', { worktreePath })
      }

      await this.git(['worktree', 'add', '-b', branch, worktreePath, baseCommit], sourceRepository)

      let worktree: Worktree
      try {
        worktree = this.repositories.worktrees.create({
          id,
          workflowId: input.workflowId ?? null,
          agentId: input.agentId ?? null,
          taskId: input.taskId ?? null,
          sourceRepository,
          path: worktreePath,
          branch,
          baseCommit,
        })
      } catch (error) {
        await this.git(['worktree', 'remove', '--force', worktreePath], sourceRepository).catch(() => undefined)
        await this.git(['branch', '-D', branch], sourceRepository).catch(() => undefined)
        throw forgeError(error, {
          code: 'INTERNAL',
          message: 'Failed to persist the worktree registration.',
          details: { worktreeId: id, branch, worktreePath },
        })
      }

      this.emit('worktree:created', worktree, {
        worktreeId: worktree.id,
        sourceRepository: worktree.sourceRepository,
        path: worktree.path,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        workflowId: worktree.workflowId,
        agentId: worktree.agentId,
        taskId: worktree.taskId,
      })
      this.logger.info('worktree:created', {
        worktreeId: worktree.id,
        branch: worktree.branch,
        path: worktree.path,
        sourceRepository: worktree.sourceRepository,
      })
      return worktree
    })
  }

  async list(): Promise<Worktree[]> {
    return this.run('list', {}, async () => {
      const records = this.repositories.worktrees.listActive()
      const verified: Worktree[] = []
      for (const record of records) {
        try {
          await this.verifyWorktree(record)
          verified.push(record)
        } catch (error) {
          this.logger.warn('worktree:verification-failed', {
            worktreeId: record.id,
            path: record.path,
            error: describeError(error),
          })
          this.repositories.worktrees.update(record.id, { status: 'error', gitState: 'unknown' })
        }
      }
      return verified
    })
  }

  async inspect(worktreeId: string): Promise<WorktreeInspection> {
    return this.run('inspect', { worktreeId }, async () => {
      const record = this.requireRecord(worktreeId)
      const realPath = await this.verifyWorktree(record)
      const inspection = await this.readInspection(record, realPath)
      const status = deriveStatus(inspection.gitState)
      const transitionedToChanges = !hadChanges(record) && inspection.hasChanges

      this.repositories.worktrees.update(record.id, { status, gitState: inspection.gitState })
      if (transitionedToChanges) {
        this.emit('worktree:modified', record, {
          worktreeId: record.id,
          sourceRepository: record.sourceRepository,
          path: record.path,
          branch: record.branch,
          gitState: inspection.gitState,
          status,
          modified: inspection.modified,
          untracked: inspection.untracked,
          conflicted: inspection.conflicted,
          hasChanges: inspection.hasChanges,
        })
        this.logger.info('worktree:modified', {
          worktreeId: record.id,
          gitState: inspection.gitState,
          modified: inspection.modified.length,
          untracked: inspection.untracked.length,
          conflicted: inspection.conflicted.length,
        })
      }
      return inspection
    })
  }

  async getStatus(worktreeId: string): Promise<WorktreeInspection> {
    return this.inspect(worktreeId)
  }

  async getDiff(worktreeId: string): Promise<WorktreeDiff> {
    return this.run('diff', { worktreeId }, async () => {
      const record = this.requireRecord(worktreeId)
      const realPath = await this.verifyWorktree(record)
      const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color']
      const [diff, raw] = await Promise.all([
        runGit(realPath, [...args, 'HEAD', '--']),
        runGit(realPath, [...args, '--raw', '--no-abbrev', '-z', 'HEAD', '--']),
      ])
      const files = parseRawZ(raw.stdout)
      const unsafePath = files.some((file) => isEnvFile(file.path) || pathProblem(file.path)
        || safeDiffPath(file.path) !== file.path || isNonRegularChange(file)
        || (file.oldMode !== '000000' && !REGULAR_FILE_MODES.has(file.oldMode)))
      const inspected = unsafePath ? null : inspectDiffText(diff.stdoutBuffer)
      return {
        worktreeId: record.id,
        branch: record.branch,
        diff: inspected ?? DIFF_WITHHELD,
        files: files.map((file) => ({ path: safeDiffPath(file.path), status: file.status })),
      }
    })
  }

  async requestCleanup(worktreeId: string, input: CleanupWorktreeInput = {}): Promise<Worktree> {
    return this.run('cleanup', { worktreeId }, async () => {
      const force = input?.force === true
      const record = this.requireRecord(worktreeId)

      this.emit('worktree:cleanup_requested', record, {
        worktreeId: record.id,
        sourceRepository: record.sourceRepository,
        path: record.path,
        branch: record.branch,
        force,
      })

      if (record.status === 'removed') {
        conflict('Worktree has already been removed.', { worktreeId })
      }

      const inspection = await this.inspect(worktreeId)
      if (inspection.hasChanges && !force) {
        throw new ForgeErrorImpl('CONFLICT', 'Worktree has uncommitted changes; cleanup requires force authorization.', {
          worktreeId,
          gitState: inspection.gitState,
          modified: inspection.modified,
          untracked: inspection.untracked,
          conflicted: inspection.conflicted,
        })
      }

      const realPath = await this.verifyWorktree(this.requireRecord(worktreeId))
      if (force) {
        const approvalPayload = {
          worktreeId: record.id,
          workflowId: record.workflowId ?? '',
          taskId: record.taskId,
          agentId: record.agentId,
          path: realPath,
          branch: record.branch,
          head: inspection.head,
          force: true,
          hasChanges: inspection.hasChanges,
          modified: inspection.modified.map((change) => change.path),
          untracked: inspection.untracked.map((change) => change.path),
          conflicted: inspection.conflicted.map((change) => change.path),
        }
        if (!approvalPayload.workflowId) {
          invalid('Force cleanup requires a worktree with a workflow id.', { worktreeId })
        }
        const hash = this.approvals.hashWorktreeCleanup(approvalPayload)
        if (!this.approvals.consume(input.approvalId, hash, 'worktree_cleanup')) {
          const pending = this.approvals.requestForWorktreeCleanup(approvalPayload)
          throw new ForgeErrorImpl(
            'APPROVAL_REQUIRED',
            'Force cleanup requires approval for the exact worktree state.',
            { approvalId: pending.id, hash, worktreeId, force: true }
          )
        }
      }

      this.repositories.worktrees.update(record.id, { status: 'removing' })
      try {
        await this.git(['worktree', 'remove', ...(force ? ['--force'] : []), realPath], record.sourceRepository)
      } catch (error) {
        throw recoded(
          error,
          inspection.hasChanges ? 'CONFLICT' : 'INTERNAL',
          'Failed to remove the git worktree.',
          { worktreeId, path: realPath, branch: record.branch, force }
        )
      }

      try {
        await this.git(['branch', force ? '-D' : '-d', record.branch], record.sourceRepository)
      } catch (error) {
        this.logger.warn('worktree:branch-delete-skipped', {
          worktreeId,
          branch: record.branch,
          error: describeError(error),
        })
      }

      const removedAt = Date.now()
      const updated = this.repositories.worktrees.update(record.id, {
        status: 'removed',
        gitState: 'clean',
        removedAt,
      }) ?? record

      this.emit('worktree:cleanup_completed', updated, {
        worktreeId: updated.id,
        sourceRepository: updated.sourceRepository,
        path: updated.path,
        branch: updated.branch,
        force,
        removedAt,
      })
      this.logger.info('worktree:cleanup_completed', { worktreeId: updated.id, force })
      return updated
    })
  }

  private async run<T>(
    operation: string,
    details: Record<string, unknown>,
    fn: () => Promise<T>
  ): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      throw forgeError(error, {
        code: 'INTERNAL',
        message: `Worktree ${operation} failed.`,
        details: { operation, ...details },
      })
    }
  }

  private async git(args: string[], cwd?: string): Promise<GitResult> {
    const hardening = ['-c', `core.hooksPath=${emptyWorktreeHooksDirectory()}`]
    const command = cwd ? ['-C', cwd, ...hardening, ...args] : [...hardening, ...args]
    try {
      return await execFileAsync('git', command, {
        encoding: 'utf8',
        timeout: this.gitTimeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      })
    } catch (error) {
      throw forgeError(error, {
        code: 'INTERNAL',
        message: `Git command failed: git ${args.join(' ')}`,
        details: { args: command, cwd, ...gitErrorDetails(error) },
      })
    }
  }

  private emit(type: EventType, record: Worktree, payload: Record<string, unknown>): void {
    this.events.emit({
      type,
      workflowId: record.workflowId,
      agentId: record.agentId,
      taskId: record.taskId,
      payload,
    })
  }

  private requireRecord(worktreeId: string): Worktree {
    if (typeof worktreeId !== 'string' || worktreeId.trim().length === 0) {
      invalid('worktreeId must be a non-empty string.', { worktreeId })
    }
    const record = this.repositories.worktrees.getById(worktreeId)
    if (!record) {
      notFound('Worktree is not registered.', { worktreeId })
    }
    return record
  }

  private async resolveSource(sourceRepository: unknown): Promise<string> {
    const safe = assertSafePath(sourceRepository, 'sourceRepository')
    const canonical = canonicalDirectory(safe, 'sourceRepository')
    let result: GitResult
    try {
      result = await this.git(['rev-parse', '--show-toplevel'], canonical)
    } catch (error) {
      throw recoded(error, 'NOT_FOUND', 'sourceRepository is not inside a Git work tree.', {
        sourceRepository: canonical,
      })
    }
    const rawTop = result.stdout.trim()
    if (rawTop.length === 0) {
      notFound('Git did not report a work tree root.', { sourceRepository: canonical })
    }
    const topCandidate = path.isAbsolute(rawTop) ? rawTop : path.resolve(canonical, rawTop)
    const top = canonicalDirectory(topCandidate, 'git work tree root')
    if (!isWithin(top, canonical)) {
      invalid('sourceRepository is outside the Git work tree root.', {
        sourceRepository: canonical,
        gitWorkTreeRoot: top,
      })
    }
    return canonical
  }

  private async resolveBaseCommit(sourceRepository: string, baseRefInput: string | undefined): Promise<string> {
    const baseRef = validateBaseRef(baseRefInput)
    let result: GitResult
    try {
      result = await this.git(['rev-parse', '--verify', `${baseRef}^{commit}`], sourceRepository)
    } catch (error) {
      throw recoded(error, 'INVALID_ARGUMENT', 'baseRef does not resolve to a commit.', {
        baseRef,
        sourceRepository,
      })
    }
    const commit = result.stdout.trim().split(/\s+/)[0]
    if (!COMMIT_HASH.test(commit)) {
      throw new ForgeErrorImpl('INTERNAL', 'Git returned an invalid base commit.', { baseRef, commit })
    }
    return commit
  }

  private async selectBranch(sourceRepository: string, input: CreateWorktreeInput): Promise<string> {
    if (input.branch !== undefined) {
      const branch = validateBranch(input.branch)
      if (await this.branchExists(sourceRepository, branch)) {
        conflict('Branch name is already in use.', { branch, sourceRepository })
      }
      return branch
    }

    const workflowPart = sanitizeBranchPart(input.workflowId ?? 'workflow')
    const identityPart = sanitizeBranchPart(
      input.agentId ?? input.taskId ?? randomUUID().replace(/-/g, '').slice(0, 8)
    )
    const base = `forge/${workflowPart}/${identityPart}`
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const branch = attempt === 1 ? base : `${base}-${attempt}`.slice(0, MAX_BRANCH_LENGTH)
      if (!await this.branchExists(sourceRepository, branch)) return branch
    }
    conflict('Unable to generate a collision-free branch name.', { base, sourceRepository })
  }

  private async branchExists(sourceRepository: string, branch: string): Promise<boolean> {
    if (this.repositories.worktrees.getByBranch(branch)) return true
    try {
      await this.git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], sourceRepository)
      return true
    } catch (error) {
      if (error instanceof ForgeErrorImpl && error.details?.exitCode === 1) return false
      throw error
    }
  }

  private async verifyWorktree(record: Worktree): Promise<string> {
    let realPath: string
    try {
      realPath = canonicalDirectory(record.path, 'worktree path')
    } catch (error) {
      if (error instanceof ForgeErrorImpl && error.code === 'INVALID_ARGUMENT') {
        throw new ForgeErrorImpl('NOT_FOUND', 'Registered worktree path is unsafe.', {
          worktreeId: record.id,
          path: record.path,
        })
      }
      throw forgeError(error, {
        code: 'NOT_FOUND',
        message: 'Registered worktree path no longer exists.',
        details: { worktreeId: record.id, path: record.path },
      })
    }
    const expectedPath = path.join(this.canonicalRootDirectory, record.id)
    if (!isWithin(this.canonicalRootDirectory, realPath) || !samePath(expectedPath, realPath)) {
      notFound('Registered worktree path is outside the managed root.', {
        worktreeId: record.id,
        path: record.path,
        canonicalPath: realPath,
        expectedPath,
      })
    }

    let topResult: GitResult
    try {
      topResult = await this.git(['rev-parse', '--show-toplevel'], realPath)
    } catch (error) {
      throw recoded(error, 'NOT_FOUND', 'Registered worktree path is not a Git work tree.', {
        worktreeId: record.id,
        path: realPath,
      })
    }
    const rawTop = topResult.stdout.trim()
    if (rawTop.length === 0) {
      notFound('Git did not report a work tree root for the registered path.', { worktreeId: record.id })
    }
    const topCandidate = path.isAbsolute(rawTop) ? rawTop : path.resolve(realPath, rawTop)
    const top = canonicalDirectory(topCandidate, 'worktree git root')
    if (!samePath(top, realPath)) {
      notFound('Registered path is not the root of its Git work tree.', {
        worktreeId: record.id,
        path: realPath,
        gitWorkTreeRoot: top,
      })
    }

    let listResult: GitResult
    try {
      listResult = await this.git(['worktree', 'list', '--porcelain'], record.sourceRepository)
    } catch (error) {
      throw recoded(error, 'NOT_FOUND', 'Unable to read the source repository worktree list.', {
        worktreeId: record.id,
        sourceRepository: record.sourceRepository,
      })
    }
    const entries = parseWorktreeList(listResult.stdout)
    const match = entries.find((entry) => {
      try {
        const candidate = path.isAbsolute(entry.path)
          ? entry.path
          : path.resolve(record.sourceRepository, entry.path)
        return samePath(canonicalDirectory(candidate, 'listed worktree path'), realPath)
      } catch {
        return false
      }
    })
    if (!match) {
      notFound('Registered worktree is not present in the source repository worktree list.', {
        worktreeId: record.id,
        path: realPath,
      })
    }
    const expectedBranch = `refs/heads/${record.branch}`
    if (match.branch && match.branch !== expectedBranch) {
      notFound('Registered worktree branch does not match Git.', {
        worktreeId: record.id,
        expectedBranch,
        actualBranch: match.branch,
      })
    }
    return realPath
  }

  private async readInspection(record: Worktree, realPath: string): Promise<WorktreeInspection> {
    const headResult = await this.git(['rev-parse', 'HEAD'], realPath)
    const head = headResult.stdout.trim()
    if (!COMMIT_HASH.test(head)) {
      throw new ForgeErrorImpl('INTERNAL', 'Git returned an invalid worktree HEAD.', {
        worktreeId: record.id,
        head,
      })
    }
    const statusResult = await this.git(['status', '--porcelain=v1', '-z'], realPath)
    const state = deriveState(parseStatus(statusResult.stdout))
    return {
      worktreeId: record.id,
      branch: record.branch,
      head,
      gitState: state.gitState,
      modified: state.modified,
      untracked: state.untracked,
      conflicted: state.conflicted,
      hasChanges: state.hasChanges,
    }
  }
}
