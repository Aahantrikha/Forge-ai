import path from 'node:path'
import {
  EXECUTION_PROFILES,
  FORGE_PERMISSION_PREFIX,
  isForgeToolName,
  type ExecutionProfileName,
  type ForgeToolName,
} from './execution-profiles'
import type { PermissionReply } from './opencode-client'

/** What Forge knows about a session it created. Requests from anything else are rejected. */
export interface SessionBinding {
  providerSessionId: string
  profile: ExecutionProfileName
  /** The Forge-owned, empty directory the OpenCode session runs in. */
  directory: string
  /** Root for Forge read tools in chat sessions; workers resolve theirs from the agent record. */
  toolRoot: string | null
  agentId: string | null
  workflowId: string | null
  taskId: string | null
}

export type SecurityRecordKind =
  | 'native_tool_rejected'
  | 'forge_tool_not_permitted'
  | 'unattributed_request'
  | 'malformed_request'
  | 'directory_mismatch'
  | 'ticket_expired'
  | 'ticket_rejected'
  | 'reply_failed'
  | 'profile_violation'
  | 'profile_mismatch'

export interface SecurityRecord {
  kind: SecurityRecordKind
  permission: string | null
  providerSessionId: string | null
  binding: SessionBinding | null
  detail?: string
}

/** The narrow slice of the request builder the mediator may use. */
export interface MediatorClient {
  replyPermission(requestId: string, reply: PermissionReply, directory: string): Promise<number>
  listPendingPermissions(directory: string): Promise<unknown[]>
  abortSession(sessionId: string, directory: string): Promise<void>
}

export interface PermissionMediatorOptions {
  getClient: () => MediatorClient | null
  record: (record: SecurityRecord) => void
  /** Called after a session is poisoned; the adapter fails the run. */
  onViolation: (binding: SessionBinding, reason: string) => void
  /** How long an approved Forge tool call has to arrive before its ticket expires. */
  ticketArrivalMs?: number
  /** Upper bound on how long one Forge tool call may hold the serialization lock. */
  ticketMaxHoldMs?: number
  /** Directories always polled for pending requests, even when no session is registered there. */
  pollDirectories?: () => readonly string[]
  now?: () => number
}

export interface ClaimedTicket {
  binding: SessionBinding
  tool: ForgeToolName
  /** Must be called exactly once when the tool call has finished. */
  complete: () => void
}

interface Ticket {
  binding: SessionBinding
  tool: ForgeToolName
  expiresAt: number
  claimed: boolean
  finished: boolean
  finish: () => void
}

interface ParsedRequest {
  id: string
  sessionID: string
  permission: string
}

function requestId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const id = (raw as Record<string, unknown>).id
  return typeof id === 'string' && /^per[A-Za-z0-9_]+$/.test(id) ? id : null
}

function parseRequest(raw: unknown): ParsedRequest | null {
  const id = requestId(raw)
  if (!id) return null
  const value = raw as Record<string, unknown>
  if (typeof value.sessionID !== 'string' || value.sessionID.length === 0) return null
  if (typeof value.permission !== 'string' || value.permission.length === 0) return null
  return { id, sessionID: value.sessionID, permission: value.permission }
}

function sameDirectory(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * Decides every OpenCode permission request in the trusted main process.
 *
 * Policy: default reject. Native OpenCode tools are never approved. The only
 * approvals are single-use tickets for Forge-owned tools, granted one at a
 * time, bound to a session Forge created and to one tool name, and expiring
 * quickly. There is no `always` reply anywhere in this code path.
 *
 * Fail-closed rules verified against OpenCode 1.19.6 behaviour (G0.3):
 *  - a session is never aborted while its request is still pending, because a
 *    late approval after an abort still executed the tool;
 *  - a request is only considered settled once the server acknowledged the
 *    reply, so a failed reply is retried by the poll loop;
 *  - requests are answered by request ID only, never through the legacy
 *    session-scoped endpoint, which accepted a mismatched session.
 */
export class PermissionMediator {
  private readonly sessions = new Map<string, SessionBinding>()
  private readonly poisoned = new Set<string>()
  /**
   * Sessions whose run was stopped (cancel, timeout, lost event stream). No
   * grant is issued for them until a new run starts, because OpenCode 1.19.6
   * still executes a tool approved after an abort and a request raised before
   * the stop can reach Forge after it (delayed event or next poll).
   */
  private readonly stopped = new Set<string>()
  private readonly settled = new Set<string>()
  private readonly inFlight = new Set<string>()
  private readonly ticketArrivalMs: number
  private readonly ticketMaxHoldMs: number
  private readonly now: () => number
  private active: Ticket | null = null
  private chain: Promise<void> = Promise.resolve()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private polling = false

  constructor(private readonly options: PermissionMediatorOptions) {
    this.ticketArrivalMs = options.ticketArrivalMs ?? 10_000
    this.ticketMaxHoldMs = options.ticketMaxHoldMs ?? 15 * 60_000
    this.now = options.now ?? Date.now
  }

  registerSession(binding: SessionBinding): void {
    this.sessions.set(binding.providerSessionId, Object.freeze({ ...binding }))
  }

  unregisterSession(providerSessionId: string): void {
    this.revokeTicket(providerSessionId, 'Session was unregistered.')
    this.sessions.delete(providerSessionId)
    this.stopped.delete(providerSessionId)
  }

  isStopped(providerSessionId: string): boolean {
    return this.stopped.has(providerSessionId)
  }

  /** Called only when a NEW run is about to start for this session. */
  resumeSession(providerSessionId: string): void {
    this.stopped.delete(providerSessionId)
  }

  /** Marks a registered session stopped without aborting (for example a new prompt that failed to send). */
  markStopped(providerSessionId: string): void {
    if (this.sessions.has(providerSessionId)) this.stopped.add(providerSessionId)
  }

  /**
   * Releases every binding and revokes any outstanding ticket. Used when the
   * server process is gone: nothing it started may still be attributed, and a
   * tool call arriving afterwards finds no ticket and no session.
   */
  releaseAll(reason: string): SessionBinding[] {
    const released = [...this.sessions.values()]
    this.revokeTicket(null, reason)
    this.sessions.clear()
    this.stopped.clear()
    return released
  }

  /**
   * Fails a session for a violation detected outside the permission flow
   * (for example a tool invocation in a deny-all session that the server
   * refused by rule). Pending requests are rejected before the abort.
   */
  async flagViolation(providerSessionId: string, reason: string): Promise<void> {
    const binding = this.sessions.get(providerSessionId)
    if (!binding) return
    this.violate(binding, reason)
    await this.abortSession(providerSessionId)
  }

  getBinding(providerSessionId: string): SessionBinding | null {
    return this.sessions.get(providerSessionId) ?? null
  }

  isPoisoned(providerSessionId: string): boolean {
    return this.poisoned.has(providerSessionId)
  }

  listBindings(): SessionBinding[] {
    return [...this.sessions.values()]
  }

  start(intervalMs = 2_000): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => void this.pollOnce(), intervalMs)
    this.pollTimer.unref?.()
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  /**
   * Picks up requests the event stream missed (dropped stream, delayed or
   * lost event). Every directory Forge runs sessions in is checked.
   */
  async pollOnce(extraDirectories: readonly string[] = []): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      const client = this.options.getClient()
      if (!client) return
      const directories = new Map<string, string>()
      const always = this.options.pollDirectories?.() ?? []
      for (const directory of [...always, ...extraDirectories, ...[...this.sessions.values()].map((entry) => entry.directory)]) {
        directories.set(path.resolve(directory).toLowerCase(), directory)
      }
      for (const directory of directories.values()) {
        let pending: unknown[]
        try {
          pending = await client.listPendingPermissions(directory)
        } catch {
          continue
        }
        for (const raw of pending) await this.handleRequest(raw, directory)
      }
    } finally {
      this.polling = false
    }
  }

  /** Entry point for both the event stream and the poll loop. Safe to call repeatedly with the same request. */
  async handleRequest(raw: unknown, directory: string): Promise<void> {
    const request = parseRequest(raw)
    if (!request) {
      const id = requestId(raw)
      this.options.record({
        kind: 'malformed_request',
        permission: null,
        providerSessionId: null,
        binding: null,
      })
      if (id && !this.settled.has(id)) await this.reject(id, directory, null)
      return
    }
    if (this.settled.has(request.id) || this.inFlight.has(request.id)) return
    this.inFlight.add(request.id)
    try {
      await this.decide(request, directory)
    } finally {
      this.inFlight.delete(request.id)
    }
  }

  /** Rejects everything still pending for a session. Always call this before aborting. */
  async rejectPendingForSession(providerSessionId: string): Promise<void> {
    const binding = this.sessions.get(providerSessionId)
    const client = this.options.getClient()
    if (!binding || !client) return
    let pending: unknown[]
    try {
      pending = await client.listPendingPermissions(binding.directory)
    } catch {
      return
    }
    for (const raw of pending) {
      const request = parseRequest(raw)
      if (request && request.sessionID === providerSessionId && !this.settled.has(request.id)) {
        await this.reject(request.id, binding.directory, binding)
      }
    }
  }

  /** Reject-then-abort. A bare abort would leave an approvable request behind. */
  async abortSession(providerSessionId: string): Promise<void> {
    // From this moment no grant is issued for the session until a new run starts.
    if (this.sessions.has(providerSessionId)) this.stopped.add(providerSessionId)
    // An approved-but-unclaimed call must not be able to run after the stop.
    this.revokeTicket(providerSessionId, 'Session was stopped before the approved call arrived.')
    const binding = this.sessions.get(providerSessionId)
    const client = this.options.getClient()
    if (!binding || !client) return
    await this.rejectPendingForSession(providerSessionId)
    try {
      await client.abortSession(providerSessionId, binding.directory)
    } catch {
      // The session is already idle or the server is gone; nothing can execute either way.
    }
    // Second sweep: a request raised while the abort was in flight is rejected too.
    await this.rejectPendingForSession(providerSessionId)
  }

  /**
   * Called by the Forge tool server when a tool call arrives. Attribution is
   * valid only if exactly one unexpired, unclaimed ticket for this tool exists.
   */
  claimTicket(tool: string): ClaimedTicket | null {
    const ticket = this.active
    const valid =
      ticket !== null &&
      !ticket.claimed &&
      !ticket.finished &&
      ticket.tool === tool &&
      this.now() < ticket.expiresAt &&
      !this.poisoned.has(ticket.binding.providerSessionId) &&
      !this.stopped.has(ticket.binding.providerSessionId) &&
      this.sessions.get(ticket.binding.providerSessionId) !== undefined
    if (!ticket || !valid) {
      this.options.record({
        kind: 'ticket_rejected',
        permission: `${FORGE_PERMISSION_PREFIX}${tool}`,
        providerSessionId: ticket?.binding.providerSessionId ?? null,
        binding: ticket?.binding ?? null,
        detail: ticket ? 'Ticket did not match the arriving tool call.' : 'No ticket was outstanding.',
      })
      return null
    }
    ticket.claimed = true
    return { binding: ticket.binding, tool: ticket.tool, complete: ticket.finish }
  }

  private async decide(request: ParsedRequest, directory: string): Promise<void> {
    const binding = this.sessions.get(request.sessionID) ?? null
    if (!binding) {
      this.options.record({
        kind: 'unattributed_request',
        permission: request.permission,
        providerSessionId: request.sessionID,
        binding: null,
      })
      await this.reject(request.id, directory, null)
      return
    }
    if (!sameDirectory(binding.directory, directory)) {
      this.options.record({
        kind: 'directory_mismatch',
        permission: request.permission,
        providerSessionId: request.sessionID,
        binding,
      })
      await this.reject(request.id, directory, binding)
      this.violate(binding, 'Permission request arrived from an unexpected location.')
      return
    }

    const profile = EXECUTION_PROFILES[binding.profile]
    const forgeTool = request.permission.startsWith(FORGE_PERMISSION_PREFIX)
      ? request.permission.slice(FORGE_PERMISSION_PREFIX.length)
      : null
    const permitted =
      forgeTool !== null &&
      isForgeToolName(forgeTool) &&
      profile.forgeTools.includes(forgeTool) &&
      !profile.failOnAnyRequest &&
      !this.poisoned.has(binding.providerSessionId) &&
      !this.stopped.has(binding.providerSessionId)

    if (!permitted) {
      const rejected = await this.reject(request.id, directory, binding)
      this.options.record({
        kind: forgeTool !== null && isForgeToolName(forgeTool) ? 'forge_tool_not_permitted' : 'native_tool_rejected',
        permission: request.permission,
        providerSessionId: request.sessionID,
        binding,
        ...(this.stopped.has(binding.providerSessionId)
          ? { detail: 'The run was stopped; no tool is approved until a new run starts.' }
          : {}),
      })
      if (profile.failOnAnyRequest && rejected) {
        this.violate(binding, 'A tool invocation was attempted in a deny-all session.')
        await this.abortSession(binding.providerSessionId)
      }
      return
    }

    await this.grantTicket(request, binding, forgeTool as ForgeToolName)
  }

  /** Serializes Forge tool approvals so an arriving call can only belong to one request. */
  private grantTicket(request: ParsedRequest, binding: SessionBinding, tool: ForgeToolName): Promise<void> {
    const run = async (): Promise<void> => {
      const client = this.options.getClient()
      if (
        !client ||
        this.poisoned.has(binding.providerSessionId) ||
        this.stopped.has(binding.providerSessionId) ||
        !this.sessions.has(binding.providerSessionId)
      ) {
        await this.reject(request.id, binding.directory, binding)
        return
      }

      let finish!: () => void
      const finished = new Promise<void>((resolve) => {
        finish = resolve
      })
      const ticket: Ticket = {
        binding,
        tool,
        expiresAt: this.now() + this.ticketArrivalMs,
        claimed: false,
        finished: false,
        finish: () => {
          ticket.finished = true
          finish()
        },
      }
      this.active = ticket

      let status: number
      try {
        status = await client.replyPermission(request.id, 'once', binding.directory)
      } catch {
        status = 0
      }
      if (status !== 200) {
        this.active = null
        ticket.finished = true
        if (status === 404) this.settled.add(request.id)
        else this.options.record({ kind: 'reply_failed', permission: request.permission, providerSessionId: binding.providerSessionId, binding })
        return
      }
      this.settled.add(request.id)

      // Phase 1: the approved call must arrive promptly, or the ticket dies unused.
      await Promise.race([finished, this.delay(this.ticketArrivalMs)])
      if (!ticket.claimed && !ticket.finished) {
        ticket.finished = true
        this.active = null
        this.options.record({ kind: 'ticket_expired', permission: request.permission, providerSessionId: binding.providerSessionId, binding })
        return
      }
      // Phase 2: hold the lock while Forge executes the tool, with a hard ceiling.
      await Promise.race([finished, this.delay(this.ticketMaxHoldMs)])
      ticket.finished = true
      this.active = null
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  /** Returns true only when the server confirmed the request can no longer be approved. */
  private async reject(id: string, directory: string, binding: SessionBinding | null): Promise<boolean> {
    const client = this.options.getClient()
    let status = 0
    if (client) {
      try {
        status = await client.replyPermission(id, 'reject', directory)
      } catch {
        status = 0
      }
    }
    if (status === 200 || status === 404) {
      this.settled.add(id)
      return true
    }
    // Not settled: the poll loop will retry. The session can no longer be trusted to be idle.
    this.options.record({
      kind: 'reply_failed',
      permission: null,
      providerSessionId: binding?.providerSessionId ?? null,
      binding,
      detail: `Reject was not acknowledged (status ${status}).`,
    })
    if (binding) this.violate(binding, 'A permission rejection could not be delivered.')
    return false
  }

  /**
   * Invalidates the outstanding ticket (for one session, or any when null) if
   * its call has not been claimed yet. A claimed call is already executing in
   * main and completes normally.
   */
  private revokeTicket(providerSessionId: string | null, reason: string): void {
    const ticket = this.active
    if (!ticket || ticket.claimed || ticket.finished) return
    if (providerSessionId !== null && ticket.binding.providerSessionId !== providerSessionId) return
    ticket.finish()
    this.active = null
    this.options.record({
      kind: 'ticket_expired',
      permission: `${FORGE_PERMISSION_PREFIX}${ticket.tool}`,
      providerSessionId: ticket.binding.providerSessionId,
      binding: ticket.binding,
      detail: `Ticket revoked: ${reason}`,
    })
  }

  private violate(binding: SessionBinding, reason: string): void {
    if (this.poisoned.has(binding.providerSessionId)) return
    this.poisoned.add(binding.providerSessionId)
    this.options.record({
      kind: 'profile_violation',
      permission: null,
      providerSessionId: binding.providerSessionId,
      binding,
      detail: reason,
    })
    this.options.onViolation(binding, reason)
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
  }
}
