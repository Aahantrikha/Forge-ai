/**
 * Normalizes IPC rejections for display. The preload rethrows main's
 * ForgeError as an Error carrying `code` and `details`; anything else is shown
 * with its message. Errors are never swallowed: every failure becomes a
 * visible `UiError`.
 */

export const NOT_AVAILABLE_CODE = 'NOT_AVAILABLE'

export interface UiError {
  code: string
  message: string
  /** Field path ("filesystem.writableGlobs.0") -> message, from zod issues in `details`. */
  fieldErrors: Record<string, string>
  details?: Record<string, unknown>
}

/** Raised by the forge client when a channel is absent from this build's bridge. */
export class NotAvailableError extends Error {
  readonly code = NOT_AVAILABLE_CODE
  constructor(readonly channel: string) {
    super(`"${channel}" is not available in this build.`)
    this.name = 'NotAvailableError'
  }
}

export function isNotAvailable(error: UiError | null | undefined): boolean {
  return !!error && error.code === NOT_AVAILABLE_CODE
}

function issuesToFieldErrors(issues: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (!Array.isArray(issues)) return result
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue
    const record = issue as { path?: unknown; message?: unknown }
    if (typeof record.message !== 'string') continue
    const path = Array.isArray(record.path) ? record.path.map((part) => String(part)).join('.') : ''
    const key = path || '_'
    if (!(key in result)) result[key] = record.message
  }
  return result
}

export function toUiError(error: unknown): UiError {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown; details?: unknown }
    const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : 'Unexpected error.'
    const code = typeof record.code === 'string' ? record.code : 'ERROR'
    const details =
      record.details && typeof record.details === 'object' && !Array.isArray(record.details)
        ? (record.details as Record<string, unknown>)
        : undefined
    return {
      code,
      message,
      fieldErrors: issuesToFieldErrors(details?.issues),
      ...(details ? { details } : {}),
    }
  }
  if (typeof error === 'string' && error.length > 0) return { code: 'ERROR', message: error, fieldErrors: {} }
  return { code: 'ERROR', message: 'Unexpected error.', fieldErrors: {} }
}

/** True when main reported that the human declined a native confirmation. */
export function isUserDeclined(error: UiError | null | undefined): boolean {
  return !!error && error.code === 'PERMISSION_DENIED' && error.details?.reason === 'user_declined'
}
