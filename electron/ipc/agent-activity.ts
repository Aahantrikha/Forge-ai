import type { AgentEvent } from '../../src/shared/agent'
import type { ForgeEvent } from '../../src/shared/domain'
import { isPlannerProviderEvent } from '../orchestration/create-plan-command'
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
 *    (secrets + absolute paths scrubbed). They are not persisted;
 *  - everything else (interactive chat): handed to the chat broadcaster.
 */

export const ACTIVITY_TEXT_MAX = 500
const DEFAULT_FLUSH_MS = 400
const DEFAULT_WINDOW_MS = 1_000
const DEFAULT_MAX_PER_WINDOW = 40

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
  workflowId: string
  taskId: string
  agentId: string
  timer: ReturnType<typeof setTimeout> | null
}

export function isWorkerProviderEvent(event: Pick<AgentEvent, 'agentId' | 'workflowId' | 'taskId'>): boolean {
  return Boolean(event.agentId && event.workflowId && event.taskId)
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
        const buffer = this.buffers.get(event.sessionId) ?? { ...ids, text: '', timer: null }
        buffer.text = (buffer.text + event.delta).slice(-ACTIVITY_TEXT_MAX * 4)
        if (!buffer.timer) {
          buffer.timer = setTimeout(() => this.flush(event.sessionId), this.options.flushMs ?? DEFAULT_FLUSH_MS)
          buffer.timer.unref?.()
        }
        this.buffers.set(event.sessionId, buffer)
        return
      }
      case 'tool_activity': {
        this.flush(event.sessionId)
        const detail = event.activity.error ?? event.activity.detail
        this.send(ids, 'tool', `${event.activity.title} (${event.activity.status})${detail ? `: ${detail}` : ''}`)
        return
      }
      case 'file_change':
        this.send(ids, 'file', `${event.changeType} ${event.path}`)
        return
      case 'status':
        if (event.status === 'generating' || event.status === 'idle') return
        this.flush(event.sessionId)
        this.send(ids, 'status', event.message ? `${event.status}: ${event.message}` : event.status)
        return
      case 'error':
        this.flush(event.sessionId)
        this.send(ids, 'error', event.error)
        return
      case 'done':
        this.flush(event.sessionId)
        this.send(ids, 'done', 'model run finished')
        return
      default:
        return
    }
  }

  private flush(sessionId: string): void {
    const buffer = this.buffers.get(sessionId)
    if (!buffer) return
    this.buffers.delete(sessionId)
    if (buffer.timer) clearTimeout(buffer.timer)
    const text = buffer.text.trim()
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
    this.disposed = true
    for (const buffer of this.buffers.values()) if (buffer.timer) clearTimeout(buffer.timer)
    this.buffers.clear()
  }
}
