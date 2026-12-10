import { describe, expect, it, vi } from 'vitest'
import { CHROMIUM_CACHE_SCOPE, createChromiumCacheCleanup } from '../../../electron/observability/chromium-cache-cleanup'

describe('Chromium cache cleanup', () => {
  it('clears only the fixed Chromium HTTP cache scope after a live preview and reports the measured result', async () => {
    let size = 800
    const clearCache = vi.fn(async () => { size = 275 })
    const onCleared = vi.fn()
    const cleanup = createChromiumCacheCleanup({
      getCacheSize: async () => size,
      clearCache,
      onCleared,
    }, { now: () => 10_000, createId: () => 'preview-id', previewTtlMs: 60_000 })

    const preview = await cleanup.preview()
    expect(preview).toEqual({
      previewId: 'preview-id',
      scope: CHROMIUM_CACHE_SCOPE,
      estimatedBytes: 800,
      expiresAt: 70_000,
    })
    expect(clearCache).not.toHaveBeenCalled()

    const result = await cleanup.clear(preview.previewId)

    expect(clearCache).toHaveBeenCalledOnce()
    expect(onCleared).toHaveBeenCalledOnce()
    expect(result).toEqual({
      scope: CHROMIUM_CACHE_SCOPE,
      estimatedBeforeBytes: 800,
      observedAfterBytes: 275,
      estimatedFreedBytes: 525,
    })
    await expect(cleanup.clear(preview.previewId)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(clearCache).toHaveBeenCalledOnce()
  })

  it('consumes a preview before a concurrent clear can reuse it', async () => {
    let finishClear!: () => void
    const pendingClear = new Promise<void>((resolve) => { finishClear = resolve })
    const clearCache = vi.fn(() => pendingClear)
    const cleanup = createChromiumCacheCleanup({ getCacheSize: async () => 20, clearCache })
    const { previewId } = await cleanup.preview()

    const first = cleanup.clear(previewId)
    const duplicate = cleanup.clear(previewId)
    finishClear()
    const [accepted, rejected] = await Promise.allSettled([first, duplicate])

    expect(accepted.status).toBe('fulfilled')
    expect(rejected).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } })
    expect(clearCache).toHaveBeenCalledOnce()
  })

  it('rejects an expired preview before clearing and consumes it', async () => {
    let now = 0
    const clearCache = vi.fn(async () => undefined)
    const cleanup = createChromiumCacheCleanup({ getCacheSize: async () => 20, clearCache }, {
      now: () => now,
      createId: () => 'expired-preview',
      previewTtlMs: 100,
    })

    const preview = await cleanup.preview()
    now = preview.expiresAt
    await expect(cleanup.clear(preview.previewId)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(clearCache).not.toHaveBeenCalled()
    await expect(cleanup.clear(preview.previewId)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('bounds parallel previews and starts their TTL after cache measurement', async () => {
    let releaseMeasurement!: () => void
    const measurementGate = new Promise<void>((resolve) => { releaseMeasurement = resolve })
    let now = 0
    let nextId = 0
    const cleanup = createChromiumCacheCleanup({
      getCacheSize: async () => {
        await measurementGate
        return 20
      },
      clearCache: async () => undefined,
    }, {
      now: () => now,
      createId: () => `parallel-${++nextId}`,
      previewTtlMs: 100,
    })

    const pending = Array.from({ length: 25 }, () => cleanup.preview())
    now = 1_000
    releaseMeasurement()
    const previews = await Promise.all(pending)

    expect(previews[0]?.expiresAt).toBe(1_100)
    for (const preview of previews.slice(0, 5)) {
      await expect(cleanup.clear(preview.previewId)).rejects.toMatchObject({ code: 'CONFLICT' })
    }
    for (const preview of previews.slice(5)) {
      await expect(cleanup.clear(preview.previewId)).resolves.toMatchObject({ estimatedBeforeBytes: 20 })
    }
  })

  it('preserves successful clearing when a post-clear size estimate is unavailable', async () => {
    let measurements = 0
    const clearCache = vi.fn(async () => undefined)
    const cleanup = createChromiumCacheCleanup({
      getCacheSize: async () => {
        measurements += 1
        if (measurements === 1) return 40
        throw new Error('measurement unavailable')
      },
      clearCache,
    }, { createId: () => 'post-measurement-preview' })

    const preview = await cleanup.preview()
    await expect(cleanup.clear(preview.previewId)).resolves.toMatchObject({
      estimatedBeforeBytes: 40,
      observedAfterBytes: null,
      estimatedFreedBytes: null,
    })
    expect(clearCache).toHaveBeenCalledOnce()
  })
})
