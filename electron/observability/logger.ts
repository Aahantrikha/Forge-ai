import fs from 'node:fs'
import path from 'node:path'
import { redactCredentialText } from '../security/credential-redaction'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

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
  constructor(private readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  }

  write(level: LogLevel, event: string, fields: Record<string, unknown> = {}): LogEntry {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      ...(redact(fields) as Record<string, unknown>),
    }
    try {
      fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf-8')
    } catch {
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
