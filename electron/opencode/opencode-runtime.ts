import fs from 'node:fs'
import path from 'node:path'
import type { AgentMessage, EventDraft, EventType } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import { buildServerConfig, type ExecutionProfileName } from './execution-profiles'
import { ForgeToolExecutor, type CommandRunner, type ToolAuditRecord } from './forge-tools'
import { ForgeToolServer } from './forge-tool-server'
import type { OpencodeClient } from './opencode-client'
import { PermissionMediator, type SecurityRecord, type SessionBinding } from './permission-mediator'
import { OpencodeServerSupervisor } from './server-supervisor'

export interface OpencodeRuntimeOptions {
  /** Forge-owned directory (under userData). Nothing from a user repository lives here. */
  rootDirectory: string
  /** `dispatch` lets the tool executor fail closed for attempt-bound agents without narrowing (E2 R-3). */
  repositories: Pick<Repositories, 'agents' | 'worktrees' | 'dispatch' | 'messages' | 'tasks'>
  recordSecurity: (record: SecurityRecord) => void
  recordToolAudit?: (record: ToolAuditRecord) => void
  onMessageCreated?: (message: AgentMessage) => void
  binaryPath?: string
  pollIntervalMs?: number
}

type ViolationListener = (binding: SessionBinding, reason: string) => void
type ExitListener = (bindings: SessionBinding[]) => void

const SECURITY_EVENT_TYPES: Record<SecurityRecord['kind'], EventType> = {
  native_tool_rejected: 'security:tool_rejected',
  forge_tool_not_permitted: 'security:tool_rejected',
  unattributed_request: 'security:attribution_failed',
  malformed_request: 'security:attribution_failed',
  directory_mismatch: 'security:attribution_failed',
  ticket_expired: 'security:attribution_failed',
  ticket_rejected: 'security:attribution_failed',
  reply_failed: 'security:mediator_failure',
  profile_violation: 'security:profile_violation',
  profile_mismatch: 'security:profile_violation',
}

/** Server-supplied strings are untrusted; keep durable records small and bounded. */
function bounded(value: string | null, max: number): string | null {
  if (value === null) return null
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** Maps a mediator record to a durable event. Carries no credentials, prompts or file content. */
export function securityRecordToEvent(record: SecurityRecord): EventDraft {
  const detail = bounded(record.detail ?? null, 300)
  return {
    type: SECURITY_EVENT_TYPES[record.kind],
    workflowId: record.binding?.workflowId ?? null,
    agentId: record.binding?.agentId ?? null,
    taskId: record.binding?.taskId ?? null,
    payload: {
      kind: record.kind,
      permission: bounded(record.permission, 128),
      providerSessionId: bounded(record.providerSessionId, 128),
      profile: record.binding?.profile ?? null,
      ...(detail ? { detail } : {}),
    },
  }
}

/**
 * Composition of the hardened OpenCode stack: the owned server, the request
 * builder, the permission mediator and the Forge tool server. All of it lives
 * in the Electron main process; nothing here is reachable from the renderer.
 */
export class OpencodeRuntime {
  readonly mediator: PermissionMediator
  private readonly supervisor: OpencodeServerSupervisor
  private readonly toolServer: ForgeToolServer
  private readonly executor: ForgeToolExecutor
  private readonly violationListeners = new Set<ViolationListener>()
  private readonly exitListeners = new Set<ExitListener>()
  private commandRunner: CommandRunner | null = null
  private generation = 0
  private disposed = false

  constructor(private readonly options: OpencodeRuntimeOptions) {
    this.executor = new ForgeToolExecutor({
      repositories: options.repositories,
      getCommandRunner: () => this.commandRunner,
      onMessageCreated: options.onMessageCreated,
      recordToolAudit: options.recordToolAudit,
    })
    this.mediator = new PermissionMediator({
      getClient: () => this.supervisor.current()?.client ?? null,
      record: (record) => {
        try {
          options.recordSecurity(record)
        } catch {
          // Recording must never turn a rejection into an unhandled failure.
        }
      },
      onViolation: (binding, reason) => {
        for (const listener of this.violationListeners) listener(binding, reason)
      },
      pollDirectories: () => (['planner', 'chat', 'worker'] as const).map((profile) => this.profileDirectory(profile)),
    })
    this.toolServer = new ForgeToolServer({
      claimTicket: (tool) => this.mediator.claimTicket(tool),
      execute: (tool, args, ticket) => this.executor.execute(tool, args, ticket.binding),
    })
    this.supervisor = new OpencodeServerSupervisor({
      rootDirectory: options.rootDirectory,
      binaryPath: options.binaryPath,
      buildConfig: () => buildServerConfig(this.toolServer.getEndpoint()),
      onExit: () => {
        // Fail closed: every run on the dead server is over. Bindings are
        // released and any outstanding ticket revoked before anyone is told,
        // so nothing that server started can still be attributed or executed.
        const bindings = this.mediator.releaseAll('The OpenCode server stopped.')
        for (const binding of bindings) {
          this.record({
            kind: 'profile_violation',
            permission: null,
            providerSessionId: binding.providerSessionId,
            binding,
            detail: 'OpenCode server stopped; the run was failed closed and its binding released.',
          })
        }
        for (const listener of this.exitListeners) listener(bindings)
      },
    })
  }

  /** Records a durable security event. Never throws. */
  record(record: SecurityRecord): void {
    try {
      this.options.recordSecurity(record)
    } catch {
      // Recording must never turn a rejection into an unhandled failure.
    }
  }

  /** Wired after AgentRuntime exists; until then run_command is unavailable. */
  setCommandRunner(runner: CommandRunner | null): void {
    this.commandRunner = runner
  }

  onViolation(listener: ViolationListener): () => void {
    this.violationListeners.add(listener)
    return () => this.violationListeners.delete(listener)
  }

  onServerExit(listener: ExitListener): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  /** Increments every time a new server process is started. */
  getGeneration(): number {
    return this.generation
  }

  currentClient(): OpencodeClient | null {
    return this.supervisor.current()?.client ?? null
  }

  /**
   * Returns a client for a verified, Forge-owned server or throws. There is
   * no fallback to any other server.
   */
  async ensureStarted(): Promise<OpencodeClient> {
    if (this.disposed) throw new ForgeErrorImpl('CONFLICT', 'OpenCode runtime has been disposed.')
    const existing = this.supervisor.current()
    if (existing) return existing.client
    for (const profile of ['planner', 'chat', 'worker'] as const) this.sessionDirectory(profile)
    await this.toolServer.start()
    const server = await this.supervisor.ensureStarted()
    this.generation += 1
    this.mediator.start(this.options.pollIntervalMs)
    return server.client
  }

  /**
   * Every session runs in an empty, Forge-owned directory, never in the user
   * repository: all native tools are rejected, so OpenCode has no business
   * there, and repository files (config, agents, plugins, instructions)
   * stay out of its reach. A non-empty directory is refused.
   */
  sessionDirectory(profile: ExecutionProfileName): string {
    const directory = this.profileDirectory(profile)
    fs.mkdirSync(directory, { recursive: true })
    if (fs.readdirSync(directory).length > 0) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'OpenCode session directory is not empty; refusing to use it.')
    }
    return directory
  }

  private profileDirectory(profile: ExecutionProfileName): string {
    return path.join(this.options.rootDirectory, 'sessions', profile)
  }

  /** Synchronous, idempotent kill path used when a bounded shutdown runs out of time. */
  forceStop(reason = 'Forge is exiting.'): void {
    this.disposed = true
    this.mediator.stop()
    this.mediator.releaseAll(reason)
    this.supervisor.forceStop()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.mediator.stop()
    this.mediator.releaseAll('The OpenCode runtime was disposed.')
    await this.supervisor.stop()
    await this.toolServer.stop()
  }
}
