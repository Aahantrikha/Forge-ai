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

/** Readable text for the zod issue codes main sends (it sends codes, never zod messages). */
const ZOD_CODE_MESSAGES: Record<string, string> = {
  too_big: 'Too long or too large.',
  too_small: 'Required, or too short / too small.',
  invalid_type: 'Missing or has the wrong type.',
  custom: 'Not allowed by the profile rules (e.g. duplicate, unsafe glob or read-only conflict).',
  unrecognized_keys: 'Contains fields that are not allowed.',
  invalid_format: 'Has an invalid format.',
  invalid_string: 'Has an invalid format.',
  invalid_value: 'Is not an allowed value.',
  invalid_enum_value: 'Is not an allowed value.',
  invalid_union: 'Is not a valid value.',
  not_multiple_of: 'Is not a valid number.',
  invalid_key: 'Has an invalid key.',
  invalid_element: 'Has an invalid element.',
}

export function zodCodeMessage(code: string): string {
  return ZOD_CODE_MESSAGES[code] ?? `Invalid (${code}).`
}

/**
 * Normalizes a main-side issue path. Main formats paths as
 * `[0].definition.skills.[1]`: numbers are bracketed, and the leading `[0]` is
 * the IPC argument-tuple index (dropped). Returns e.g. `definition.skills.1`.
 */
export function normalizeIssuePath(raw: string): string {
  const parts = raw
    .split('.')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const match = /^\[(\d+)\]$/.exec(part)
      return match ? match[1] : part
    })
  if (parts.length > 0 && /^\d+$/.test(parts[0]) && raw.trim().startsWith('[')) parts.shift()
  if (parts.length === 1 && parts[0] === 'args') return ''
  return parts.join('.')
}

/** A path as main formats it: segments are identifiers, plain indices or `[n]`, joined by '.'. */
const ISSUE_PATH_RE = /^(?:\[\d+\]|\d+|[A-Za-z_$][\w$-]*)(?:\.(?:\[\d+\]|\d+|[A-Za-z_$][\w$-]*))*$/
const ZOD_CODE_RE = /^[a-z][a-z_]*$/

/**
 * Parses one main issue string into [path, message]. Two real producers:
 * - IPC validation: "<path>: <zod code>" (e.g. "[0].definition.name: too_big")
 * - service errors flattened by scrubDetailValue: "<path>: <zod message>",
 *   where zod 4 messages may themselves contain ": " ("name: Too big: expected …").
 * So split on the FIRST ": " whose left side is a valid path; a known/plausible
 * zod code becomes readable text, any other text is shown verbatim.
 */
export function parseIssueString(issue: string): [string, string] {
  let from = 0
  for (;;) {
    const index = issue.indexOf(': ', from)
    if (index < 0) return ['', issue]
    const left = issue.slice(0, index).trim()
    if (ISSUE_PATH_RE.test(left)) {
      const rest = issue.slice(index + 2).trim()
      const message = ZOD_CODE_MESSAGES[rest] ?? (ZOD_CODE_RE.test(rest) ? zodCodeMessage(rest) : rest || 'Invalid.')
      return [normalizeIssuePath(left), message]
    }
    from = index + 1
  }
}

function issuesToFieldErrors(issues: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (!Array.isArray(issues)) return result
  for (const issue of issues) {
    let path: string
    let message: string
    if (typeof issue === 'string') {
      const parsed = parseIssueString(issue)
      path = parsed[0]
      message = parsed[1]
    } else if (issue && typeof issue === 'object') {
      const record = issue as { path?: unknown; message?: unknown }
      if (typeof record.message !== 'string') continue
      path = Array.isArray(record.path) ? record.path.map((part) => String(part)).join('.') : ''
      message = record.message
    } else {
      continue
    }
    const key = path || '_'
    if (!(key in result)) result[key] = message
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
