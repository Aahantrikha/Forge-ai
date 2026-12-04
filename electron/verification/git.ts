import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ForgeErrorImpl } from '../../src/shared/errors'

/**
 * Minimal, hardened git runner for verification and integration.
 *
 * - Never invokes a shell; arguments are passed as an array.
 * - Hooks are disabled (core.hooksPath -> an empty Forge-owned directory), as
 *   are fsmonitor, external diff drivers and textconv: repository content or
 *   config written by an agent can never make Forge execute code through git.
 * - It only knows local subcommands. There is deliberately no push / fetch /
 *   pull / remote helper here: Forge never contacts a remote (asserted in tests
 *   by `assertLocalOnly`).
 */

export const FORGE_GIT_IDENTITY = { name: 'Forge AI', email: 'forge-ai@localhost' } as const

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_BUFFER = 64 * 1024 * 1024
export const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/

const NETWORK_SUBCOMMANDS = new Set(['push', 'fetch', 'pull', 'clone', 'remote', 'ls-remote', 'submodule', 'send-pack', 'fetch-pack'])

let hooksDirectory: string | null = null

/** An empty directory used as core.hooksPath so no repository hook ever runs. */
function emptyHooksDirectory(): string {
  if (hooksDirectory && fs.existsSync(hooksDirectory)) return hooksDirectory
  hooksDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nohooks-'))
  return hooksDirectory
}

export interface GitResult {
  stdout: string
  /** Exact bytes git wrote (hashes are computed over these, never over decoded text). */
  stdoutBuffer: Buffer
  stderr: string
  exitCode: number
}

export class GitCommandError extends ForgeErrorImpl {
  constructor(
    message: string,
    readonly result: GitResult,
    details: Record<string, unknown>
  ) {
    super('INTERNAL', message, { ...details, exitCode: result.exitCode, stderr: result.stderr.slice(0, 2_000) })
  }
}

/** Global options whose NEXT argument is their value (not the subcommand). */
const GLOBAL_OPTIONS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--attr-source'])

/**
 * Refuses network subcommands and any attempt to re-enable transports. The
 * subcommand is the first argument that is neither a global option nor the
 * value of one (`-c k=v`, `-C dir`, `--git-dir dir`, `--git-dir=dir`, ...).
 */
export function assertLocalOnly(args: readonly string[]): void {
  const deny = (message: string, details: Record<string, unknown>): never => {
    throw new ForgeErrorImpl('PERMISSION_DENIED', message, details)
  }
  let sub: string | null = null
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--config-env' || arg.startsWith('--config-env=')) deny('Forge never passes --config-env to git.', { arg })
    const configValue = arg === '-c' ? args[index + 1] ?? '' : arg.startsWith('-c') && arg.length > 2 ? arg.slice(2) : null
    if (configValue !== null && /^protocol\./i.test(configValue.trim())) deny('Forge never overrides git transport protocol settings.', { config: configValue })
    // An alias could turn any word into push/fetch (or a shell command via `!`).
    if (configValue !== null && /^alias\./i.test(configValue.trim())) deny('Forge never defines git aliases.', { config: configValue })
    if (GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    sub = arg
    break
  }
  if (sub && NETWORK_SUBCOMMANDS.has(sub.toLowerCase())) {
    deny(`git ${sub} is never run by Forge verification/integration.`, { subcommand: sub })
  }
}

const EMPTY_TREE = { sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321' }
const objectFormats = new Map<string, 'sha1' | 'sha256'>()

/** Object format of the repository at cwd (cached), used to pick the empty attribute tree. */
function objectFormat(cwd: string): 'sha1' | 'sha256' {
  const key = path.resolve(cwd).toLowerCase()
  const cached = objectFormats.get(key)
  if (cached) return cached
  let format: 'sha1' | 'sha256' = 'sha1'
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-object-format'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim()
    if (out === 'sha256') format = 'sha256'
  } catch {
    // not a repository yet / old git: sha1
  }
  objectFormats.set(key, format)
  return format
}

let emptyAttributesFile: string | null = null
function emptyAttributes(): string {
  if (emptyAttributesFile && fs.existsSync(emptyAttributesFile)) return emptyAttributesFile
  emptyAttributesFile = path.join(emptyHooksDirectory(), 'empty-attributes')
  fs.writeFileSync(emptyAttributesFile, '')
  return emptyAttributesFile
}

export interface GitRunOptions {
  /** Return non-zero exits instead of throwing. */
  allowFailure?: boolean
  timeoutMs?: number
  /** Forge commit identity (merges). */
  identity?: boolean
  /** Explicit author/committer timestamp, used for reproducible internal commits. */
  identityDate?: string
  /** Commit whose tree supplies repository attributes for this command. */
  attributeSource?: string
  /**
   * 'neutral' (default, INSPECTION calls: diff, cat-file, merge-tree, rev-parse...):
   * repository .gitattributes and the user's global attributes file are ignored, so
   * agent-committed attributes cannot change what Forge inspects.
   * 'repository' (calls that WRITE or judge a worktree: integration merges, the
   * --ff-only advance of the user's branch, status): normal attribute handling
   * (eol, filters), exactly what the user's own git does. Hooks stay disabled.
   */
  attributes?: 'neutral' | 'repository'
}

/** Runs `git -C cwd <args>` with hardened config. */
export function runGit(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
  assertLocalOnly(args)
  if (options.attributeSource !== undefined && !COMMIT_SHA.test(options.attributeSource)) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Git attribute source must be a full commit hash.', {})
  }
  const neutral = (options.attributes ?? 'neutral') === 'neutral'
  const hardening = [
    '-c', `core.hooksPath=${emptyHooksDirectory()}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=',
    '-c', 'core.quotePath=false',
    '-c', 'protocol.allow=never',
    '-c', 'commit.gpgSign=false',
    '-c', 'merge.renormalize=false',
    // Inspection: repository-committed .gitattributes (agent-writable) must not change what Forge sees.
    ...(neutral ? ['-c', `core.attributesFile=${emptyAttributes()}`] : []),
    ...(options.identity ? ['-c', `user.name=${FORGE_GIT_IDENTITY.name}`, '-c', `user.email=${FORGE_GIT_IDENTITY.email}`] : []),
  ]
  const fullArgs = ['-C', cwd, ...hardening, ...args]
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    LC_ALL: 'C',
  }
  if (options.attributeSource) env.GIT_ATTR_SOURCE = options.attributeSource
  else if (neutral) env.GIT_ATTR_SOURCE = EMPTY_TREE[objectFormat(cwd)]
  else delete env.GIT_ATTR_SOURCE
  if (options.identity) {
    env.GIT_AUTHOR_NAME = FORGE_GIT_IDENTITY.name
    env.GIT_AUTHOR_EMAIL = FORGE_GIT_IDENTITY.email
    env.GIT_COMMITTER_NAME = FORGE_GIT_IDENTITY.name
    env.GIT_COMMITTER_EMAIL = FORGE_GIT_IDENTITY.email
    if (options.identityDate) {
      env.GIT_AUTHOR_DATE = options.identityDate
      env.GIT_COMMITTER_DATE = options.identityDate
    }
  }
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      fullArgs,
      { cwd, env, timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : -1) : 0
        const raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8')
        const result: GitResult = {
          stdout: raw.toString('utf8'),
          stdoutBuffer: raw,
          stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
          exitCode,
        }
        if (error && (exitCode === -1 || !options.allowFailure)) {
          reject(new GitCommandError(`git ${args.slice(0, 3).join(' ')} failed`, result, { cwd, args: [...args] }))
          return
        }
        resolve(result)
      }
    )
  })
}

/** Resolves a revision to a full commit SHA, or null if it does not exist. */
export async function resolveCommit(cwd: string, revision: string): Promise<string | null> {
  if (revision.startsWith('-') || revision.includes('\0')) return null
  const result = await runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`], { allowFailure: true })
  const sha = result.stdout.trim()
  return result.exitCode === 0 && COMMIT_SHA.test(sha) ? sha : null
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], { allowFailure: true })
  if (result.exitCode === 0) return true
  if (result.exitCode === 1) return false
  throw new GitCommandError('git merge-base --is-ancestor failed', result, { cwd, ancestor, descendant })
}

/**
 * Refuses configured custom merge drivers before any merge operation. The
 * config query returns key names only; Forge never reads, logs, or executes a
 * configured driver command. Built-in text/binary/union behavior remains
 * available when no `merge.*.driver` override exists.
 */
export async function assertNoConfiguredMergeDrivers(cwd: string): Promise<void> {
  const configured = await runGit(
    cwd,
    ['config', '--name-only', '--get-regexp', '^merge[.].*[.]driver$'],
    { allowFailure: true }
  )
  if (configured.exitCode === 0 && configured.stdout.trim().length > 0) {
    throw new ForgeErrorImpl('PERMISSION_DENIED', 'Forge refuses to run configured Git merge drivers.', {})
  }
  if (configured.exitCode !== 1) {
    throw new ForgeErrorImpl('INTERNAL', 'Forge could not verify the Git merge-driver policy.', {})
  }
}

/** `git status --porcelain` entries (tracked changes AND untracked files). */
export async function statusEntries(cwd: string): Promise<string[]> {
  // Worktree state is judged with the repository's own attributes (eol/filters), like the user's git.
  const result = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { attributes: 'repository' })
  return result.stdout.split('\0').filter((entry) => entry.length > 0)
}

export interface GitWorktreeEntry {
  path: string
  head: string | null
  branch: string | null
}

export async function listWorktrees(repoPath: string): Promise<GitWorktreeEntry[]> {
  const result = await runGit(repoPath, ['worktree', 'list', '--porcelain'])
  const entries: GitWorktreeEntry[] = []
  let current: GitWorktreeEntry | null = null
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice('worktree '.length), head: null, branch: null }
    } else if (current && line.startsWith('HEAD ')) current.head = line.slice(5)
    else if (current && line.startsWith('branch ')) current.branch = line.slice(7)
  }
  if (current) entries.push(current)
  return entries
}

export function samePath(left: string, right: string): boolean {
  const canonical = (value: string) => {
    let resolved = path.resolve(value)
    try {
      resolved = fs.realpathSync.native(resolved)
    } catch {
      // keep the lexical path
    }
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.normalize('NFC').toLowerCase() : resolved
  }
  return canonical(left) === canonical(right)
}
