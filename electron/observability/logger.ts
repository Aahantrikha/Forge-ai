import fs from 'node:fs'
import path from 'node:path'
import { redactCredentialText } from '../security/credential-redaction'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

// Keep the current diagnostic log and one previous generation.
const MAX_LOG_BYTES = 5 * 1024 * 1024
const MAX_ENTRY_BYTES = 64 * 1024

export interface LogEntry {
  timestamp: string
  level: LogLevel
  event: string
  [field: string]: unknown
}

export function redact(value: unknown): unknown {
  if (typeof value === 'string') return redactCredentialText(value)
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      output[key] = /key|token|secret|password|auth/i.test(key) ? '***REDACTED***' : redact(item)
    }
    return output
  }
  return value
}

export class StructuredLogger {
  private fileBytes?: number

  constructor(private readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  }

  write(level: LogLevel, event: string, fields: Record<string, unknown> = {}): LogEntry {
    const entry: LogEntry = {
      ...(redact(fields) as Record<string, unknown>),
      timestamp: new Date().toISOString(),
      level,
      event,
    }
    try {
      let line = `${JSON.stringify(entry)}\n`
      let bytes = Buffer.byteLength(line)
      if (bytes > MAX_ENTRY_BYTES) {
        line = JSON.stringify({
          timestamp: entry.timestamp,
          level,
          event: redactCredentialText(event).slice(0, 256),
          omittedEntryBytes: bytes,
        }) + '\n'
        bytes = Buffer.byteLength(line)
      }
      this.fileBytes ??= fs.statSync(this.filePath, { throwIfNoEntry: false })?.size ?? 0
      if (this.fileBytes + bytes > MAX_LOG_BYTES) {
        fs.renameSync(this.filePath, this.filePath + '.1')
        this.fileBytes = 0
      }
      fs.appendFileSync(this.filePath, line, 'utf-8')
      this.fileBytes += bytes
    } catch {
      this.fileBytes = undefined
      return entry
    }
    return entry
  }

  debug(event: string, fields?: Record<string, unknown>): void {
    this.write('debug', event, fields)
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.write('info', event, fields)
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.write('warn', event, fields)
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.write('error', event, fields)
  }
}
