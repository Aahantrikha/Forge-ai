import { z } from 'zod'
import { ForgeErrorImpl, type ForgeError } from '../../src/shared/errors'
import { redact } from '../observability/logger'
import { IpcValidationError } from './validation'

/**
 * Maps anything thrown by a main-process handler to a public, structured
 * ForgeError. Messages are redacted and stripped of absolute paths; only a
 * whitelist of identifier-like detail keys crosses the boundary; INTERNAL
 * errors become a generic message (the original is logged in main only).
 */

const MAX_MESSAGE = 500
const MAX_DETAIL_STRING = 300
const MAX_DETAIL_ITEMS = 20

const SAFE_DETAIL_KEYS = new Set([
  'workflowId',
  'taskId',
  'projectId',
  'profileId',
  'assignmentId',
  'approvalId',
  'version',
  'suggestedVersion',
  'currentVersion',
  'profileVersion',
  'status',
  'expected',
  'actual',
  'reason',
  'stage',
  'mode',
  'issues',
])

const WINDOWS_PATH = /[A-Za-z]:[\\/][^\s'"`,;)]*/g
const UNC_PATH = /\\\\[^\s'"`,;)]+/g
const POSIX_PATH = /(^|[\s'"`(])\/(?:[^\s'"`,;)/]+\/)+[^\s'"`,;)]*/g

export function scrubText(value: string, max: number): string {
  const redacted = String(redact(value))
    .replace(UNC_PATH, '<path>')
    .replace(WINDOWS_PATH, '<path>')
    .replace(POSIX_PATH, (_match, lead: string) => `${lead}<path>`)
  return redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted
}

function scrubDetailValue(value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') return scrubText(value, MAX_DETAIL_STRING)
  if (Array.isArray(value)) {
    return value.slice(0, MAX_DETAIL_ITEMS).flatMap((item: unknown): Array<string | number | boolean> => {
      if (typeof item === 'string') return [scrubText(item, MAX_DETAIL_STRING)]
      if (typeof item === 'number' || typeof item === 'boolean') return [item]
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>
        const label = [record.path, record.message ?? record.code].filter((part) => typeof part === 'string' && part).join(': ')
        return label ? [scrubText(label, MAX_DETAIL_STRING)] : []
      }
      return []
    })
  }
  return undefined
}

function scrubDetails(details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!details) return undefined
  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(details)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue
    const scrubbed = scrubDetailValue(value)
    if (scrubbed !== undefined) output[key] = scrubbed
  }
  return Object.keys(output).length > 0 ? output : undefined
}

function zodIssues(error: unknown): string[] {
  if (!(error instanceof z.ZodError)) return []
  return error.issues.slice(0, MAX_DETAIL_ITEMS).map((issue) => {
    const where = issue.path.map((part) => (typeof part === 'number' ? `[${part}]` : String(part))).join('.')
    return scrubText(`${where || 'args'}: ${issue.code}`, MAX_DETAIL_STRING)
  })
}

export type ErrorLogger = (event: string, fields: Record<string, unknown>) => void

export function toPublicForgeError(error: unknown, log?: ErrorLogger, channel?: string): ForgeError {
  if (error instanceof IpcValidationError) {
    return { code: 'INVALID_ARGUMENT', message: error.message, details: { issues: zodIssues(error.details) } }
  }
  if (error instanceof ForgeErrorImpl) {
    if (error.code === 'INTERNAL') {
      log?.('ipc:internal-error', { channel, message: scrubText(error.message, MAX_MESSAGE) })
      return { code: 'INTERNAL', message: 'An internal error occurred.' }
    }
    const details = scrubDetails(error.details)
    return { code: error.code, message: scrubText(error.message, MAX_MESSAGE), ...(details ? { details } : {}) }
  }
  log?.('ipc:unexpected-error', {
    channel,
    message: scrubText(error instanceof Error ? error.message : String(error), MAX_MESSAGE),
  })
  return { code: 'INTERNAL', message: 'An internal error occurred.' }
}
