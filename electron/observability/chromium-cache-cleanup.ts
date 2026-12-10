import { randomUUID } from 'node:crypto'
import { ForgeErrorImpl } from '../../src/shared/errors'

export const CHROMIUM_CACHE_SCOPE = 'chromium-http-cache' as const
export const CACHE_CLEANUP_PREVIEW_TTL_MS = 2 * 60_000

export interface CacheCleanupPreview {
  previewId: string
  scope: typeof CHROMIUM_CACHE_SCOPE
  estimatedBytes: number
  expiresAt: number
}

export interface CacheCleanupResult {
  scope: typeof CHROMIUM_CACHE_SCOPE
  estimatedBeforeBytes: number
  observedAfterBytes: number | null
  estimatedFreedBytes: number | null
}

export interface ChromiumCacheAdapter {
  getCacheSize(): Promise<number>
  clearCache(): Promise<void>
  onCleared?(): void
}

export interface ChromiumCacheCleanup {
  preview(): Promise<CacheCleanupPreview>
  clear(previewId: string): Promise<CacheCleanupResult>
}

/**
 * User-initiated, single-use cleanup for Electron's Chromium HTTP cache only.
 * It never accepts a filesystem path and cannot target profile data, OpenCode
 * state, artifacts, databases, logs, or workspace files.
 */
export function createChromiumCacheCleanup(
  adapter: ChromiumCacheAdapter,
  options: { now?: () => number; createId?: () => string; previewTtlMs?: number } = {}
): ChromiumCacheCleanup {
  const now = options.now ?? Date.now
  const createId = options.createId ?? randomUUID
  const previewTtlMs = options.previewTtlMs ?? CACHE_CLEANUP_PREVIEW_TTL_MS
  const previews = new Map<string, { estimatedBytes: number; expiresAt: number }>()

  const readSize = async (): Promise<number> => {
    const size = await adapter.getCacheSize()
    if (!Number.isFinite(size) || size < 0) {
      throw new ForgeErrorImpl('INTERNAL', 'Chromium cache size could not be measured.', {})
    }
    return Math.floor(size)
  }

  return {
    async preview() {
      // Do the potentially slow native measurement before reserving a token.
      // Once it resolves, token insertion below is synchronous, so concurrent
      // preview requests cannot all pass the bound check against the same map.
      const estimatedBytes = await readSize()
      const at = now()
      for (const [id, preview] of previews) {
        if (preview.expiresAt <= at) previews.delete(id)
      }
      // Bound unused confirmation tokens if a renderer repeatedly requests previews.
      while (previews.size >= 20) {
        const oldest = previews.keys().next().value as string | undefined
        if (!oldest) break
        previews.delete(oldest)
      }
      const previewId = createId()
      const expiresAt = at + previewTtlMs
      previews.set(previewId, { estimatedBytes, expiresAt })
      return { previewId, scope: CHROMIUM_CACHE_SCOPE, estimatedBytes, expiresAt }
    },

    async clear(previewId) {
      if (typeof previewId !== 'string' || previewId.length === 0) {
        throw new ForgeErrorImpl('INVALID_ARGUMENT', 'A valid cache cleanup preview is required.', {})
      }
      const preview = previews.get(previewId)
      if (!preview) throw new ForgeErrorImpl('CONFLICT', 'The cache cleanup preview is missing, expired, or already used.', {})
      // Consume before awaiting so simultaneous IPC requests cannot clear twice.
      previews.delete(previewId)
      if (preview.expiresAt <= now()) {
        throw new ForgeErrorImpl('CONFLICT', 'The cache cleanup preview expired. Review a fresh estimate first.', {})
      }

      await adapter.clearCache()
      try {
        adapter.onCleared?.()
      } catch {
        // Clearing the reproducible cache remains successful if usage-cache invalidation fails.
      }
      let observedAfterBytes: number | null = null
      try {
        observedAfterBytes = await readSize()
      } catch {
        // Cache removal can succeed even if the follow-up estimate is unavailable.
      }

      return {
        scope: CHROMIUM_CACHE_SCOPE,
        estimatedBeforeBytes: preview.estimatedBytes,
        observedAfterBytes,
        estimatedFreedBytes: observedAfterBytes === null ? null : Math.max(0, preview.estimatedBytes - observedAfterBytes),
      }
    },
  }
}
