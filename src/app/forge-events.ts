import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { forgeClient } from './forge-client'
import { activityFromEvent, appendActivity, type ActivityEntry, type ActivityEventLike } from './view-models/activity'
import { toUiError, type UiError } from './view-models/errors'
import { refreshKeysForEvent } from './view-models/refresh'
import { createKeyedThrottle, DEFAULT_REFRESH_INTERVAL_MS } from './view-models/throttle'

/**
 * One shared forge:event subscription for the whole Agent Workspace. Events
 * are mapped onto entity keys (view-models/refresh.ts) and every key is
 * throttled to at most one refresh per 500 ms. There is no polling.
 */

export interface RecentEvent {
  id: string
  type: string
  workflowId: string | null
  taskId: string | null
  occurredAt: number
  payload: Record<string, unknown>
}

const RECENT_LIMIT = 300

class RefreshHub {
  private ticks = new Map<string, number>()
  private keyListeners = new Map<string, Set<() => void>>()
  private feed: ActivityEntry[] = []
  private recent: RecentEvent[] = []
  /** Snapshots handed to React; replaced at most once per interval (no render storm). */
  private publishedFeed: ActivityEntry[] = []
  private publishedRecent: RecentEvent[] = []
  private feedListeners = new Set<() => void>()
  private unsubscribe: (() => void) | null = null
  private refCount = 0
  private throttle = createKeyedThrottle((key) => this.fire(key), DEFAULT_REFRESH_INTERVAL_MS)
  private feedThrottle = createKeyedThrottle(() => this.publishFeed(), DEFAULT_REFRESH_INTERVAL_MS)

  private publishFeed() {
    this.publishedFeed = this.feed
    this.publishedRecent = this.recent
    for (const listener of this.feedListeners) listener()
  }

  private fire(key: string) {
    this.ticks.set(key, (this.ticks.get(key) ?? 0) + 1)
    for (const listener of this.keyListeners.get(key) ?? []) listener()
  }

  private handle = (event: ActivityEventLike & { eventId?: string; occurredAt?: number }) => {
    for (const key of refreshKeysForEvent(event)) this.throttle.trigger(key)
    const entry = activityFromEvent(event)
    if (entry) this.feed = appendActivity(this.feed, entry)
    this.recent = [
      {
        id: event.eventId ?? `${event.type}:${event.sequence ?? ''}`,
        type: event.type,
        workflowId: event.workflowId ?? null,
        taskId: event.taskId ?? null,
        occurredAt: event.occurredAt ?? Date.now(),
        payload: event.payload ?? {},
      },
      ...this.recent,
    ].slice(0, RECENT_LIMIT)
    this.feedThrottle.trigger('feed')
  }

  retain() {
    this.refCount += 1
    if (!this.unsubscribe) this.unsubscribe = forgeClient.onForgeEvent((event) => this.handle(event as ActivityEventLike))
  }

  release() {
    this.refCount = Math.max(0, this.refCount - 1)
    if (this.refCount === 0 && this.unsubscribe) {
      this.unsubscribe()
      this.unsubscribe = null
      this.throttle.dispose()
      this.feedThrottle.dispose()
    }
  }

  /** Explicit local refresh after a user action (also throttled). */
  bump(key: string) {
    this.throttle.trigger(key)
  }

  subscribeKey(key: string, listener: () => void): () => void {
    const set = this.keyListeners.get(key) ?? new Set()
    set.add(listener)
    this.keyListeners.set(key, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.keyListeners.delete(key)
    }
  }

  tick(key: string): number {
    return this.ticks.get(key) ?? 0
  }

  subscribeFeed = (listener: () => void): (() => void) => {
    this.feedListeners.add(listener)
    return () => this.feedListeners.delete(listener)
  }

  getFeed = (): ActivityEntry[] => this.publishedFeed
  getRecent = (): RecentEvent[] => this.publishedRecent
}

export const refreshHub = new RefreshHub()

/** Keeps the shared subscription alive while the Agent Workspace is mounted. */
export function useForgeEventSubscription(): void {
  useEffect(() => {
    refreshHub.retain()
    return () => refreshHub.release()
  }, [])
}

/** A counter that increments (throttled) whenever any of `keys` must refresh. */
export function useRefreshTick(keys: ReadonlyArray<string | null | undefined>): number {
  const joined = keys.filter((key): key is string => !!key).join('|')
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubs = joined ? joined.split('|').map((key) => refreshHub.subscribeKey(key, listener)) : []
      return () => unsubs.forEach((unsub) => unsub())
    },
    [joined]
  )
  const getSnapshot = useCallback(
    () => (joined ? joined.split('|').reduce((sum, key) => sum + refreshHub.tick(key), 0) : 0),
    [joined]
  )
  return useSyncExternalStore(subscribe, getSnapshot)
}

export function useActivityFeed(): ActivityEntry[] {
  return useSyncExternalStore(refreshHub.subscribeFeed, refreshHub.getFeed)
}

export function useRecentEvents(): RecentEvent[] {
  return useSyncExternalStore(refreshHub.subscribeFeed, refreshHub.getRecent)
}

export interface AsyncData<T> {
  data: T | null
  error: UiError | null
  loading: boolean
  reload: () => void
}

/** A newly enabled key is pending before its effect has started the loader. */
export function isAsyncLoadPending(enabledKey: string | null, stateKey: string | null, stateLoading: boolean): boolean {
  return !!enabledKey && (stateKey !== enabledKey || stateLoading)
}

/**
 * Loads data with `loader` whenever `enabledKey` or the refresh tick for
 * `refreshKeys` changes. Errors are surfaced, never swallowed; stale responses
 * from superseded loads are discarded.
 */
export function useAsyncData<T>(
  loader: (() => Promise<T>) | null,
  enabledKey: string | null,
  refreshKeys: ReadonlyArray<string | null | undefined> = []
): AsyncData<T> {
  const tick = useRefreshTick(refreshKeys)
  const [manual, setManual] = useState(0)
  const [state, setState] = useState<{ key: string | null; data: T | null; error: UiError | null; loading: boolean }>({
    key: null,
    data: null,
    error: null,
    loading: false,
  })
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const seq = useRef(0)

  useEffect(() => {
    const run = loaderRef.current
    if (!enabledKey || !run) {
      setState({ key: enabledKey, data: null, error: null, loading: false })
      return
    }
    const id = ++seq.current
    setState((prev) => ({ key: enabledKey, data: prev.key === enabledKey ? prev.data : null, error: null, loading: true }))
    run().then(
      (data) => {
        if (id === seq.current) setState({ key: enabledKey, data, error: null, loading: false })
      },
      (error: unknown) => {
        if (id === seq.current) {
          setState((prev) => ({ key: enabledKey, data: prev.key === enabledKey ? prev.data : null, error: toUiError(error), loading: false }))
        }
      }
    )
  }, [enabledKey, tick, manual])

  const reload = useCallback(() => setManual((value) => value + 1), [])
  const matchesKey = state.key === enabledKey
  return {
    data: matchesKey ? state.data : null,
    error: matchesKey ? state.error : null,
    // Effects run after the first render. Report a pending load immediately
    // when a new key is enabled so consumers never render a false empty state.
    loading: isAsyncLoadPending(enabledKey, state.key, state.loading),
    reload,
  }
}

/** Runs a user action, tracking busy state and surfacing any ForgeError. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<UiError | null>(null)
  const run = useCallback(async <T,>(label: string, action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label)
    setError(null)
    try {
      return await action()
    } catch (caught) {
      setError(toUiError(caught))
      return undefined
    } finally {
      setBusy(null)
    }
  }, [])
  return { busy, error, setError, run }
}
