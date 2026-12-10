import fs from 'node:fs/promises'
import path from 'node:path'

export const MAX_STORAGE_SCAN_ENTRIES = 10_000
export const MAX_STORAGE_SCAN_DEPTH = 24
export const STORAGE_SCAN_TIME_BUDGET_MS = 1_500
export const STORAGE_USAGE_CACHE_MS = 30_000
export const STORAGE_USAGE_MIN_REFRESH_INTERVAL_MS = 5_000

export type StorageUsageCategory = 'database-and-logs' | 'artifacts' | 'opencode' | 'other'

export interface StorageUsageSnapshot {
  /** Logical file bytes, not physical disk allocation. Concurrent writes can change the estimate. */
  totalBytes: number
  categories: Record<StorageUsageCategory, number>
  scannedFiles: number
  incomplete: boolean
  generatedAt: number
}

export type StorageUsageScanner = (profilePath: string) => Promise<StorageUsageSnapshot>
export interface StorageUsageReader {
  (profilePath: string, forceRefresh?: boolean): Promise<StorageUsageSnapshot>
  /** Drops a cached or in-flight estimate so a post-cleanup read measures current disk state. */
  invalidate(profilePath: string): void
}

interface PendingDirectory {
  path: string
  depth: number
  category: StorageUsageCategory | null
}

function categoryForRootEntry(name: string): StorageUsageCategory {
  if (name === 'artifacts') return 'artifacts'
  if (name === 'opencode') return 'opencode'
  if (name === 'forge.db' || name.startsWith('forge.db-') || name === 'forge.log' || name === 'electron-debug.log') {
    return 'database-and-logs'
  }
  return 'other'
}

function emptyCategories(): Record<StorageUsageCategory, number> {
  return { 'database-and-logs': 0, artifacts: 0, opencode: 0, other: 0 }
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/**
 * Measure Forge's own user-data tree without following symlinks or returning paths.
 * Entry/depth limits and a cooperative time budget limit ordinary scan work;
 * one stalled filesystem operation can exceed the time target.
 */
export async function measureProfileStorage(
  profilePath: string,
  limits: { maxEntries?: number; maxDepth?: number; maxDurationMs?: number } = {}
): Promise<StorageUsageSnapshot> {
  const maxEntries = limits.maxEntries ?? MAX_STORAGE_SCAN_ENTRIES
  const maxDepth = limits.maxDepth ?? MAX_STORAGE_SCAN_DEPTH
  const maxDurationMs = limits.maxDurationMs ?? STORAGE_SCAN_TIME_BUDGET_MS
  const startedAt = Date.now()
  const categories = emptyCategories()
  const result: StorageUsageSnapshot = {
    totalBytes: 0,
    categories,
    scannedFiles: 0,
    incomplete: false,
    generatedAt: Date.now(),
  }

  let root
  try {
    root = await fs.lstat(profilePath)
  } catch {
    result.incomplete = true
    return result
  }
  if (!root.isDirectory() || root.isSymbolicLink()) {
    result.incomplete = true
    return result
  }
  let realRoot: string
  try {
    realRoot = await fs.realpath(profilePath)
  } catch {
    result.incomplete = true
    return result
  }

  const pending: PendingDirectory[] = [{ path: profilePath, depth: 0, category: null }]
  let visitedEntries = 0
  while (pending.length > 0) {
    const directory = pending.pop()!
    let handle
    try {
      const realDirectory = await fs.realpath(directory.path)
      if (!isWithinRoot(realRoot, realDirectory)) {
        result.incomplete = true
        continue
      }
      handle = await fs.opendir(directory.path)
    } catch {
      result.incomplete = true
      continue
    }

    try {
      for await (const entry of handle) {
        if (Date.now() - startedAt >= maxDurationMs) {
          result.incomplete = true
          pending.length = 0
          break
        }
        visitedEntries += 1
        if (visitedEntries > maxEntries) {
          result.incomplete = true
          pending.length = 0
          break
        }

        const entryPath = path.join(directory.path, entry.name)
        let category = directory.category
        if (directory.depth === 0) category = categoryForRootEntry(entry.name)

        // Dirent identifies symlinks without resolving or traversing their targets.
        if (entry.isSymbolicLink()) continue
        try {
          const stats = await fs.lstat(entryPath)
          if (stats.isSymbolicLink()) continue
          if (stats.isDirectory()) {
            if (directory.depth >= maxDepth) result.incomplete = true
            else pending.push({ path: entryPath, depth: directory.depth + 1, category })
          } else if (stats.isFile()) {
            const size = Math.max(0, stats.size)
            result.totalBytes += size
            categories[category ?? 'other'] += size
            result.scannedFiles += 1
          }
        } catch {
          result.incomplete = true
        }
      }
    } catch {
      result.incomplete = true
    }
  }
  return result
}

/** Coalesce concurrent scans and cache estimates; forced refreshes are throttled. */
export function createStorageUsageReader(
  scan: StorageUsageScanner = measureProfileStorage,
  options: { cacheMs?: number; minimumRefreshIntervalMs?: number } = {}
): StorageUsageReader {
  const cacheMs = options.cacheMs ?? STORAGE_USAGE_CACHE_MS
  const minimumRefreshIntervalMs = options.minimumRefreshIntervalMs ?? STORAGE_USAGE_MIN_REFRESH_INTERVAL_MS
  let cached: { profilePath: string; snapshot: StorageUsageSnapshot; expiresAt: number } | null = null
  let inFlight: { profilePath: string; promise: Promise<StorageUsageSnapshot> } | null = null
  let lastStartedAt = 0
  let generation = 0

  const read: StorageUsageReader = (profilePath, forceRefresh = false) => {
    const now = Date.now()
    if (inFlight?.profilePath === profilePath) return inFlight.promise
    if (cached?.profilePath === profilePath && cached.expiresAt > now) {
      if (!forceRefresh || now - lastStartedAt < minimumRefreshIntervalMs) return Promise.resolve(cached.snapshot)
    }

    lastStartedAt = now
    const requestGeneration = generation
    const request = Promise.resolve().then(() => scan(profilePath))
    const tracked = request.then((snapshot) => {
      if (requestGeneration === generation) cached = { profilePath, snapshot, expiresAt: Date.now() + cacheMs }
      return snapshot
    }).finally(() => {
      if (inFlight?.promise === tracked) inFlight = null
    })
    inFlight = { profilePath, promise: tracked }
    return tracked
  }

  read.invalidate = (profilePath) => {
    if (cached?.profilePath !== profilePath && inFlight?.profilePath !== profilePath) return
    generation += 1
    if (cached?.profilePath === profilePath) cached = null
    if (inFlight?.profilePath === profilePath) inFlight = null
    lastStartedAt = 0
  }

  return read
}
