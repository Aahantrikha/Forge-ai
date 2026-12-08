import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ReadAgentMessagesToolArgsSchema, SendAgentMessageToolArgsSchema, type Agent, type AgentMessage, type ExecutionJobView, type StructuredCommand, type ToolName } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import { PathGuard, PathGuardError } from '../security/path-guard'
import { ToolRegistry } from '../security/tool-permissions'
import { EXECUTION_PROFILES, type ForgeToolName } from './execution-profiles'
import type { SessionBinding } from './permission-mediator'

const MAX_PATH_LENGTH = 1_024
const MAX_READ_BYTES = 256 * 1024
const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_LIST_ENTRIES = 500
const MAX_SEARCH_FILES = 5_000
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_SEARCH_RESULTS = 100
const MAX_COMMAND_OUTPUT = 16 * 1024
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules'])

const TOOL_NAME_MAP: Partial<Record<ForgeToolName, ToolName>> = {
  read_file: 'read_file',
  list_directory: 'list_directory',
  search_codebase: 'search_codebase',
  write_file: 'write_file',
  edit_file: 'edit_file',
  run_command: 'execute_command',
}

export type CommandRunner = (
  agentId: string,
  command: StructuredCommand,
  options: { tool: 'execute_command'; approvalId?: string }
) => Promise<ExecutionJobView>

/** Tools with side effects; for workers they only ever run inside the agent's assigned worktree. */
const SIDE_EFFECT_TOOLS: ReadonlySet<ForgeToolName> = new Set(['write_file', 'edit_file', 'run_command'])
const UNUSABLE_WORKTREE_STATUSES = new Set(['removing', 'removed', 'error'])

export interface ForgeToolExecutorOptions {
  /**
   * `dispatch` is REQUIRED (review R-3): it lets the executor recognise an
   * agent bound to a dispatch attempt, whose missing narrowing entry fails CLOSED.
   */
  repositories: Pick<Repositories, 'agents' | 'worktrees' | 'messages' | 'tasks'> & { dispatch: Pick<Repositories['dispatch'], 'getByAgentId'> }
  toolRegistry?: ToolRegistry
  /** Late-bound so the composition root can wire AgentRuntime after construction. */
  getCommandRunner: () => CommandRunner | null
  /** Per-agent Agent Profile narrowing. Defaults to the process-wide registry. */
  narrowing?: AgentToolNarrowingRegistry
  /** Where profile / scope refusals are published. Defaults to the process-wide channel. */
  refusals?: ToolRefusalChannel
  /** Best-effort event publication after the message is durably recorded. */
  onMessageCreated?: (message: AgentMessage) => void
  /** Durable main-process audit. A failed write prevents a side-effect call. */
  recordToolAudit?: (record: ToolAuditRecord) => void
}

export interface ToolAuditRecord {
  workflowId: string
  taskId: string
  attemptId: string
  agentId: string
  callId: string
  tool: 'write_file' | 'edit_file' | 'run_command'
  status: 'started' | 'completed' | 'failed'
  /** Normalized repository-relative path, never content or absolute root. */
  path: string | null
  /** Only the exact display-allowlisted command is shown to reviewers. */
  commandLabel: string | null
  /** Same single-use approval ID is recorded on request and approved retry. */
  approvalId: string | null
  failureCode: string | null
}

function displayCommandLabel(args: Record<string, unknown>): string | null {
  const rawArgs = args.args ?? []
  const cwd = args.cwd ?? '.'
  return args.executable === 'node' && Array.isArray(rawArgs) && rawArgs.length === 1 &&
    rawArgs[0] === 'check.cjs' && cwd === '.' ? 'node check.cjs' : null
}

/** Why a worker's Forge tool call was refused by profile or scope enforcement. */
export type ToolRefusalKind = 'profile_tool' | 'read_only' | 'scope' | 'narrowing_missing'

export interface ToolRefusal {
  agentId: string
  workflowId: string
  taskId: string | null
  tool: ForgeToolName
  kind: ToolRefusalKind
  reason: string
}

export type ToolRefusalListener = (refusal: ToolRefusal) => void

/**
 * Process-wide channel for profile / scope refusals (task E2, m-5). It is
 * independent of any narrowing registry instance, so a registry mismatch or a
 * lost entry is still observed by the attempt's executor.
 */
export class ToolRefusalChannel {
  private readonly listeners = new Set<ToolRefusalListener>()

  on(listener: ToolRefusalListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(refusal: ToolRefusal): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(Object.freeze({ ...refusal }))
      } catch {
        // Observers never change the refusal itself.
      }
    }
  }
}

export const toolRefusals = new ToolRefusalChannel()

function refused(kind: ToolRefusalKind, message: string): ForgeErrorImpl {
  return new ForgeErrorImpl('PERMISSION_DENIED', message, { refusal: kind })
}

function refusalKindOf(error: unknown): ToolRefusalKind | null {
  if (!(error instanceof ForgeErrorImpl) || error.code !== 'PERMISSION_DENIED') return null
  const kind = error.details?.refusal
  return kind === 'profile_tool' || kind === 'read_only' || kind === 'scope' || kind === 'narrowing_missing' ? kind : null
}

/** Re-throws an agent-path PERMISSION_DENIED as a classified refusal (message unchanged). */
function asRefusal(error: unknown, fallback: ToolRefusalKind): unknown {
  if (!(error instanceof ForgeErrorImpl) || error.code !== 'PERMISSION_DENIED' || refusalKindOf(error)) return error
  const kind: ToolRefusalKind = /cannot use tool/.test(error.message) ? 'profile_tool' : fallback
  return new ForgeErrorImpl('PERMISSION_DENIED', error.message, { ...(error.details ?? {}), refusal: kind })
}

/**
 * Agent Profile narrowing of one running agent instance (task E2). It can
 * only REMOVE capabilities on top of the agent record (whose availableTools
 * and writableOwnership are already narrowed) and the worker ceiling.
 */
export interface AgentToolNarrowing {
  /** Forge tools this agent may use: worker ceiling ∩ profile snapshot toolPermissions. */
  allowedTools: readonly ForgeToolName[]
  /** No writes and no commands at all. */
  readOnly: boolean
  /**
   * Every write target must match at least one glob in EACH set (set
   * intersection). An empty set means nothing is writable.
   */
  writableGlobSets: ReadonlyArray<readonly string[]>
}

function hasWildcard(value: string): boolean {
  return /[*?]/.test(value)
}

/**
 * Sound subset test for the ToolRegistry glob dialect: true only when EVERY
 * path matched by `inner` is also matched by `outer`. Conservative: it
 * returns false whenever it cannot prove containment.
 */
export function globSubsumes(outer: string, inner: string): boolean {
  if (outer === inner) return true
  if (outer === '**') return true
  if (outer.endsWith('/**')) {
    const prefix = outer.slice(0, -3)
    // `P/**` matches exactly the paths that start with the literal "P/".
    return prefix.length > 0 && !hasWildcard(prefix) && inner.startsWith(`${prefix}/`)
  }
  return false
}

/**
 * A single glob list whose matches are a SUBSET of (a ∩ b): for every pair
 * the narrower glob is kept when containment is provable; pairs that cannot
 * be proven are dropped (fail closed — never wider than the true
 * intersection). Persisted on the agent record so the ToolRegistry ownership
 * check enforces the profile globs even without a narrowing entry.
 */
export function intersectGlobLists(a: readonly string[], b: readonly string[]): string[] {
  const result: string[] = []
  const add = (glob: string) => {
    if (!result.includes(glob)) result.push(glob)
  }
  for (const left of a) {
    for (const right of b) {
      if (globSubsumes(left, right)) add(right)
      else if (globSubsumes(right, left)) add(left)
      else for (const glob of [...directoryTailIntersection(left, right), ...directoryTailIntersection(right, left)]) add(glob)
    }
  }
  return result
}

/**
 * Proves `P/**` ∩ `**\/T` (literal directory P, single-segment tail pattern T)
 * = { `P/T`, `P/**\/T` } — EXACTLY the true intersection in this dialect:
 * `**\/T` matches any path whose last segment matches T below at least one
 * directory, and in this dialect `P/**\/T` needs an intermediate segment, so
 * direct children are covered by `P/T`. Any other shape yields nothing.
 */
function directoryTailIntersection(directoryGlob: string, tailGlob: string): string[] {
  if (!directoryGlob.endsWith('/**') || !tailGlob.startsWith('**/')) return []
  const prefix = directoryGlob.slice(0, -3)
  const tail = tailGlob.slice(3)
  if (prefix.length === 0 || hasWildcard(prefix)) return []
  if (tail.length === 0 || tail.includes('/') || tail.includes('**')) return []
  return [`${prefix}/${tail}`, `${prefix}/**/${tail}`]
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '')
  let pattern = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        pattern += '.*'
        index += 1
      } else {
        pattern += '[^/]*'
      }
    } else if (char === '?') {
      pattern += '[^/]'
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${pattern}$`)
}

/**
 * True when a repository-relative path may be written under `narrowing`:
 * never a protected path (.git, secrets), never for readOnly, and it must
 * match every glob set. Same glob semantics as ToolRegistry ownership.
 */
export function isWritableUnderNarrowing(relativePath: string, narrowing: AgentToolNarrowing): boolean {
  const normalized = relativePath.replace(/\\/g, '/')
  if (normalized.length === 0 || normalized === '.' || isProtectedPath(normalized)) return false
  if (normalized.split('/').some((segment) => segment === '..')) return false
  if (narrowing.readOnly) return false
  return narrowing.writableGlobSets.every((set) => set.some((glob) => globToRegExp(glob).test(normalized)))
}

/**
 * Main-process registry of per-agent narrowing. Entries are frozen copies;
 * the executor that created an agent registers it before the first prompt
 * and removes it once the agent is terminal (a terminal agent can no longer
 * use tools at all).
 */
export class AgentToolNarrowingRegistry {
  private readonly entries = new Map<string, AgentToolNarrowing>()

  set(agentId: string, narrowing: AgentToolNarrowing): void {
    this.entries.set(
      agentId,
      Object.freeze({
        allowedTools: Object.freeze([...narrowing.allowedTools]),
        readOnly: narrowing.readOnly,
        writableGlobSets: Object.freeze(narrowing.writableGlobSets.map((set) => Object.freeze([...set]))),
      })
    )
  }

  get(agentId: string): AgentToolNarrowing | null {
    return this.entries.get(agentId) ?? null
  }

  delete(agentId: string): void {
    this.entries.delete(agentId)
  }
}

/** Shared by the OpencodeRuntime's executor and the AgentTaskExecutor (single main process). */
export const sharedAgentToolNarrowing = new AgentToolNarrowingRegistry()

interface Scope {
  root: string
  agent: Agent | null
}

function denied(message: string): ForgeErrorImpl {
  return new ForgeErrorImpl('PERMISSION_DENIED', message)
}

function invalid(message: string): ForgeErrorImpl {
  return new ForgeErrorImpl('INVALID_ARGUMENT', message)
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function stringArg(args: Record<string, unknown>, key: string, options: { optional?: boolean; max?: number } = {}): string {
  const value = args[key]
  if (value === undefined || value === null) {
    if (options.optional) return ''
    throw invalid(`"${key}" is required.`)
  }
  if (typeof value !== 'string') throw invalid(`"${key}" must be a string.`)
  if (options.max !== undefined && Buffer.byteLength(value, 'utf8') > options.max) {
    throw invalid(`"${key}" is too large.`)
  }
  return value
}

/**
 * Validates a model-supplied path BEFORE it touches the filesystem. Only
 * root-relative paths are accepted; the real-path containment check happens
 * afterwards in PathGuard.
 */
export function normalizeRelativePath(input: string): string {
  if (input.length === 0 || input.length > MAX_PATH_LENGTH) throw invalid('Path is empty or too long.')
  if (input.includes('\0')) throw invalid('Path contains a null byte.')
  if (path.win32.isAbsolute(input) || path.posix.isAbsolute(input) || /^[A-Za-z]:/.test(input)) {
    throw denied('Only paths relative to the assigned workspace are accepted.')
  }
  const segments = input.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== '.')
  for (const segment of segments) {
    if (segment === '..') continue
    // ":" would address an NTFS alternate data stream; trailing dots/spaces are
    // silently stripped by Windows, so the checked name would not be the real one.
    if (segment.includes(':')) throw denied('Path segment contains ":".')
    if (/[. ]$/.test(segment)) throw denied('Path segment ends with a dot or space.')
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) throw denied('Path uses a reserved device name.')
    if (/[<>"|?*]/.test(segment) || Array.from(segment).some((char) => char.charCodeAt(0) < 32)) {
      throw invalid('Path contains unsupported characters.')
    }
  }
  return segments.length === 0 ? '.' : segments.join(path.sep)
}

/** Files Forge tools never read or write, regardless of role or ownership. */
export function isProtectedPath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean)
  if (segments.some((segment) => segment.toLowerCase() === '.git')) return true
  const base = (segments[segments.length - 1] ?? '').toLowerCase()
  if (/^\.env($|\.)/.test(base) && !base.endsWith('.example')) return true
  if (/\.(pem|key|pfx|p12|keystore)$/.test(base)) return true
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return true
  return false
}

/**
 * Executes Forge-owned tools in the main process. Every file operation
 * validates the REAL target path (junctions and symlinks resolved) against
 * the session's root, and worker writes additionally pass the shared
 * ToolRegistry role and writableOwnership checks. OpenCode's native file and
 * terminal tools are never involved.
 */
export class ForgeToolExecutor {
  private readonly toolRegistry: ToolRegistry
  private readonly narrowing: AgentToolNarrowingRegistry
  private readonly refusals: ToolRefusalChannel

  constructor(private readonly options: ForgeToolExecutorOptions) {
    this.toolRegistry = options.toolRegistry ?? new ToolRegistry()
    this.narrowing = options.narrowing ?? sharedAgentToolNarrowing
    this.refusals = options.refusals ?? toolRefusals
  }

  async execute(tool: ForgeToolName, rawArgs: unknown, binding: SessionBinding): Promise<string> {
    if (!EXECUTION_PROFILES[binding.profile].forgeTools.includes(tool)) {
      throw denied(`Tool "${tool}" is not available in this session.`)
    }
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) throw invalid('Tool arguments must be an object.')
    const args = rawArgs as Record<string, unknown>
    const scope = this.resolveScope(binding)
    let audit: Omit<ToolAuditRecord, 'status'> | null = null
    const boundAttempt = scope.agent && SIDE_EFFECT_TOOLS.has(tool)
      ? this.options.repositories.dispatch.getByAgentId(scope.agent.id)
      : null
    if (scope.agent && boundAttempt) {
      if (!this.options.recordToolAudit) throw denied('Task tool audit is unavailable; refusing side-effect tool.')
      if (boundAttempt.workflowId !== binding.workflowId || boundAttempt.taskId !== binding.taskId ||
          boundAttempt.taskId !== scope.agent.assignedTaskId || binding.agentId !== scope.agent.id) {
        throw denied('Tool call is not bound to the current dispatch attempt.')
      }
      let relative: string | null = null
      if ((tool === 'write_file' || tool === 'edit_file') && typeof args.path === 'string') {
        try { relative = normalizeRelativePath(args.path).replace(/\\/g, '/') } catch { /* Failed call is still audited without its untrusted path. */ }
      }
      audit = {
        workflowId: boundAttempt.workflowId, taskId: boundAttempt.taskId, attemptId: boundAttempt.id,
        agentId: scope.agent.id, callId: randomUUID(),
        tool: tool as ToolAuditRecord['tool'], path: relative,
        commandLabel: tool === 'run_command' ? displayCommandLabel(args) : null,
        approvalId: tool === 'run_command' && typeof args.approvalId === 'string' && args.approvalId.length > 0 && args.approvalId.length <= 128 ? args.approvalId : null,
        failureCode: null,
      }
      this.options.recordToolAudit({ ...audit, status: 'started' })
    }
    try {
      const result = await this.dispatchTool(tool, args, scope, binding)
      if (audit) this.options.recordToolAudit!({ ...audit, status: 'completed' })
      return result
    } catch (error) {
      if (audit) {
        try {
          const commandAudit = audit.tool === 'run_command'
          this.options.recordToolAudit!({
            ...audit,
            status: 'failed',
            approvalId: commandAudit
              ? error instanceof ForgeErrorImpl && typeof error.details?.approvalId === 'string'
                ? error.details.approvalId
                : audit.approvalId
              : null,
            failureCode: commandAudit ? (error instanceof ForgeErrorImpl ? error.code : 'INTERNAL') : null,
          })
        } catch { /* Preserve the original failure; an incomplete audit cannot pass review. */ }
      }
      const kind = scope.agent ? refusalKindOf(error) : null
      if (scope.agent && kind) {
        this.refusals.publish({
          agentId: scope.agent.id,
          workflowId: scope.agent.workflowId,
          taskId: scope.agent.assignedTaskId,
          tool,
          kind,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      throw error
    }
  }

  private async dispatchTool(tool: ForgeToolName, args: Record<string, unknown>, scope: Scope, binding: SessionBinding): Promise<string> {
    if (scope.agent) this.assertProfileAllows(scope.agent, tool)
    if (scope.agent && SIDE_EFFECT_TOOLS.has(tool)) this.assertWorktreeRoot(scope.agent, scope.root)

    switch (tool) {
      case 'read_file':
        return this.readFile(scope, args)
      case 'list_directory':
        return this.listDirectory(scope, args)
      case 'search_codebase':
        return this.searchCodebase(scope, args)
      case 'write_file':
        return this.writeFile(scope, args)
      case 'edit_file':
        return this.editFile(scope, args)
      case 'run_command':
        return this.runCommand(scope, args)
      case 'send_message':
        return this.sendMessage(scope, args, binding)
      case 'read_messages':
        return this.readMessages(scope, args, binding)
    }
  }

  private sendMessage(scope: Scope, args: Record<string, unknown>, binding: SessionBinding): string {
    const parsed = SendAgentMessageToolArgsSchema.safeParse(args)
    if (!parsed.success) throw invalid('Message fields are invalid or exceed the allowed length.')
    const sender = scope.agent
    if (!sender || binding.agentId !== sender.id || binding.workflowId !== sender.workflowId) {
      throw denied('Only the authenticated worker session may send an agent message.')
    }
    const taskId = binding.taskId ?? sender.assignedTaskId
    if (binding.taskId && sender.assignedTaskId !== binding.taskId) {
      throw denied('Worker session does not own the selected task.')
    }
    if (taskId) {
      const task = this.options.repositories.tasks.getById(taskId)
      if (!task || task.workflowId !== sender.workflowId) throw denied('Worker task is outside its workflow.')
    }
    const { receiverId, type, content, correlationId } = parsed.data
    if (receiverId) {
      const receiver = this.options.repositories.agents.getById(receiverId)
      if (!receiver || receiver.workflowId !== sender.workflowId || receiver.id === sender.id) {
        throw denied('Receiver must be another agent in the same workflow.')
      }
      if (receiver.status === 'completed' || receiver.status === 'failed' || receiver.status === 'terminated') {
        throw denied('Receiver is terminal and cannot read a direct message.')
      }
      if (this.options.repositories.messages.isInboxClosed(receiver.id)) {
        throw denied('Receiver has finished its inbox and cannot read a direct message.')
      }
    }
    const message = this.options.repositories.messages.create({
      workflowId: sender.workflowId,
      senderId: sender.id,
      receiverId: receiverId ?? null,
      type,
      // Preserve the originating task for the human timeline; broadcasts are
      // made workflow-visible by the inbox query, regardless of this task ID.
      taskId,
      content,
      correlationId: correlationId ?? null,
    })
    try {
      this.options.onMessageCreated?.(message)
    } catch {
      // Persisted communication is authoritative; an event subscriber cannot undo it.
    }
    return `Message recorded (${message.id}).`
  }

  private readMessages(scope: Scope, args: Record<string, unknown>, binding: SessionBinding): string {
    const parsed = ReadAgentMessagesToolArgsSchema.safeParse(args)
    if (!parsed.success) throw invalid('Message read arguments are invalid.')
    const agent = scope.agent
    if (!agent || binding.agentId !== agent.id || binding.workflowId !== agent.workflowId) {
      throw denied('Only the authenticated worker session may read agent messages.')
    }
    const taskId = binding.taskId ?? agent.assignedTaskId
    if (binding.taskId && agent.assignedTaskId !== binding.taskId) {
      throw denied('Worker session does not own the selected task.')
    }
    if (taskId) {
      const task = this.options.repositories.tasks.getById(taskId)
      if (!task || task.workflowId !== agent.workflowId) throw denied('Worker task is outside its workflow.')
    }
    const page = this.options.repositories.messages.listVisiblePage(agent.id, agent.workflowId, parsed.data.cursor ?? 0)
    return JSON.stringify(page)
  }

  private resolveScope(binding: SessionBinding): Scope {
    if (binding.profile === 'worker') {
      const agent = binding.agentId ? this.options.repositories.agents.getById(binding.agentId) : null
      if (!agent) throw denied('Session is not bound to a registered agent.')
      if (agent.status === 'failed' || agent.status === 'terminated' || agent.status === 'completed') {
        throw denied(`Agent is ${agent.status} and may not use tools.`)
      }
      // Read fresh on every call: worktree assignment changes the root.
      return { root: agent.filesystemPermissions.roots[0] ?? agent.workingDirectory, agent }
    }
    if (binding.profile === 'chat') {
      if (!binding.toolRoot) throw denied('Session has no workspace root.')
      return { root: binding.toolRoot, agent: null }
    }
    throw denied('This session may not use tools.')
  }

  /**
   * A worker's writes and commands happen only in its own worktree, never in
   * the user's repository. The agent must have an assigned, usable worktree
   * owned by it and its workflow, and its tool root must be exactly that
   * worktree's real path.
   */
  private assertWorktreeRoot(agent: Agent, root: string): void {
    if (!agent.worktreeId) throw denied('Writes and commands require an assigned worktree; this agent has none.')
    const worktree = this.options.repositories.worktrees.getById(agent.worktreeId)
    if (!worktree || UNUSABLE_WORKTREE_STATUSES.has(worktree.status)) {
      throw denied('The assigned worktree is not available.')
    }
    if (worktree.workflowId !== agent.workflowId || (worktree.agentId !== null && worktree.agentId !== agent.id)) {
      throw denied('The assigned worktree is not owned by this agent and workflow.')
    }
    let worktreeReal: string
    let rootReal: string
    try {
      worktreeReal = fs.realpathSync.native(worktree.path)
      rootReal = fs.realpathSync.native(root)
    } catch {
      throw denied('The assigned worktree is not available.')
    }
    if (!samePath(worktreeReal, rootReal)) throw denied("The agent's workspace root is not its assigned worktree.")
  }

  /**
   * Resolves a model-supplied relative path to a real path inside the scope
   * root. For agents this goes through ToolRegistry (role + ownership); chat
   * sessions are read-only and only need containment.
   */
  private authorize(scope: Scope, tool: ForgeToolName, input: string): { resolved: string; relative: string } {
    if (!scope.agent) return this.authorizePath(scope, tool, input)
    try {
      if (!TOOL_NAME_MAP[tool]) throw denied('Tool does not authorize a filesystem path.')
      return this.authorizePath(scope, tool, input)
    } catch (error) {
      // Every worker path refusal is a classified, published scope refusal.
      throw asRefusal(error, 'scope')
    }
  }

  private authorizePath(scope: Scope, tool: ForgeToolName, input: string): { resolved: string; relative: string } {
    const relativeInput = normalizeRelativePath(input)
    let guard: PathGuard
    try {
      guard = new PathGuard(scope.root)
    } catch {
      throw denied('Workspace root is not available.')
    }
    const candidate = path.join(guard.getRoot(), relativeInput)
    let resolved: string
    if (scope.agent) {
      if (tool === 'write_file' || tool === 'edit_file') this.assertWithinNarrowing(scope.agent, guard, candidate)
      // Present the registry with the canonical root so its own guard agrees with ours.
      const agent: Agent = {
        ...scope.agent,
        filesystemPermissions: { ...scope.agent.filesystemPermissions, roots: [guard.getRoot()] },
      }
      const permission = TOOL_NAME_MAP[tool]
      if (!permission) throw denied('Tool does not authorize a filesystem path.')
      resolved = this.toolRegistry.authorize(agent, permission, candidate) ?? ''
      if (!resolved) throw denied('Path could not be authorized.')
    } else {
      try {
        resolved = guard.resolve(candidate)
      } catch (error) {
        if (error instanceof PathGuardError) throw denied('Path is outside the workspace.')
        throw error
      }
    }
    const relative = path.relative(guard.getRoot(), resolved)
    if (isProtectedPath(relative)) throw denied('This path is protected and cannot be accessed by tools.')
    return { resolved, relative: relative.replace(/\\/g, '/') || '.' }
  }

  /**
   * E2 profile narrowing on the REAL resolved path (links followed), checked
   * before the agent-record ownership check so its refusal is attributable.
   */
  private assertWithinNarrowing(agent: Agent, guard: PathGuard, candidate: string): void {
    const narrowing = this.narrowing.get(agent.id)
    if (!narrowing) return
    let real: string
    try {
      real = guard.resolve(candidate)
    } catch (error) {
      if (error instanceof PathGuardError) throw refused('scope', 'Path is outside the workspace.')
      throw error
    }
    const relative = path.relative(guard.getRoot(), real).replace(/\\/g, '/')
    if (!isWritableUnderNarrowing(relative, narrowing)) {
      throw refused('scope', `"${relative}" is outside this agent's writable scope (profile narrowing).`)
    }
  }

  /**
   * Agent Profile narrowing, enforced here in main and never by prompt: a
   * tool the profile snapshot does not grant is refused even if the model
   * calls it, and a read-only profile can neither write nor run commands.
   * Fail CLOSED: an agent bound to a dispatch attempt must have a narrowing
   * entry; without one every side-effect tool is refused.
   */
  private assertProfileAllows(agent: Agent, tool: ForgeToolName): void {
    const narrowing = this.narrowing.get(agent.id)
    if (!narrowing) {
      if (SIDE_EFFECT_TOOLS.has(tool) && this.isAttemptBound(agent.id)) {
        throw refused('narrowing_missing', `Tool "${tool}" refused: this task agent has no profile narrowing in force.`)
      }
      return
    }
    if (!narrowing.allowedTools.includes(tool)) {
      throw refused('profile_tool', `Tool "${tool}" is not permitted by this agent's profile.`)
    }
    if (narrowing.readOnly && SIDE_EFFECT_TOOLS.has(tool)) {
      throw refused('read_only', `Tool "${tool}" is not permitted for a read-only profile.`)
    }
  }

  private isAttemptBound(agentId: string): boolean {
    return this.options.repositories.dispatch.getByAgentId(agentId) !== null
  }

  private readFile(scope: Scope, args: Record<string, unknown>): string {
    const { resolved, relative } = this.authorize(scope, 'read_file', stringArg(args, 'path'))
    const { fd, stats } = openSingleLinkFile(new PathGuard(scope.root).getRoot(), resolved)
    try {
      const buffer = Buffer.alloc(Math.min(stats.size, MAX_READ_BYTES))
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
      const content = buffer.subarray(0, read)
      if (content.subarray(0, 8_192).includes(0)) throw invalid('File appears to be binary.')
      const truncated = stats.size > read
      return `${relative}${truncated ? ` (first ${read} of ${stats.size} bytes)` : ''}\n${content.toString('utf8')}`
    } finally {
      fs.closeSync(fd)
    }
  }

  private listDirectory(scope: Scope, args: Record<string, unknown>): string {
    const { resolved, relative } = this.authorize(scope, 'list_directory', stringArg(args, 'path', { optional: true }) || '.')
    if (!this.statExisting(resolved).isDirectory()) throw invalid('Path is not a directory.')
    const entries = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((entry) => entry.name.toLowerCase() !== '.git')
      .sort((a, b) => a.name.localeCompare(b.name))
    const lines = entries.slice(0, MAX_LIST_ENTRIES).map((entry) => {
      if (entry.isSymbolicLink()) return `${entry.name} (link, not followed)`
      return entry.isDirectory() ? `${entry.name}/` : entry.name
    })
    if (entries.length > MAX_LIST_ENTRIES) lines.push(`... ${entries.length - MAX_LIST_ENTRIES} more entries not shown`)
    return `${relative}\n${lines.join('\n')}`
  }

  private searchCodebase(scope: Scope, args: Record<string, unknown>): string {
    const query = stringArg(args, 'query', { max: 512 })
    if (query.length === 0) throw invalid('"query" must not be empty.')
    const { resolved } = this.authorize(scope, 'search_codebase', stringArg(args, 'path', { optional: true }) || '.')
    if (!this.statExisting(resolved).isDirectory()) throw invalid('Path is not a directory.')
    const guard = new PathGuard(scope.root)
    const results: string[] = []
    let scanned = 0
    const stack = [resolved]
    while (stack.length > 0 && results.length < MAX_SEARCH_RESULTS && scanned < MAX_SEARCH_FILES) {
      const directory = stack.pop()!
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        // Links and junctions are never followed: they are the escape route.
        if (entry.isSymbolicLink()) continue
        const full = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name.toLowerCase())) stack.push(full)
          continue
        }
        if (!entry.isFile()) continue
        const relative = path.relative(guard.getRoot(), full)
        if (isProtectedPath(relative)) continue
        scanned += 1
        let text: string
        let fd: number | undefined
        try {
          const opened = openSingleLinkFile(guard.getRoot(), full)
          fd = opened.fd
          if (opened.stats.size > MAX_SEARCH_FILE_BYTES) continue
          const buffer = fs.readFileSync(fd)
          if (buffer.subarray(0, 8_192).includes(0)) continue
          text = buffer.toString('utf8')
        } catch {
          continue
        } finally {
          if (fd !== undefined) fs.closeSync(fd)
        }
        const lines = text.split('\n')
        for (let index = 0; index < lines.length && results.length < MAX_SEARCH_RESULTS; index += 1) {
          if (lines[index].includes(query)) {
            results.push(`${relative.replace(/\\/g, '/')}:${index + 1}: ${lines[index].trim().slice(0, 200)}`)
          }
        }
        if (results.length >= MAX_SEARCH_RESULTS || scanned >= MAX_SEARCH_FILES) break
      }
    }
    return results.length > 0 ? results.join('\n') : 'No matches.'
  }

  private writeFile(scope: Scope, args: Record<string, unknown>): string {
    const input = stringArg(args, 'path')
    const content = stringArg(args, 'content', { max: MAX_WRITE_BYTES })
    const overwrite = args.overwrite === true
    const { resolved, relative } = this.authorize(scope, 'write_file', input)
    const existed = this.commitFile(scope, 'write_file', input, resolved, content, overwrite ? 'either' : 'create')
    return `${existed ? 'Overwrote' : 'Created'} ${relative} (${Buffer.byteLength(content, 'utf8')} bytes).`
  }

  private editFile(scope: Scope, args: Record<string, unknown>): string {
    const input = stringArg(args, 'path')
    const oldText = stringArg(args, 'oldText', { max: MAX_WRITE_BYTES })
    const newText = stringArg(args, 'newText', { max: MAX_WRITE_BYTES })
    if (oldText.length === 0) throw invalid('"oldText" must not be empty.')
    const { resolved, relative } = this.authorize(scope, 'edit_file', input)
    const stats = this.statExisting(resolved)
    if (!stats.isFile()) throw invalid('Path is not a file.')
    if (stats.size > MAX_WRITE_BYTES) throw invalid('File is too large to edit.')
    // Do not read (and disclose to the model) a file that also exists under another name.
    if (stats.nlink > 1) throw denied('Target has multiple hard links; refusing to edit it.')
    const current = readSingleLinkFile(new PathGuard(scope.root).getRoot(), resolved)
    const first = current.indexOf(oldText)
    if (first < 0) throw new ForgeErrorImpl('CONFLICT', '"oldText" was not found in the file.')
    if (current.indexOf(oldText, first + 1) >= 0) {
      throw new ForgeErrorImpl('CONFLICT', '"oldText" matches more than once; provide more context.')
    }
    const next = current.slice(0, first) + newText + current.slice(first + oldText.length)
    if (Buffer.byteLength(next, 'utf8') > MAX_WRITE_BYTES) throw invalid('Edited file would be too large.')
    this.commitFile(scope, 'edit_file', input, resolved, next, 'existing')
    return `Edited ${relative}.`
  }

  /**
   * Performs the write. The target is re-authorized immediately before the
   * file is opened and its real path is verified again after opening, so a
   * path swapped for a link between check and use is refused. A same-user
   * process racing inside that window is outside what this can prevent.
   */
  private commitFile(
    scope: Scope,
    tool: 'write_file' | 'edit_file',
    input: string,
    expected: string,
    content: string,
    mode: 'create' | 'existing' | 'either'
  ): boolean {
    const parent = path.dirname(expected)
    fs.mkdirSync(parent, { recursive: true })
    const recheck = this.authorize(scope, tool, input)
    if (!samePath(recheck.resolved, expected)) throw denied('Path changed while it was being authorized.')

    const exists = fs.existsSync(expected)
    if (exists && mode === 'create') {
      throw new ForgeErrorImpl('CONFLICT', 'File already exists. Pass overwrite: true to replace it.')
    }
    if (!exists && mode === 'existing') throw new ForgeErrorImpl('NOT_FOUND', 'File does not exist.')

    if (exists) {
      const stats = fs.lstatSync(expected)
      if (!stats.isFile()) throw denied('Target is not a regular file.')
      // A hard link has no single real location: writing through it would also
      // change the same file under every other name, possibly outside the root.
      if (stats.nlink > 1) throw denied('Target has multiple hard links; refusing to write through it.')
      const fd = fs.openSync(expected, 'r+')
      try {
        // Re-check on the opened handle: the path could have been swapped for a hard link after the lstat.
        if (fs.fstatSync(fd).nlink !== 1) throw denied('Target has multiple hard links; refusing to write through it.')
        if (!samePath(fs.realpathSync.native(expected), expected)) throw denied('Target resolved outside its authorized path.')
        fs.ftruncateSync(fd, 0)
        fs.writeSync(fd, content, 0, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      return true
    }

    const fd = fs.openSync(expected, 'wx')
    let escaped = false
    try {
      escaped = !samePath(fs.realpathSync.native(expected), expected)
      if (!escaped) fs.writeSync(fd, content, 0, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    if (escaped) {
      fs.rmSync(expected, { force: true })
      throw denied('Target resolved outside its authorized path.')
    }
    return false
  }

  private async runCommand(scope: Scope, args: Record<string, unknown>): Promise<string> {
    const runner = this.options.getCommandRunner()
    if (!scope.agent || !runner) throw denied('Command execution is not available in this session.')
    const executable = stringArg(args, 'executable', { max: 260 })
    const rawArgs = args.args ?? []
    if (!Array.isArray(rawArgs) || rawArgs.some((value) => typeof value !== 'string')) {
      throw invalid('"args" must be an array of strings.')
    }
    const cwdInput = stringArg(args, 'cwd', { optional: true }) || '.'
    const approvalId = stringArg(args, 'approvalId', { optional: true, max: 128 })
    let guard: PathGuard
    try {
      guard = new PathGuard(scope.root)
    } catch {
      throw denied('Workspace root is not available.')
    }
    // CommandPolicy re-validates cwd, executable and arguments; this only maps the relative cwd.
    const command: StructuredCommand = {
      executable,
      args: rawArgs as string[],
      cwd: path.join(guard.getRoot(), normalizeRelativePath(cwdInput)),
    }
    // APPROVAL_REQUIRED propagates: describeToolError turns it into the
    // structured "approval pending" result the model sees (nothing executed).
    const job = await runner(scope.agent.id, command, {
      tool: 'execute_command',
      ...(approvalId ? { approvalId } : {}),
    })
    const clip = (value: string) => (value.length > MAX_COMMAND_OUTPUT ? `${value.slice(0, MAX_COMMAND_OUTPUT)}\n[truncated]` : value)
    return [
      `status: ${job.status}`,
      `exitCode: ${job.exitCode ?? 'null'}`,
      `stdout:\n${clip(job.stdout)}`,
      `stderr:\n${clip(job.stderr)}`,
    ].join('\n')
  }

  private statExisting(resolved: string): fs.Stats {
    try {
      return fs.statSync(resolved)
    } catch {
      throw new ForgeErrorImpl('NOT_FOUND', 'Path does not exist.')
    }
  }
}

/** Reads a file through one handle, refusing it if it has more than one hard link. */
function readSingleLinkFile(root: string, resolved: string): string {
  const { fd } = openSingleLinkFile(root, resolved)
  try {
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

/**
 * The authorization check happens before opening a path, so a concurrent
 * process could replace a checked path with an outside symlink in between.
 * Verify the canonical target after opening and compare its file identity to
 * the open descriptor. If the pathname changed again after verification,
 * reads still use the already-open descriptor to the verified file object.
 * Reject every multi-link file because NTFS aliases can cross the workspace
 * boundary even when the canonical pathname is inside it.
 */
function openSingleLinkFile(root: string, resolved: string): { fd: number; stats: fs.Stats } {
  const fd = fs.openSync(resolved, 'r')
  try {
    const stats = fs.fstatSync(fd)
    if (!stats.isFile()) throw invalid('Path is not a file.')
    if (stats.nlink !== 1) throw denied('Target has multiple hard links; refusing to read it.')
    let canonicalRoot: string
    let canonicalTarget: string
    let pathStats: fs.Stats
    try {
      canonicalRoot = fs.realpathSync.native(root)
      canonicalTarget = fs.realpathSync.native(resolved)
      pathStats = fs.statSync(canonicalTarget)
    } catch {
      throw denied('File changed while it was being opened; refusing to read it.')
    }
    if (!isWithinDirectory(canonicalRoot, canonicalTarget)) {
      throw denied('Target resolves outside the authorized workspace.')
    }
    if (stats.dev !== pathStats.dev || stats.ino !== pathStats.ino) {
      throw denied('File changed while it was being opened; refusing to read it.')
    }
    return { fd, stats }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

/** Converts an executor failure into text that is safe to show the model. */
export function describeToolError(error: unknown): string {
  if (error instanceof ForgeErrorImpl) {
    const approvalId = typeof error.details?.approvalId === 'string' ? error.details.approvalId : null
    if (error.code === 'APPROVAL_REQUIRED' && approvalId) {
      // Structured "approval pending" result (E2 / finding 12): nothing ran,
      // the agent is waiting (not failed), and the approval is single-use and
      // bound to the exact command and scope.
      return [
        `APPROVAL_REQUIRED: a human must approve this exact command. After approval, call run_command again with the identical arguments and approvalId "${approvalId}".`,
        'status: approval_pending',
        `approvalId: ${approvalId}`,
        'executed: false',
        'Do not retry until Forge tells you the decision.',
      ].join('\n')
    }
    if (error.code === 'PERMISSION_DENIED' || error.code === 'INVALID_ARGUMENT' || error.code === 'CONFLICT' || error.code === 'NOT_FOUND') {
      return `${error.code}: ${error.message}`
    }
    return `${error.code}: The operation was refused.`
  }
  return 'INTERNAL: The operation failed.'
}
