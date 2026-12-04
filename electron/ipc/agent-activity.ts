import type { AgentEvent } from '../../src/shared/agent'
import type { ForgeEvent } from '../../src/shared/domain'
import { isPlannerProviderEvent } from '../orchestration/create-plan-command'
import { redact } from '../observability/logger'
import { scrubText } from './forge-errors'

/**
 * Task W: routes provider events coming out of the ModelGateway.
 *
 *  - planner sessions (workflow-bound, no agent): DROPPED (raw planner output
 *    never reaches the renderer; only the validated plan does);
 *  - Forge-internal sessions (the independent reviewer): DROPPED;
 *  - worker sessions (task agents: agentId + workflowId + taskId): forwarded
 *    as EPHEMERAL `agent:activity` forge:events — bounded (text coalesced per
 *    session, per-window rate limit, 500 chars per entry) and redacted
 *    BEFORE buffering/truncating, so a secret split across flush windows or a
 *    rolling-buffer cut cannot reach the renderer;
 *  - everything else (interactive chat): handed to the chat broadcaster.
 */

export const ACTIVITY_TEXT_MAX = 500
const DEFAULT_FLUSH_MS = 400
const DEFAULT_WINDOW_MS = 1_000
const DEFAULT_MAX_PER_WINDOW = 40
const MAX_BUFFER = ACTIVITY_TEXT_MAX * 4
/** Unflushed raw tail: long enough to contain an incomplete secret prefix/body. */
const REDACTION_CARRY = 160
const TOKEN_CHAR = /[A-Za-z0-9_-]/
const TOKEN_RUN = /^[A-Za-z0-9_-]+/
const SECRET_PREFIXES = ['-----BEGIN', 'github_pat_', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'sk-', 'AKIA', 'xox', 'AIza'] as const
const ADDITIONAL_SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g,
  /(github_pat_[A-Za-z0-9_]{8,})/g,
  /(gh[pousr]_[A-Za-z0-9]{8,})/g,
  /(sk-[A-Za-z0-9_-]{8,})/g,
  /(AKIA[A-Z0-9]{8,})/g,
  /(xox[baprs]-[A-Za-z0-9-]{8,})/g,
]

export interface ActivityRouterOptions {
  /** Sends one forge:event to the renderer (production: webContents.send). */
  sendActivity: (event: ForgeEvent) => void
  /** Interactive chat events (production: AgentService.broadcastEvent). */
  sendChat: (event: AgentEvent) => void
  /** Provider session ids of Forge-internal sessions whose output must not leave main. */
  isInternalSession?: (sessionId: string) => boolean
  now?: () => number
  flushMs?: number
  windowMs?: number
  maxPerWindow?: number
}

interface Buffered {
  text: string
  /** Raw, never-emitted tail that may still complete a secret. */
  carry: string
  workflowId: string
  taskId: string
  agentId: string
  timer: ReturnType<typeof setTimeout> | null
}

export function isWorkerProviderEvent(event: Pick<AgentEvent, 'agentId' | 'workflowId' | 'taskId'>): boolean {
  return Boolean(event.agentId && event.workflowId && event.taskId)
}

/** Redacts complete secrets on every delta, before any text is buffered or cut. */
function redactActivityText(value: string): string {
  let text = String(redact(value))
  for (const pattern of ADDITIONAL_SECRET_PATTERNS) text = text.replace(pattern, '***REDACTED***')
  return text
}

/**
 * Where the raw input may be split safely. The last REDACTION_CARRY chars stay
 * unflushed; the boundary is extended over a token-shaped run and over any
 * secret prefix that has not yet been fully redacted.
 */
function emissionBoundary(raw: string): number {
  let boundary = Math.max(0, raw.length - REDACTION_CARRY)
  if (boundary === 0) return 0
  if (TOKEN_CHAR.test(raw[boundary - 1]) && TOKEN_CHAR.test(raw[boundary] ?? '')) {
    while (boundary > 0 && TOKEN_CHAR.test(raw[boundary - 1])) boundary -= 1
  }
  for (const prefix of SECRET_PREFIXES) {
    const at = raw.lastIndexOf(prefix)
    if (at < 0 || at >= boundary) continue
    // An incomplete prefix (or an unterminated PEM block) must stay in the carry.
    if (redactActivityText(raw.slice(at)).includes(prefix)) boundary = Math.min(boundary, at)
  }
  return boundary
}

function redactDelta(raw: string): { emit: string; carry: string } {
  const boundary = emissionBoundary(raw)
  return { emit: redactActivityText(raw.slice(0, boundary)), carry: raw.slice(boundary) }
}

function appendRedacted(buffer: Buffered, safe: string): void {
  if (!safe) return
  let combined = buffer.text + safe
  if (combined.length > MAX_BUFFER) {
    const dropped = combined.slice(0, combined.length - MAX_BUFFER)
    let kept = combined.slice(combined.length - MAX_BUFFER)
    // A cut through a token-shaped run must drop the partial run entirely.
    if (TOKEN_CHAR.test(dropped[dropped.length - 1] ?? '') && TOKEN_CHAR.test(kept[0] ?? '')) kept = kept.replace(TOKEN_RUN, '')
    combined = kept
  }
  buffer.text = combined
}

export class AgentActivityRouter {
  private readonly buffers = new Map<string, Buffered>()
  private windowStart = 0
  private sentInWindow = 0
  private readonly now: () => number
  private disposed = false

  constructor(private readonly options: ActivityRouterOptions) {
    this.now = options.now ?? Date.now
  }

  /** Routes one gateway event. Returns where it went (for tests and diagnostics). */
  route(event: AgentEvent): 'planner_dropped' | 'internal_dropped' | 'activity' | 'chat' {
    if (isPlannerProviderEvent(event)) return 'planner_dropped'
    if (this.options.isInternalSession?.(event.sessionId)) return 'internal_dropped'
    if (!isWorkerProviderEvent(event)) {
      this.options.sendChat(event)
      return 'chat'
    }
    if (!this.disposed) this.ingestWorker(event)
    return 'activity'
  }

  private ingestWorker(event: AgentEvent): void {
    const ids = { workflowId: event.workflowId!, taskId: event.taskId!, agentId: event.agentId! }
    switch (event.type) {
      case 'text_delta': {
        const buffer = this.buffers.get(event.sessionId) ?? { ...ids, text: '', carry: '', timer: null }
        const { emit, carry } = redactDelta(buffer.carry + event.delta)
        buffer.carry = carry
        const before = buffer.text.length
        appendRedacted(buffer, emit)
        if (buffer.text.length > before && !buffer.timer) {
          buffer.timer = setTimeout(() => this.flush(event.sessionId), this.options.flushMs ?? DEFAULT_FLUSH_MS)
          buffer.timer.unref?.()
        }
        this.buffers.set(event.sessionId, buffer)
        return
      }
      case 'tool_activity': {
        this.flushFinal(event.sessionId)
        const detail = event.activity.error ?? event.activity.detail
        this.send(ids, 'tool', `${event.activity.title} (${event.activity.status})${detail ? `: ${detail}` : ''}`)
        return
      }
      case 'file_change':
        this.send(ids, 'file', `${event.changeType} ${event.path}`)
        return
      case 'status':
        if (event.status === 'generating' || event.status === 'idle') return
        this.flushFinal(event.sessionId)
        this.send(ids, 'status', event.message ? `${event.status}: ${event.message}` : event.status)
        return
      case 'error':
        this.flushFinal(event.sessionId)
        this.send(ids, 'error', event.error)
        return
      case 'done':
        this.flushFinal(event.sessionId)
        this.send(ids, 'done', 'model run finished')
        return
      default:
        return
    }
  }

  /** Timer flush: emits only already-redacted text; the carry stays for the next delta. */
  private flush(sessionId: string): void {
    const buffer = this.buffers.get(sessionId)
    if (!buffer) return
    if (buffer.timer) clearTimeout(buffer.timer)
    buffer.timer = null
    const text = buffer.text.trim()
    buffer.text = ''
    if (text) this.send(buffer, 'output', text)
    if (!buffer.carry) this.buffers.delete(sessionId)
  }

  /** End-of-stream flush: redacts and emits the held tail too. */
  private flushFinal(sessionId: string): void {
    const buffer = this.buffers.get(sessionId)
    if (!buffer) return
    this.buffers.delete(sessionId)
    if (buffer.timer) clearTimeout(buffer.timer)
    const final = redactActivityText(buffer.carry)
    const combined = buffer.text + (buffer.text && final ? ' ' : '') + final
    const text = combined.trim()
    if (text) this.send(buffer, 'output', text)
  }

  private send(ids: { workflowId: string; taskId: string; agentId: string }, kind: string, raw: string): void {
    if (this.disposed) return
    const at = this.now()
    const windowMs = this.options.windowMs ?? DEFAULT_WINDOW_MS
    if (at - this.windowStart >= windowMs) {
      this.windowStart = at
      this.sentInWindow = 0
    }
    if (this.sentInWindow >= (this.options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW)) return
    this.sentInWindow += 1
    const text = scrubText(raw.replace(/[\r\n\t]+/g, ' '), ACTIVITY_TEXT_MAX)
    try {
      this.options.sendActivity({
        eventId: `activity:${globalThis.crypto.randomUUID()}`,
        workflowId: ids.workflowId,
        taskId: ids.taskId,
        agentId: ids.agentId,
        type: 'agent:activity',
        payload: { kind, text },
        sequence: 0,
        occurredAt: at,
      })
    } catch {
      // the renderer may be gone; activity is best effort
    }
  }

  dispose(): void {
    for (const sessionId of [...this.buffers.keys()]) this.flushFinal(sessionId)
    this.disposed = true
    for (const buffer of this.buffers.values()) if (buffer.timer) clearTimeout(buffer.timer)
    this.buffers.clear()
  }
}
