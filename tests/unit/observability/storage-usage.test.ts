import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createStorageUsageReader, measureProfileStorage } from '../../../electron/observability/storage-usage'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

async function profile(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-storage-meter-'))
  roots.push(root)
  return root
}

describe('measureProfileStorage', () => {
  it('measures local profile files and groups their logical bytes without exposing paths', async () => {
    const root = await profile()
    await fs.writeFile(path.join(root, 'forge.db'), Buffer.alloc(10))
    await fs.writeFile(path.join(root, 'forge.log'), Buffer.alloc(5))
    await fs.mkdir(path.join(root, 'artifacts', 'plans'), { recursive: true })
    await fs.writeFile(path.join(root, 'artifacts', 'plans', 'plan.json'), Buffer.alloc(20))
    await fs.mkdir(path.join(root, 'opencode', 'xdg', 'cache'), { recursive: true })
    await fs.writeFile(path.join(root, 'opencode', 'xdg', 'cache', 'index'), Buffer.alloc(30))
    await fs.mkdir(path.join(root, 'settings'))
    await fs.writeFile(path.join(root, 'settings', 'default-model.json'), Buffer.alloc(7))

    const result = await measureProfileStorage(root)

    expect(result.totalBytes).toBe(72)
    expect(result.categories).toEqual({ 'database-and-logs': 15, artifacts: 20, opencode: 30, other: 7 })
    expect(result.scannedFiles).toBe(5)
    expect(result.incomplete).toBe(false)
    expect(result.generatedAt).toBeGreaterThan(0)
    expect(JSON.stringify(result)).not.toContain(root)
  })

  it('marks a bounded scan as incomplete rather than traversing every file', async () => {
    const root = await profile()
    await fs.writeFile(path.join(root, 'a'), 'a')
    await fs.writeFile(path.join(root, 'b'), 'bb')

    const result = await measureProfileStorage(root, { maxEntries: 1 })

    expect(result.incomplete).toBe(true)
    expect(result.scannedFiles).toBeLessThan(2)
    expect(result.totalBytes).toBeLessThan(3)
  })

  it('stops at the elapsed-time budget and reports an incomplete estimate', async () => {
    const root = await profile()
    await fs.writeFile(path.join(root, 'file'), 'content')

    const result = await measureProfileStorage(root, { maxDurationMs: 0 })

    expect(result.incomplete).toBe(true)
    expect(result.scannedFiles).toBe(0)
  })

  it('marks inaccessible or non-directory profiles incomplete', async () => {
    const missing = await measureProfileStorage(path.join(os.tmpdir(), 'forge-storage-profile-does-not-exist'))
    expect(missing.incomplete).toBe(true)

    const root = await profile()
    const file = path.join(root, 'not-a-profile')
    await fs.writeFile(file, 'x')
    expect((await measureProfileStorage(file)).incomplete).toBe(true)
  })

  it('does not follow a symbolic link outside the profile', async ({ skip }) => {
    const root = await profile()
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-storage-outside-'))
    roots.push(outside)
    await fs.writeFile(path.join(outside, 'secret'), Buffer.alloc(99))
    try {
      await fs.symlink(outside, path.join(root, 'external-link'), 'junction')
    } catch {
      skip() // Windows may deny junction creation under a restricted test account.
    }

    const result = await measureProfileStorage(root)
    expect(result.totalBytes).toBe(0)
  })

  it('coalesces concurrent calls, caches recent snapshots, and throttles forced refreshes', async () => {
    let scans = 0
    const scan = async () => {
      scans += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return {
        totalBytes: scans,
        categories: { 'database-and-logs': 0, artifacts: 0, opencode: 0, other: scans },
        scannedFiles: 1,
        incomplete: false,
        generatedAt: Date.now(),
      }
    }
    const read = createStorageUsageReader(scan, { cacheMs: 60_000, minimumRefreshIntervalMs: 60_000 })

    const [first, concurrent] = await Promise.all([read('profile'), read('profile')])
    expect(first).toBe(concurrent)
    expect(scans).toBe(1)
    expect(await read('profile')).toBe(first)
    expect(await read('profile', true)).toBe(first)
    expect(scans).toBe(1)
  })

  it('allows a forced refresh after the minimum interval and keeps profile paths isolated', async () => {
    let scans = 0
    const scan = async (profilePath: string) => ({
      totalBytes: ++scans,
      categories: { 'database-and-logs': 0, artifacts: 0, opencode: 0, other: profilePath.length },
      scannedFiles: 1,
      incomplete: false,
      generatedAt: Date.now(),
    })
    const read = createStorageUsageReader(scan, { cacheMs: 60_000, minimumRefreshIntervalMs: 0 })

    const first = await read('profile-a')
    const refreshed = await read('profile-a', true)
    const other = await read('profile-b')

    expect(scans).toBe(3)
    expect(refreshed).not.toBe(first)
    expect(other.categories.other).toBe('profile-b'.length)
  })

  it('keeps the post-cleanup estimate when the previous scan finishes last', async () => {
    let finishOldScan!: () => void
    const oldScan = new Promise<void>((resolve) => { finishOldScan = resolve })
    let scans = 0
    const read = createStorageUsageReader(async () => {
      const first = ++scans === 1
      if (first) await oldScan
      const bytes = first ? 800 : 200
      return {
        totalBytes: bytes,
        categories: { 'database-and-logs': 0, artifacts: 0, opencode: 0, other: bytes },
        scannedFiles: 1,
        incomplete: false,
        generatedAt: Date.now(),
      }
    })

    const pending = read('profile-a')
    await Promise.resolve()
    read.invalidate('profile-a')
    const fresh = await read('profile-a', true)
    finishOldScan()
    expect((await pending).totalBytes).toBe(800)
    expect(fresh.totalBytes).toBe(200)
    expect(await read('profile-a')).toBe(fresh)
    expect(scans).toBe(2)
  })

  it('invalidates an estimate after cache cleanup even inside the forced-refresh throttle window', async () => {
    let scans = 0
    const scan = async () => ({
      totalBytes: ++scans,
      categories: { 'database-and-logs': 0, artifacts: 0, opencode: 0, other: scans },
      scannedFiles: 1,
      incomplete: false,
      generatedAt: Date.now(),
    })
    const read = createStorageUsageReader(scan, { cacheMs: 60_000, minimumRefreshIntervalMs: 60_000 })

    const before = await read('profile-a')
    read.invalidate('profile-a')
    const after = await read('profile-a', true)

    expect(scans).toBe(2)
    expect(after).not.toBe(before)
    expect(after.totalBytes).toBe(2)
  })
})
