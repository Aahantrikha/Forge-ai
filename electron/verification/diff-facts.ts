import { createHash } from 'node:crypto'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { COMMIT_SHA, runGit } from './git'

/**
 * Diff facts are ALWAYS recomputed from git (`base..head`); the executor's
 * reported changed-file list is never trusted.
 */

export interface DiffFile {
  path: string
  /** A added, M modified, D deleted, T type change (renames are disabled: a rename is D + A). */
  status: string
  added: number | null
  deleted: number | null
  binary: boolean
  /** Git file modes (e.g. 100644, 100755, 120000 symlink, 160000 gitlink); '000000' when absent. */
  oldMode: string
  newMode: string
}

/** Regular blobs only. Symlinks (120000) and gitlinks (160000) are not allowed (no allow-list yet). */
export const REGULAR_FILE_MODES = new Set(['100644', '100755'])

export function isNonRegularChange(file: Pick<DiffFile, 'status' | 'newMode'>): boolean {
  return file.status !== 'D' && !REGULAR_FILE_MODES.has(file.newMode)
}

/** Parses `git diff --raw -z --no-renames --no-abbrev` (`:old new osha nsha S\0path\0`). */
export function parseRawZ(output: string): Array<{ status: string; path: string; oldMode: string; newMode: string }> {
  const tokens = output.split('\0')
  const entries: Array<{ status: string; path: string; oldMode: string; newMode: string }> = []
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const meta = tokens[index]
    const filePath = tokens[index + 1]
    if (!meta.startsWith(':') || !filePath) continue
    const [oldMode, newMode, , , status] = meta.slice(1).split(' ')
    entries.push({ status: (status ?? 'M').charAt(0), path: filePath, oldMode: oldMode ?? '000000', newMode: newMode ?? '000000' })
  }
  return entries
}

export interface DiffFacts {
  baseCommit: string
  headCommit: string
  files: DiffFile[]
  /** Sorted unique repo-relative paths (both sides of every change). */
  changedFiles: string[]
  /** Full unified diff (`--binary --full-index`), exact bytes. */
  unified: Buffer
  /** sha256 hex of `unified`. */
  diffHash: string
  /**
   * The same diff rendered with `--text` (binary content shown as text) for
   * the secret scanner only; never hashed or stored.
   */
  scanText: string
}

const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none']

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Parses `git diff --name-status -z --no-renames` output. */
export function parseNameStatusZ(output: string): Array<{ status: string; path: string }> {
  const tokens = output.split('\0')
  const entries: Array<{ status: string; path: string }> = []
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const status = tokens[index]
    const filePath = tokens[index + 1]
    if (!status || filePath === undefined || filePath.length === 0) continue
    entries.push({ status: status.charAt(0), path: filePath })
  }
  return entries
}

/** Parses `git diff --numstat -z --no-renames` output (`added\tdeleted\tpath\0`). */
export function parseNumstatZ(output: string): Map<string, { added: number | null; deleted: number | null; binary: boolean }> {
  const result = new Map<string, { added: number | null; deleted: number | null; binary: boolean }>()
  for (const record of output.split('\0')) {
    if (record.length === 0) continue
    const first = record.indexOf('\t')
    const second = record.indexOf('\t', first + 1)
    if (first < 0 || second < 0) continue
    const added = record.slice(0, first)
    const deleted = record.slice(first + 1, second)
    const filePath = record.slice(second + 1)
    const binary = added === '-' && deleted === '-'
    result.set(filePath, {
      added: binary ? null : Number.parseInt(added, 10),
      deleted: binary ? null : Number.parseInt(deleted, 10),
      binary,
    })
  }
  return result
}

export async function computeDiffFacts(cwd: string, baseCommit: string, headCommit: string): Promise<DiffFacts> {
  if (!COMMIT_SHA.test(baseCommit) || !COMMIT_SHA.test(headCommit)) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Diff endpoints must be full commit SHAs.', { baseCommit, headCommit })
  }
  const range = [baseCommit, headCommit, '--']
  const [raw, numstat, unified, scan] = await Promise.all([
    runGit(cwd, ['diff', ...DIFF_FLAGS, '--raw', '--no-abbrev', '-z', ...range]),
    runGit(cwd, ['diff', ...DIFF_FLAGS, '--numstat', '-z', ...range]),
    runGit(cwd, ['diff', ...DIFF_FLAGS, '--binary', '--full-index', ...range]),
    runGit(cwd, ['diff', ...DIFF_FLAGS, '--text', ...range]),
  ])
  const stats = parseNumstatZ(numstat.stdout)
  const files: DiffFile[] = parseRawZ(raw.stdout).map((entry) => {
    const stat = stats.get(entry.path)
    return {
      path: entry.path,
      status: entry.status,
      added: stat?.added ?? null,
      deleted: stat?.deleted ?? null,
      binary: stat?.binary ?? false,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
    }
  })
  const changedFiles = [...new Set(files.map((file) => file.path))].sort()
  return {
    baseCommit,
    headCommit,
    files,
    changedFiles,
    unified: unified.stdoutBuffer,
    diffHash: sha256Hex(unified.stdoutBuffer),
    scanText: scan.stdoutBuffer.toString('latin1'),
  }
}

// ---------------------------------------------------------------------------
// Path validation + scope check (pure)
// ---------------------------------------------------------------------------

export type PathProblem = 'absolute' | 'traversal' | 'git_internal' | 'control_chars' | 'empty'

/** Returns why a repo-relative path from a diff is unacceptable, or null. */
export function pathProblem(filePath: string): PathProblem | null {
  if (filePath.length === 0) return 'empty'
  if ([...filePath].some((char) => char.charCodeAt(0) <= 0x1f || char.charCodeAt(0) === 0x7f)) return 'control_chars'
  const normalized = filePath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return 'absolute'
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..')) return 'traversal'
  // `.git` in any segment (case-insensitive: Windows / macOS file systems), and
  // NTFS alternate spellings such as `.git.` / `.git ` / `git~1`.
  if (segments.some((segment) => /^\.git[. ]*$/i.test(segment) || /^git~\d+$/i.test(segment))) return 'git_internal'
  return null
}

function globToRegExp(glob: string): RegExp {
  let pattern = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1
        if (glob[index + 1] === '/') {
          // `**/` matches zero or more directories
          index += 1
          pattern += '(?:.*/)?'
        } else {
          pattern += '.*'
        }
      } else {
        pattern += '[^/]*'
      }
    } else if (char === '?') {
      pattern += '[^/]'
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${pattern}$`)
}

function normalizePattern(pattern: string): string | null {
  let value = pattern.trim().replace(/\\/g, '/')
  if (value.length === 0 || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.includes('\0')) return null
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/\/+$/, '')
  if (value.split('/').includes('..')) return null
  return value.length === 0 ? '**' : value
}

/**
 * True if `filePath` is owned by `pattern`. Strict (case-sensitive, character
 * classes are literal). A pattern P also owns everything below P (directory
 * ownership, as in the plan's fileOwnership semantics). Invalid patterns own
 * nothing.
 */
export function pathOwnedBy(filePath: string, pattern: string): boolean {
  const normalized = normalizePattern(pattern)
  if (normalized === null) return false
  const target = filePath.replace(/\\/g, '/')
  if (globToRegExp(normalized).test(target)) return true
  return globToRegExp(`${normalized}/**`).test(target)
}

export interface ScopeResult {
  ok: boolean
  /** Paths outside every fileOwnership pattern. */
  outOfScope: string[]
  /** Paths rejected outright (.git, absolute, traversal, control chars). */
  invalid: Array<{ path: string; problem: PathProblem }>
}

export function checkScope(changedFiles: readonly string[], fileOwnership: readonly string[]): ScopeResult {
  const outOfScope: string[] = []
  const invalid: Array<{ path: string; problem: PathProblem }> = []
  for (const filePath of changedFiles) {
    const problem = pathProblem(filePath)
    if (problem) {
      invalid.push({ path: filePath, problem })
      continue
    }
    if (!fileOwnership.some((pattern) => pathOwnedBy(filePath, pattern))) outOfScope.push(filePath)
  }
  return { ok: outOfScope.length === 0 && invalid.length === 0, outOfScope, invalid }
}
