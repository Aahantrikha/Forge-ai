import type { TaskType } from '../../src/shared/domain'

/**
 * File-ownership overlap detection for repo-relative paths and globs.
 *
 * Supported syntax: literal segments, `*` and `?` within a segment, `**` for
 * any number of segments. Character classes / brace sets are treated as `*`
 * (conservative). A pattern whose last segment has no dot (or ends in `/`)
 * also owns everything below it (directory ownership); a dotted last segment
 * is a file. Under that convention the check reports every real overlap and
 * may report false positives (serialising two tasks unnecessarily). A
 * directory whose name contains a dot must be written `dir.v2/` or `dir.v2/**`.
 * Invalid patterns (absolute, drive-letter, `..` traversal, empty) conflict
 * with everything.
 */

const WILDCARD = /[*?[\]{}]/

interface ParsedPattern {
  /** null = invalid => conflicts with everything */
  segments: string[] | null
  /** The pattern also owns everything below its last segment. */
  ownsSubtree: boolean
}

export function normalizeOwnershipPattern(pattern: string): string[] | null {
  if (typeof pattern !== 'string') return null
  let value = pattern.trim().replace(/\\/g, '/')
  if (value.length === 0) return null
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.includes('\0')) return null
  while (value.startsWith('./')) value = value.slice(2)
  const segments = value.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.length === 0) return ['**']
  if (segments.some((segment) => segment === '..')) return null
  // collapse runs of ** and lower-case (Windows file systems are case-insensitive)
  const collapsed: string[] = []
  for (const segment of segments) {
    const lowered = segment.toLowerCase()
    if (lowered === '**' && collapsed[collapsed.length - 1] === '**') continue
    collapsed.push(lowered)
  }
  return collapsed
}

/**
 * Directory ownership: `dir/` and any last segment without a dot (`src/views`,
 * `src/*`, `**`, and — conservatively — `Makefile`) own their subtree. A last
 * segment containing a dot (`a.ts`, `*.ts`) is a file pattern.
 */
function parse(pattern: string): ParsedPattern {
  const segments = normalizeOwnershipPattern(pattern)
  if (!segments) return { segments: null, ownsSubtree: true }
  const last = segments[segments.length - 1]
  const trailingSlash = /[\\/]\s*$/.test(pattern)
  return { segments, ownsSubtree: trailingSlash || !last.includes('.') }
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|\\/]/g, '\\$&')
}

function segmentRegex(segment: string): RegExp {
  let source = ''
  for (let i = 0; i < segment.length; i += 1) {
    const char = segment[i]
    if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else if (char === '[' || char === '{') {
      const close = segment.indexOf(char === '[' ? ']' : '}', i + 1)
      source += '[^/]*'
      if (close > i) i = close
    } else if (char === ']' || char === '}') source += '[^/]*'
    else source += escapeRegex(char)
  }
  return new RegExp(`^${source}$`)
}

function literalPrefix(segment: string): string {
  const index = segment.search(WILDCARD)
  return index === -1 ? segment : segment.slice(0, index)
}

function literalSuffix(segment: string): string {
  let index = -1
  for (let i = segment.length - 1; i >= 0; i -= 1) {
    if (WILDCARD.test(segment[i])) {
      index = i
      break
    }
  }
  return index === -1 ? segment : segment.slice(index + 1)
}

/** Can two single path segments match a common name? */
export function segmentsOverlap(a: string, b: string): boolean {
  const aWild = WILDCARD.test(a)
  const bWild = WILDCARD.test(b)
  if (!aWild && !bWild) return a === b
  if (!aWild) return segmentRegex(b).test(a)
  if (!bWild) return segmentRegex(a).test(b)
  // Both wildcarded: necessary condition on literal prefix and suffix.
  const pa = literalPrefix(a)
  const pb = literalPrefix(b)
  const sa = literalSuffix(a)
  const sb = literalSuffix(b)
  const prefixOk = pa.startsWith(pb) || pb.startsWith(pa)
  const suffixOk = sa.endsWith(sb) || sb.endsWith(sa)
  return prefixOk && suffixOk
}

function sequencesOverlap(left: ParsedPattern, right: ParsedPattern): boolean {
  const a = left.segments!
  const b = right.segments!
  const memo = new Map<string, boolean>()
  const restIsGlobstar = (segments: string[], from: number) => segments.slice(from).every((s) => s === '**')
  const visit = (i: number, j: number): boolean => {
    const key = `${i},${j}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let result: boolean
    if (i === a.length && j === b.length) {
      result = true
    } else if (i === a.length) {
      // `a` matched a prefix of `b`: overlap if `a` owns that subtree.
      result = left.ownsSubtree || restIsGlobstar(b, j)
    } else if (j === b.length) {
      result = right.ownsSubtree || restIsGlobstar(a, i)
    } else if (a[i] === '**') {
      result = visit(i + 1, j) || visit(i, j + 1)
    } else if (b[j] === '**') {
      result = visit(i, j + 1) || visit(i + 1, j)
    } else {
      result = segmentsOverlap(a[i], b[j]) && visit(i + 1, j + 1)
    }
    memo.set(key, result)
    return result
  }
  return visit(0, 0)
}

/** True if two ownership patterns could refer to a common file. */
export function patternsOverlap(left: string, right: string): boolean {
  const a = parse(left)
  const b = parse(right)
  if (!a.segments || !b.segments) return true
  return sequencesOverlap(a, b)
}

/** Task types that write to the repository and therefore need exclusive ownership. */
const WRITING_TASK_TYPES: readonly TaskType[] = ['coding', 'integration']

export interface OwnershipClaim {
  taskId: string
  taskType?: TaskType
  fileOwnership: readonly string[]
}

/**
 * Effective ownership: a writing task that declares no ownership is treated
 * as owning the whole repository (exclusive); read-only task types with no
 * ownership own nothing.
 */
export function effectiveOwnership(claim: OwnershipClaim): string[] {
  if (claim.fileOwnership.length > 0) return [...claim.fileOwnership]
  if (claim.taskType && WRITING_TASK_TYPES.includes(claim.taskType)) return ['**']
  return []
}

export interface OwnershipConflict {
  taskId: string
  otherTaskId: string
  pattern: string
  otherPattern: string
}

export function findOwnershipConflict(claim: OwnershipClaim, held: readonly OwnershipClaim[]): OwnershipConflict | null {
  const mine = effectiveOwnership(claim)
  if (mine.length === 0) return null
  for (const other of held) {
    if (other.taskId === claim.taskId) continue
    for (const otherPattern of effectiveOwnership(other)) {
      for (const pattern of mine) {
        if (patternsOverlap(pattern, otherPattern)) {
          return { taskId: claim.taskId, otherTaskId: other.taskId, pattern, otherPattern }
        }
      }
    }
  }
  return null
}
