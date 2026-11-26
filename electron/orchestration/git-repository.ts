import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { PathGuard, PathGuardError } from '../security/path-guard'

/**
 * Minimal, read-only git probing used to resolve a TRUSTED project root and
 * record a workflow's base commit. Mirrors the hardening of WorktreeManager's
 * git runner (execFile, no shell, timeouts, bounded output, no optional
 * locks) and additionally neutralises repository-controlled hooks that a read
 * command could otherwise trigger (core.fsmonitor) and environment overrides
 * that could redirect git to another repository (GIT_DIR, GIT_WORK_TREE, ...).
 */

const GIT_TIMEOUT_MS = 15_000
const MAX_GIT_OUTPUT = 1024 * 1024
const COMMIT_HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const MAX_REMOTE_LENGTH = 500

const REDIRECTING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES']

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  for (const key of REDIRECTING_ENV) delete env[key]
  return env
}

export function runGit(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', '-C', cwd, ...args],
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_GIT_OUTPUT, windowsHide: true, env: gitEnv() },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(String(stdout))
      }
    )
  })
}

export function samePath(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Re-validates a directory as the ROOT of an existing git work tree:
 * the real path must exist, be a directory (PathGuard), and be exactly what
 * `git rev-parse --show-toplevel` reports. Returns the canonical real path.
 */
export async function resolveRepositoryRoot(candidate: string): Promise<string> {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0') || !path.isAbsolute(candidate)) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Project path must be an absolute directory path.')
  }
  let root: string
  try {
    root = new PathGuard(candidate).getRoot()
  } catch (error) {
    if (error instanceof PathGuardError) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Project directory does not exist or is not a directory.', { reason: error.code })
    }
    throw error
  }
  let topLevel: string
  try {
    topLevel = (await runGit(['rev-parse', '--show-toplevel'], root)).trim()
  } catch {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Project directory is not a git repository.')
  }
  if (topLevel.length === 0) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Project directory is not a git repository.')
  let realTop: string
  try {
    realTop = fs.realpathSync.native(path.resolve(root, topLevel))
  } catch {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Project directory is not a git repository.')
  }
  if (!samePath(realTop, root)) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Project directory must be the root of its git repository.')
  }
  return root
}

export interface RepositoryHead {
  commit: string
  /** null when HEAD is detached. */
  branch: string | null
}

/** Reads HEAD of a validated repository root. Fails if the repository has no commits. */
export async function readRepositoryHead(root: string): Promise<RepositoryHead> {
  let commit: string
  try {
    commit = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], root)).trim().toLowerCase()
  } catch {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Repository has no commits; commit once before planning.')
  }
  if (!COMMIT_HASH.test(commit)) throw new ForgeErrorImpl('INTERNAL', 'Git returned an invalid HEAD commit.')
  let branch: string | null = null
  try {
    const name = (await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root)).trim()
    branch = SAFE_BRANCH.test(name) ? name : null
  } catch {
    branch = null
  }
  return { commit, branch }
}

/** Removes credentials (userinfo, query, fragment) from a remote URL before it is stored. */
export function sanitizeRemote(raw: string): string | null {
  const value = raw.trim()
  if (value.length === 0 || value.length > MAX_REMOTE_LENGTH || [...value].some((char) => char.charCodeAt(0) < 0x20)) {
    return null
  }
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    // scp-like syntax (user@host:path) carries no secret beyond a user name; drop the user.
    const scp = /^[^@\s]+@([^:\s]+):(.+)$/.exec(value)
    if (scp) return `${scp[1]}:${scp[2]}`
    return null
  }
}

export async function readOriginRemote(root: string): Promise<string | null> {
  try {
    return sanitizeRemote(await runGit(['config', '--get', 'remote.origin.url'], root))
  } catch {
    return null
  }
}
