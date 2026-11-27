import type { LogEntryView, LogsPageView } from './contract'

/**
 * Task log paging state. Pages loaded with "Load more" are kept; a live
 * refresh re-fetches only the LAST loaded page (from the cursor that produced
 * it) and replaces just that tail, so earlier pages are never discarded and
 * new output is appended. Stored entries are capped; the oldest are dropped
 * and counted so the UI can say so.
 */

export const MAX_LOG_ENTRIES = 5000

export type LogCursor = string | number | null

export interface LogsState {
  taskId: string
  entries: LogEntryView[]
  /** Index in `entries` where the last loaded page starts. */
  lastPageStart: number
  /** Cursor used to request the last loaded page (null = first page). */
  lastPageCursor: LogCursor
  /** Cursor for "Load more" (null = no further page right now). */
  nextCursor: LogCursor
  /** Oldest entries dropped because of the cap. */
  dropped: number
  loaded: boolean
}

export type LogsMode = 'first' | 'more' | 'refresh'

export function initialLogsState(taskId: string): LogsState {
  return { taskId, entries: [], lastPageStart: 0, lastPageCursor: null, nextCursor: null, dropped: 0, loaded: false }
}

/**
 * Mode for a live tick, a deferred refresh or a manual retry: until the first
 * page has loaded successfully, (re)try the FIRST page, so a failed initial
 * load is retried instead of being stuck; afterwards refresh the tail.
 */
export function retryMode(state: LogsState): LogsMode {
  return state.loaded ? 'refresh' : 'first'
}

/** A queued request must never be lost; 'more' is user-driven and not queued. */
export function shouldQueue(mode: LogsMode): boolean {
  return mode !== 'more'
}

/** The cursor a request of `mode` must use. */
export function cursorFor(state: LogsState, mode: LogsMode): LogCursor {
  if (mode === 'first') return null
  if (mode === 'more') return state.nextCursor
  return state.lastPageCursor
}

export function applyLogsPage(
  state: LogsState,
  mode: LogsMode,
  requestCursor: LogCursor,
  page: LogsPageView,
  cap = MAX_LOG_ENTRIES
): LogsState {
  let entries: LogEntryView[]
  let lastPageStart: number
  let lastPageCursor: LogCursor
  let dropped = state.dropped
  if (mode === 'first') {
    entries = page.entries
    lastPageStart = 0
    lastPageCursor = null
    dropped = 0
  } else if (mode === 'more') {
    lastPageStart = state.entries.length
    lastPageCursor = requestCursor
    entries = [...state.entries, ...page.entries]
  } else {
    lastPageStart = Math.min(state.lastPageStart, state.entries.length)
    lastPageCursor = state.lastPageCursor
    entries = [...state.entries.slice(0, lastPageStart), ...page.entries]
  }
  const overflow = entries.length - cap
  if (overflow > 0) {
    entries = entries.slice(overflow)
    lastPageStart = Math.max(0, lastPageStart - overflow)
    dropped += overflow
  }
  return { taskId: state.taskId, entries, lastPageStart, lastPageCursor, nextCursor: page.nextCursor, dropped, loaded: true }
}

/**
 * Request gate: every request takes a token; only the newest token for the
 * CURRENT key may apply its response (stale responses and responses for a
 * previous task are ignored).
 */
export function createRequestGate() {
  let seq = 0
  let key: string | null = null
  return {
    begin(forKey: string): { seq: number; key: string } {
      seq += 1
      key = forKey
      return { seq, key: forKey }
    },
    isCurrent(token: { seq: number; key: string }): boolean {
      return token.seq === seq && token.key === key
    },
    /** Invalidates every outstanding request (e.g. on task change). */
    reset(forKey: string | null) {
      seq += 1
      key = forKey
    },
  }
}
