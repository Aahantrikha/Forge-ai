import fs from 'node:fs'
import path from 'node:path'

/** Cap diagnostic disk use to one session file. Older session logs are replaced at startup. */
export const MAX_TEXT_LOG_BYTES = 5 * 1024 * 1024
export const MAX_TEXT_LOG_ENTRY_BYTES = 64 * 1024

export interface BoundedTextLog {
  isEnabled(): boolean
  write(line: string): void
  close(): void
}

function boundedLine(line: string, maxEntryBytes: number): Buffer {
  const normalized = line.endsWith('\n') ? line : `${line}\n`
  const originalBytes = Buffer.byteLength(normalized, 'utf8')
  if (originalBytes <= maxEntryBytes) return Buffer.from(normalized, 'utf8')

  const suffix = ` [truncated; original bytes=${originalBytes}]\n`
  const budget = maxEntryBytes - Buffer.byteLength(suffix, 'utf8')
  let prefix = ''
  let used = 0
  for (const character of normalized) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > budget) break
    prefix += character
    used += bytes
  }
  return Buffer.from(prefix + suffix, 'utf8')
}

function isSafeRegularFile(stats: fs.Stats): boolean {
  return stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1
}

function hasSameIdentity(left: fs.Stats, right: fs.Stats): boolean {
  // O_EXCL proves this process created the file. Comparing file IDs detects
  // path replacement before appending; a zero ID cannot be safely compared.
  return left.dev !== 0 && left.ino !== 0 && left.dev === right.dev && left.ino === right.ino
}

function noOpLog(): BoundedTextLog {
  return { isEnabled: () => false, write: () => undefined, close: () => undefined }
}

/**
 * Create a bounded diagnostic log without opening an existing path for write.
 * A prior single-link regular log may be unlinked (never truncated), then the
 * new file is created with CREATE_NEW/O_EXCL and all writes use its descriptor.
 * Unsafe paths, identity changes, links, or filesystem errors disable logging.
 */
export function openBoundedTextLog(filePath: string, maxBytes = MAX_TEXT_LOG_BYTES): BoundedTextLog {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) return noOpLog()

  let fd: number | undefined
  try {
    const directoryStats = fs.lstatSync(path.dirname(filePath))
    if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) return noOpLog()
    const existing = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (existing) {
      if (!isSafeRegularFile(existing)) return noOpLog()
      fs.unlinkSync(filePath)
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0
    fd = fs.openSync(filePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_APPEND | noFollow, 0o600)
    const created = fs.fstatSync(fd)
    const currentPath = fs.lstatSync(filePath)
    if (!isSafeRegularFile(created) || !isSafeRegularFile(currentPath) || !hasSameIdentity(created, currentPath)) {
      fs.closeSync(fd)
      fd = undefined
      return noOpLog()
    }
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    return noOpLog()
  }

  if (fd === undefined) return noOpLog()
  const logFd = fd
  let enabled = true
  const close = () => {
    if (!enabled) return
    enabled = false
    try { fs.closeSync(logFd) } catch { /* diagnostics are best effort */ }
  }

  return {
    isEnabled: () => enabled,
    write(line: string) {
      if (!enabled) return
      try {
        const entry = boundedLine(line, Math.min(MAX_TEXT_LOG_ENTRY_BYTES, maxBytes))
        const descriptorStats = fs.fstatSync(logFd)
        const pathStats = fs.lstatSync(filePath)
        if (!isSafeRegularFile(descriptorStats) || !isSafeRegularFile(pathStats) || !hasSameIdentity(descriptorStats, pathStats)) {
          close()
          return
        }
        if (descriptorStats.size + entry.byteLength > maxBytes) {
          close()
          return
        }
        let offset = 0
        while (offset < entry.byteLength) {
          const written = fs.writeSync(logFd, entry, offset, entry.byteLength - offset)
          if (written <= 0) throw new Error('Diagnostic log write made no progress')
          offset += written
        }
      } catch {
        close()
      }
    },
    close,
  }
}
