import type { ForgeError, ForgeErrorCode } from './errors'

/**
 * Structured errors across the Electron IPC boundary. `ipcMain.handle`
 * rejections only carry an Error message, so main encodes an already
 * sanitized ForgeError into the message behind a marker and the preload
 * decodes it back into `{ code, message, details }`.
 */
export const IPC_ERROR_MARKER = 'FORGE_IPC_ERROR:'

const CODES: readonly ForgeErrorCode[] = [
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'APPROVAL_REQUIRED',
  'CONFLICT',
  'TIMEOUT',
  'PROVIDER_ERROR',
  'INTERNAL',
]

export function encodeIpcError(error: ForgeError): Error {
  return new Error(`${IPC_ERROR_MARKER}${JSON.stringify(error)}`)
}

/** Returns the ForgeError carried by an IPC rejection, or null if it carries none. */
export function decodeIpcError(error: unknown): ForgeError | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const index = message.indexOf(IPC_ERROR_MARKER)
  if (index < 0) return null
  try {
    const parsed = JSON.parse(message.slice(index + IPC_ERROR_MARKER.length)) as Partial<ForgeError>
    if (typeof parsed.message !== 'string' || !CODES.includes(parsed.code as ForgeErrorCode)) return null
    return {
      code: parsed.code as ForgeErrorCode,
      message: parsed.message,
      ...(parsed.details && typeof parsed.details === 'object' ? { details: parsed.details } : {}),
    }
  } catch {
    return null
  }
}

/** Preload helper: rethrows an IPC rejection as an Error carrying `code` / `details`. */
export function rethrowIpcError(error: unknown): never {
  const decoded = decodeIpcError(error)
  if (!decoded) throw error
  throw Object.assign(new Error(decoded.message), { name: 'ForgeError', code: decoded.code, details: decoded.details })
}
