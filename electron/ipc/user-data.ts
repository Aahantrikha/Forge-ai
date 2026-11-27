import fs from 'node:fs'
import path from 'node:path'

/**
 * FORGE_USER_DATA_DIR (task W): when set, Electron's `userData` directory is
 * redirected to this ABSOLUTE directory before anything opens the database,
 * the log or the OpenCode runtime. Smoke tests and manual runs use it so they
 * never touch the real `%APPDATA%\Forge AI` (forge.db, artifacts, worktrees).
 *
 * A relative or empty value is refused (fail closed: the process exits rather
 * than silently falling back to the real profile directory).
 */
export const USER_DATA_ENV = 'FORGE_USER_DATA_DIR'

export function resolveUserDataOverride(env: Record<string, string | undefined>): string | null {
  const raw = env[USER_DATA_ENV]
  if (raw === undefined) return null
  const value = raw.trim()
  if (!value || !path.isAbsolute(value) || value.includes('\0')) {
    throw new Error(`${USER_DATA_ENV} must be an absolute directory path.`)
  }
  const resolved = path.resolve(value)
  fs.mkdirSync(resolved, { recursive: true })
  return resolved
}
