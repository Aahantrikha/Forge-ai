import fs from 'node:fs'
import path from 'node:path'
import type { ExecutionProfileName } from '../../../electron/opencode/execution-profiles'
import type { OpencodeModelRef, PermissionReply } from '../../../electron/opencode/opencode-client'
import type { OpencodeRuntime } from '../../../electron/opencode/opencode-runtime'
import {
  PermissionMediator,
  type SecurityRecord,
  type SessionBinding,
} from '../../../electron/opencode/permission-mediator'

interface StreamHandle {
  onEvent: (event: unknown) => void
  fail: (error: Error) => void
}

/**
 * Scripted stand-in for the Forge-owned OpenCode server's HTTP API (the
 * subset OpencodeClient exposes). Lets tests drop the event stream, refuse to
 * open it, and inject events at exact moments.
 */
export class FakeOpencodeServer {
  readonly calls: string[] = []
  readonly prompts: Array<{ sessionId: string; directory: string; text: string }> = []
  pending: unknown[] = []
  /** When false, the stream never reports itself open. */
  streamOpens = true
  onPrompt: ((sessionId: string, directory: string) => void) | null = null
  private readonly streams = new Map<string, StreamHandle>()
  private sessionCount = 0

  async listProviders(): Promise<unknown> {
    return { connected: ['opencode'], all: [] }
  }

  async createSession(directory: string): Promise<{ id: string }> {
    this.sessionCount += 1
    this.calls.push(`create:${path.basename(directory)}`)
    return { id: `ses_fake${this.sessionCount}` }
  }

  async promptAsync(sessionId: string, directory: string, _model: OpencodeModelRef, text: string): Promise<void> {
    this.prompts.push({ sessionId, directory, text })
    this.onPrompt?.(sessionId, directory)
  }

  async abortSession(sessionId: string): Promise<void> {
    this.calls.push(`abort:${sessionId}`)
  }

  async listPendingPermissions(): Promise<unknown[]> {
    return this.pending
  }

  async replyPermission(requestId: string, reply: PermissionReply): Promise<number> {
    this.calls.push(`${reply}:${requestId}`)
    this.pending = this.pending.filter((entry) => (entry as { id?: string }).id !== requestId)
    return 200
  }

  streamEvents(
    directory: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    onOpen?: () => void
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const key = directory.toLowerCase()
      const handle: StreamHandle = {
        onEvent,
        fail: (error) => {
          if (this.streams.get(key) === handle) this.streams.delete(key)
          reject(error)
        },
      }
      this.streams.set(key, handle)
      signal.addEventListener('abort', () => {
        if (this.streams.get(key) === handle) this.streams.delete(key)
        resolve()
      })
      if (this.streamOpens) queueMicrotask(() => onOpen?.())
    })
  }

  hasStream(directory: string): boolean {
    return this.streams.has(directory.toLowerCase())
  }

  emit(directory: string, event: unknown): void {
    this.streams.get(directory.toLowerCase())?.onEvent(event)
  }

  drop(directory: string): void {
    this.streams.get(directory.toLowerCase())?.fail(new Error('stream dropped'))
  }
}

/** Structural stand-in for OpencodeRuntime with a REAL PermissionMediator. */
export class FakeRuntime {
  readonly server = new FakeOpencodeServer()
  readonly records: SecurityRecord[] = []
  readonly mediator: PermissionMediator
  private readonly violationListeners = new Set<(binding: SessionBinding, reason: string) => void>()
  private readonly exitListeners = new Set<(bindings: SessionBinding[]) => void>()
  private generation = 1

  constructor(private readonly root: string) {
    this.mediator = new PermissionMediator({
      getClient: () => this.server,
      record: (record) => this.records.push(record),
      onViolation: (binding, reason) => {
        for (const listener of this.violationListeners) listener(binding, reason)
      },
      ticketArrivalMs: 200,
      ticketMaxHoldMs: 2_000,
    })
  }

  asRuntime(): OpencodeRuntime {
    return this as unknown as OpencodeRuntime
  }

  onViolation(listener: (binding: SessionBinding, reason: string) => void): () => void {
    this.violationListeners.add(listener)
    return () => this.violationListeners.delete(listener)
  }

  onServerExit(listener: (bindings: SessionBinding[]) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  getGeneration(): number {
    return this.generation
  }

  currentClient(): FakeOpencodeServer {
    return this.server
  }

  async ensureStarted(): Promise<FakeOpencodeServer> {
    return this.server
  }

  sessionDirectory(profile: ExecutionProfileName): string {
    const directory = path.join(this.root, 'sessions', profile)
    fs.mkdirSync(directory, { recursive: true })
    return directory
  }

  record(record: SecurityRecord): void {
    this.records.push(record)
  }

  /** Mirrors OpencodeRuntime's onExit handling. */
  simulateServerExit(): SessionBinding[] {
    const bindings = this.mediator.releaseAll('The OpenCode server stopped.')
    this.generation += 1
    for (const listener of this.exitListeners) listener(bindings)
    return bindings
  }

  async dispose(): Promise<void> {
    this.mediator.releaseAll('disposed')
  }
}
