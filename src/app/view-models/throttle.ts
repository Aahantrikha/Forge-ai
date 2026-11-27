/**
 * Keyed leading+trailing throttle: for every key, `fn(key)` runs at most once
 * per `intervalMs`. The first trigger runs immediately; triggers inside the
 * window collapse into one trailing run at the end of the window. This bounds
 * event-driven refreshes to <= 1 per entity per interval (no refresh storms).
 */

export interface Scheduler {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const DEFAULT_REFRESH_INTERVAL_MS = 500

export interface KeyedThrottle {
  trigger(key: string): void
  /** Cancels all pending trailing runs. */
  dispose(): void
  /** Number of keys currently inside a throttle window (for tests/diagnostics). */
  activeKeys(): number
}

const defaultScheduler: Scheduler = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
}

export function createKeyedThrottle(
  fn: (key: string) => void,
  intervalMs = DEFAULT_REFRESH_INTERVAL_MS,
  scheduler: Scheduler = defaultScheduler
): KeyedThrottle {
  const windows = new Map<string, { handle: unknown; pending: boolean }>()

  const openWindow = (key: string) => {
    const entry = { handle: null as unknown, pending: false }
    entry.handle = scheduler.setTimeout(() => {
      const current = windows.get(key)
      windows.delete(key)
      if (current?.pending) {
        fn(key)
        openWindow(key)
      }
    }, intervalMs)
    windows.set(key, entry)
  }

  return {
    trigger(key: string) {
      const existing = windows.get(key)
      if (existing) {
        existing.pending = true
        return
      }
      fn(key)
      openWindow(key)
    },
    dispose() {
      for (const entry of windows.values()) scheduler.clearTimeout(entry.handle)
      windows.clear()
    },
    activeKeys() {
      return windows.size
    },
  }
}
