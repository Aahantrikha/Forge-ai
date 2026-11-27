import type { RefreshEventLike } from './refresh'

/** One line of the live agent activity feed. All fields are rendered as plain text. */
export interface ActivityEntry {
  id: string
  at: number
  workflowId: string | null
  taskId: string | null
  agentId: string | null
  kind: string
  text: string
}

export const ACTIVITY_FEED_LIMIT = 200
const MAX_TEXT = 500

export interface ActivityEventLike extends RefreshEventLike {
  eventId?: string
  occurredAt?: number
  sequence?: number
}

function firstString(payload: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return null
}

/**
 * Converts an `agent:activity` event (or another agent/task lifecycle event)
 * into a feed entry; returns null for unrelated events.
 */
export function activityFromEvent(event: ActivityEventLike): ActivityEntry | null {
  const isActivity = event.type === 'agent:activity'
  const isLifecycle = /^(agent|task):/.test(event.type) && !isActivity
  if (!isActivity && !isLifecycle) return null
  const payload = event.payload ?? {}
  const kind = isActivity ? firstString(payload, ['kind', 'activity', 'tool', 'type']) ?? 'activity' : event.type
  const raw = isActivity
    ? firstString(payload, ['summary', 'message', 'text', 'detail', 'title']) ?? kind
    : firstString(payload, ['reason', 'summary', 'status', 'message']) ?? ''
  const text = raw.length > MAX_TEXT ? `${raw.slice(0, MAX_TEXT - 1)}…` : raw
  return {
    id: event.eventId ?? `${event.type}:${event.sequence ?? ''}:${event.occurredAt ?? ''}`,
    at: event.occurredAt ?? Date.now(),
    workflowId: event.workflowId ?? null,
    taskId: event.taskId ?? null,
    agentId: event.agentId ?? null,
    kind,
    text,
  }
}

/** Newest first, de-duplicated by id, capped at `limit`. */
export function appendActivity(feed: readonly ActivityEntry[], entry: ActivityEntry, limit = ACTIVITY_FEED_LIMIT): ActivityEntry[] {
  if (feed.some((item) => item.id === entry.id)) return feed as ActivityEntry[]
  return [entry, ...feed].slice(0, limit)
}
