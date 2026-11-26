import fs from 'node:fs'
import path from 'node:path'
import ignore, { type Ignore } from 'ignore'
import type {
  Project,
  ProjectContext,
  ProjectContextDiagnostics,
  ProjectContextExcerpt,
} from '../../src/shared/domain'
import { ProjectContextSchema } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import { PathGuard, PathGuardError } from '../security/path-guard'
import { DEFAULT_PLANNING_CONFIG, parsePlanningConfig, type PlanningConfig } from './planning-config'

const GITIGNORE_MAX_BYTES = 64 * 1024
const BINARY_SNIFF_BYTES = 512
const MAX_SCAN_ENTRIES_CEILING = 20_000

/**
 * Portable no-follow/open flags. Windows does not expose O_NOFOLLOW, so the
 * descriptor identity check below is the portable fallback there.
 */
const FILE_CONSTANTS = fs.constants as Record<string, number | undefined>
const NO_FOLLOW_FLAG = typeof FILE_CONSTANTS.O_NOFOLLOW === 'number' ? FILE_CONSTANTS.O_NOFOLLOW : 0
const CLOEXEC_FLAG = typeof FILE_CONSTANTS.O_CLOEXEC === 'number' ? FILE_CONSTANTS.O_CLOEXEC : 0

const EXCLUDED_DIRECTORY_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.idea',
  '.vscode',
  '.gradle',
  '.settings',
  '.cache',
  '.turbo',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.angular',
  '.nyc_output',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  'node_modules',
  'bower_components',
  'vendor',
  'third_party',
  'third-party',
  'dist',
  'dist-electron',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  'coverage',
  'logs',
  'tmp',
  'temp',
  'secrets',
  'credentials',
  '.ssh',
  '.aws',
  '.kube',
  '.docker',
  '.config',
])

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.ico',
  '.webp',
  '.avif',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.o',
  '.a',
  '.obj',
  '.lib',
  '.class',
  '.jar',
  '.war',
  '.wasm',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.sqlite',
  '.db',
  '.pdb',
  '.pyc',
  '.pyo',
  '.node',
])

const PRIVATE_KEY_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.p8',
  '.jks',
  '.keystore',
  '.asc',
  '.gpg',
  '.pgp',
  '.crt',
  '.cer',
])

const EXCLUDED_FILE_NAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
  'thumbs.db',
  '.ds_store',
])

const SENSITIVE_NAME_PATTERN =
  /(^|[-_.])(secret|secrets|credential|credentials|password|passwd|private[_-]?key|api[_-]?key|apikey|access[_-]?key|auth[_-]?token|token|tokens|session[_-]?key|encryption[_-]?key)([-_.]|$)/i

/** Catches prefixed/camelCase names without excluding neutral words such as "tokenizer". */
const SENSITIVE_CAMEL_NAME_PATTERN =
  /(?:^|[-_.]|[a-z0-9])(?:[Ss]ecrets?|[Cc]redentials?|[Pp]assword|[Pp]asswd|[Pp]rivate[_-]?[Kk]ey|[Aa]pi[_-]?[Kk]ey|[Aa]pikey|[Aa]ccess[_-]?[Kk]ey|[Aa]uth[_-]?[Tt]oken|[Tt]okens?|[Ss]ession[_-]?[Kk]ey|[Ee]ncryption[_-]?[Kk]ey)(?=[A-Z]|$|[-_.])/

const ENV_NAME_PATTERN = /^(?:\.env|env)(?:[-_.]|$)/i

const SENSITIVE_CONTENT_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /PuTTY-User-Key-File-\d+\s*:/i,
  /\bapi[_-]?key\s*[:=]\s*['"]?[A-Za-z0-9_-]{8,}/i,
  /\b(?:secret|token|password|passwd|access[_-]?key)\s*[:=]\s*['"]?[^\s'"]{6,}/i,
  /['"](?:api[_-]?key|apikey|access[_-]?key|auth[_-]?token|token|secret|password|passwd|client[_-]?secret|refresh[_-]?token)['"]\s*:\s*['"][^'"]{6,}['"]/i,
]

interface PriorityRule {
  pattern: RegExp
  score: number
  reason: string
}

const PRIORITY_RULES: PriorityRule[] = [
  { pattern: /(^|\/)readme(\.|$)/i, score: 100, reason: 'project documentation' },
  { pattern: /(^|\/)architecture(\.|$)/i, score: 96, reason: 'architecture documentation' },
  { pattern: /(^|\/)docs\//i, score: 88, reason: 'project documentation' },
  {
    pattern:
      /(^|\/)(package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|composer\.json|gemfile|deno\.json)$/i,
    score: 92,
    reason: 'package/application manifest',
  },
  {
    pattern:
      /(^|\/)(tsconfig\.json|vite\.config\.|vitest\.config\.|jest\.config\.|eslint|prettier|webpack\.config\.|next\.config\.|nuxt\.config\.|dockerfile|makefile)/i,
    score: 82,
    reason: 'main configuration file',
  },
  { pattern: /(^|\/)(src\/)?(index|main|app|server)\.[a-z0-9]+$/i, score: 74, reason: 'source entry point' },
  { pattern: /(^|\/)(src|app|lib|packages|cmd|internal)\//i, score: 45, reason: 'relevant source file' },
]

interface InternalManifestEntry {
  path: string
  extension: string
  sizeBytes: number
  depth: number
  directory: string
  score: number
  reason: string
  content: string
  contentTruncated: boolean
  selectedForExcerpt: boolean
}

export type ValidatedOpen =
  | { ok: true; descriptor: number; stat: fs.Stats }
  | { ok: false; reason: 'missing' | 'symlink' | 'outside' | 'inaccessible' | 'not-file' | 'changed' }

interface BoundedTextRead {
  content: string
  sample: Buffer
  truncated: boolean
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT'
}

function closeDescriptor(descriptor: number | undefined): void {
  if (descriptor === undefined) return
  try {
    fs.closeSync(descriptor)
  } catch {
    // The descriptor may already be closed by the runtime.
  }
}

/**
 * Validates immediately before opening and verifies the opened descriptor's
 * identity. O_NOFOLLOW is used where available; on platforms without it (notably
 * Windows) the lstat/realpath/fstat checks narrow but do not eliminate the
 * local TOCTOU window. Keeping the descriptor for the read avoids reopening the
 * same path later.
 */
export function openValidatedFile(guard: PathGuard, candidate: string): ValidatedOpen {
  let preStat: fs.Stats
  try {
    preStat = fs.lstatSync(candidate)
  } catch (error) {
    return { ok: false, reason: isMissing(error) ? 'missing' : 'inaccessible' }
  }
  if (preStat.isSymbolicLink()) return { ok: false, reason: 'symlink' }

  let resolved: string
  try {
    resolved = guard.resolve(candidate)
  } catch (error) {
    if (error instanceof PathGuardError && error.code === 'PATH_NOT_FOUND') {
      return { ok: false, reason: 'missing' }
    }
    return { ok: false, reason: 'outside' }
  }

  let resolvedStat: fs.Stats
  try {
    resolvedStat = fs.lstatSync(resolved)
  } catch (error) {
    return { ok: false, reason: isMissing(error) ? 'missing' : 'inaccessible' }
  }
  if (resolvedStat.isSymbolicLink()) return { ok: false, reason: 'symlink' }
  if (!resolvedStat.isFile()) return { ok: false, reason: 'not-file' }

  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(resolved, fs.constants.O_RDONLY | NO_FOLLOW_FLAG | CLOEXEC_FLAG)
  } catch (error) {
    if (errorCode(error) === 'ELOOP') return { ok: false, reason: 'symlink' }
    return { ok: false, reason: isMissing(error) ? 'missing' : 'inaccessible' }
  }
  if (descriptor === undefined) return { ok: false, reason: 'inaccessible' }

  let handedOff = false
  try {
    const openedStat = fs.fstatSync(descriptor)
    if (!openedStat.isFile()) return { ok: false, reason: 'not-file' }
    if (openedStat.dev !== resolvedStat.dev || openedStat.ino !== resolvedStat.ino) {
      return { ok: false, reason: 'changed' }
    }
    handedOff = true
    return { ok: true, descriptor, stat: openedStat }
  } catch {
    return { ok: false, reason: 'inaccessible' }
  } finally {
    if (!handedOff) closeDescriptor(descriptor)
  }
}

function decodeBounded(buffer: Buffer, maxBytes: number): string {
  let content = buffer.toString('utf8')
  while (Buffer.byteLength(content, 'utf8') > maxBytes) {
    content = content.slice(0, -1)
  }
  return content
}

function readTextFromDescriptor(descriptor: number, maxBytes: number): BoundedTextRead {
  const buffer = Buffer.alloc(maxBytes + 1)
  const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0)
  const used = buffer.subarray(0, Math.min(bytesRead, maxBytes))
  return {
    content: decodeBounded(used, maxBytes),
    sample: used.subarray(0, Math.min(BINARY_SNIFF_BYTES, used.length)),
    truncated: bytesRead > maxBytes,
  }
}

function truncateTextToBytes(content: string, maxBytes: number): { content: string; truncated: boolean } {
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return { content, truncated: false }
  let truncatedContent = content
  while (Buffer.byteLength(truncatedContent, 'utf8') > maxBytes) {
    truncatedContent = truncatedContent.slice(0, -1)
  }
  return { content: truncatedContent, truncated: true }
}

function isBinarySample(sample: Buffer): boolean {
  if (sample.includes(0)) return true
  let controlBytes = 0
  for (const byte of sample) {
    if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) controlBytes += 1
  }
  return controlBytes > Math.max(1, sample.length * 0.1)
}

/**
 * Reads at most `limit` entries. When more exist, the entire directory is
 * reported as truncated and no arbitrary filesystem-order-dependent subset is
 * emitted. This keeps capped output deterministic across platforms.
 */
export function readBoundedDirectory(
  directory: string,
  limit: number
): { entries: fs.Dirent[]; truncated: boolean } | null {
  let handle: fs.Dir | undefined
  try {
    handle = fs.opendirSync(directory)
    const entries: fs.Dirent[] = []
    for (let index = 0; index < limit; index += 1) {
      const entry = handle.readSync()
      if (!entry) break
      entries.push(entry)
    }
    const truncated = entries.length === limit && handle.readSync() !== null
    return { entries: truncated ? [] : entries, truncated }
  } catch {
    return null
  } finally {
    try {
      handle?.closeSync()
    } catch {
      // The directory handle may already be closed by the runtime.
    }
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function compareDirents(a: fs.Dirent, b: fs.Dirent): number {
  const lowerA = a.name.toLowerCase()
  const lowerB = b.name.toLowerCase()
  return compareStrings(lowerA, lowerB) || compareStrings(a.name, b.name)
}

function toPosix(relativePath: string): string {
  return relativePath.replace(/\\/g, '/')
}

function looksSensitiveFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (ENV_NAME_PATTERN.test(name)) return true
  if (PRIVATE_KEY_EXTENSIONS.has(path.extname(lower))) return true
  return SENSITIVE_NAME_PATTERN.test(lower) || SENSITIVE_CAMEL_NAME_PATTERN.test(name)
}

function isExcludedFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith('.') && lower !== '.gitignore') return true
  if (EXCLUDED_FILE_NAMES.has(lower)) return true
  if (lower.endsWith('.log') || lower.endsWith('.tmp') || lower.endsWith('.bak')) return true
  if (lower.endsWith('.min.js') || lower.endsWith('.min.css') || lower.endsWith('.map')) return true
  if (lower.includes('.generated.') || lower.endsWith('.generated')) return true
  if (lower.includes('_pb2.') || lower.endsWith('.pb.go') || lower.endsWith('.g.cs')) return true
  return false
}

function looksSensitiveContent(content: string): boolean {
  return SENSITIVE_CONTENT_PATTERNS.some((pattern) => pattern.test(content))
}

function priorityFor(relativePath: string): { score: number; reason: string } {
  for (const rule of PRIORITY_RULES) {
    if (rule.pattern.test(relativePath)) return { score: rule.score, reason: rule.reason }
  }
  return { score: 1, reason: 'relevant project file' }
}

/** Removes URL credentials and query/fragment tokens while preserving host/repo identity. */
function sanitizeRepoRemote(remote: string | null): string | null {
  if (remote === null) return null
  const value = remote.trim()
  if (!value) return null

  let parsed: URL | null = null
  try {
    parsed = new URL(value)
  } catch {
    parsed = null
  }

  if (parsed && ['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) {
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  }

  // A malformed URL must never fall through to SCP-style parsing: doing so can
  // preserve embedded credentials from strings such as "https://user:pass@".
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null

  // Query/fragment suffixes are credential-bearing in pasted remotes. Strip them
  // before SCP-style parsing so tokens cannot survive the fallback path.
  const scpCandidate = value.split(/[?#]/, 1)[0]
  const scpStyle = /^(?:[^@/\s]+@)?([^:/\s]+):([^\s]+)$/.exec(scpCandidate)
  if (!scpStyle) return null
  // A leftover '@' in the host means the regex backtracked over a malformed
  // userinfo prefix; reject rather than emit a malformed remote identity.
  if (scpStyle[1].includes('@')) return null
  return `${scpStyle[1]}:${scpStyle[2]}`
}

function createDiagnostics(): ProjectContextDiagnostics {
  return {
    gitignoreLoaded: false,
    gitignoreInvalid: false,
    gitignoreTruncated: false,
    ignoredByGitignore: 0,
    excludedByName: 0,
    excludedAsBinary: 0,
    excludedAsSecret: 0,
    excludedAsLarge: 0,
    symlinksSkipped: 0,
    inaccessiblePaths: [],
    traversalTruncated: false,
    depthLimited: false,
  }
}

/**
 * Collects a bounded, deterministic view of a trusted project for a future
 * planner. File contents are untrusted data: they are copied into excerpts as
 * strings and never interpreted, executed, or followed as instructions.
 */
export class ProjectContextBuilder {
  private readonly config: PlanningConfig

  constructor(
    private readonly repositories: Repositories,
    config: PlanningConfig = DEFAULT_PLANNING_CONFIG
  ) {
    this.config = parsePlanningConfig(config)
  }

  build(projectId: string): ProjectContext {
    const { project, root, guard } = this.resolveTrustedRoot(projectId)
    const diagnostics = createDiagnostics()
    const matcher = this.loadGitignore(root, guard, diagnostics)
    const manifest = this.collectManifest(root, guard, matcher, diagnostics)
    const selection = this.selectExcerpts(manifest)

    manifest.sort((a, b) => compareStrings(a.path, b.path) || a.depth - b.depth)
    diagnostics.inaccessiblePaths = [...new Set(diagnostics.inaccessiblePaths)].sort(compareStrings)

    return ProjectContextSchema.parse({
      projectId: project.id,
      projectName: project.name,
      repoRemote: sanitizeRepoRemote(project.repoRemote),
      defaultBranch: project.defaultBranch,
      root: '.',
      manifest: manifest.map((entry) => ({
        path: entry.path,
        extension: entry.extension,
        sizeBytes: entry.sizeBytes,
        depth: entry.depth,
        directory: entry.directory,
        selectedForExcerpt: entry.selectedForExcerpt,
      })),
      excerpts: selection.excerpts,
      diagnostics,
      bounds: {
        maxDepth: this.config.maxContextDepth,
        maxFiles: this.config.maxContextFiles,
        maxExcerptFiles: this.config.maxContextExcerptFiles,
        maxExcerptBytes: this.config.maxContextExcerptBytes,
        maxTotalBytes: this.config.maxContextTotalBytes,
        usedBytes: selection.usedBytes,
        totalTruncated: selection.totalTruncated,
      },
    })
  }

  private resolveTrustedRoot(projectId: string): { project: Project; root: string; guard: PathGuard } {
    if (typeof projectId !== 'string' || projectId.trim().length === 0) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'A projectId is required.')
    }
    const project = this.repositories.projects.getById(projectId)
    if (!project) {
      throw new ForgeErrorImpl('NOT_FOUND', `Project "${projectId}" does not exist.`, { projectId })
    }

    try {
      const guard = new PathGuard(project.path)
      return { project, root: guard.resolve(project.path), guard }
    } catch (error) {
      if (error instanceof PathGuardError) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Project root is not a safe directory.', {
          projectId,
          reason: error.code,
        })
      }
      throw error
    }
  }

  /**
   * Root-only by design for M5.2-C: nested .gitignore files, global Git ignore
   * files, and .git/info/exclude are not processed.
   */
  private loadGitignore(root: string, guard: PathGuard, diagnostics: ProjectContextDiagnostics): Ignore {
    const matcher = ignore()
    const relativePath = '.gitignore'
    const opened = openValidatedFile(guard, path.join(root, relativePath))

    if (!opened.ok) {
      if (opened.reason === 'missing') return matcher
      if (opened.reason === 'symlink') diagnostics.symlinksSkipped += 1
      diagnostics.gitignoreInvalid = true
      diagnostics.inaccessiblePaths.push(relativePath)
      return matcher
    }

    try {
      const read = readTextFromDescriptor(opened.descriptor, GITIGNORE_MAX_BYTES)
      if (read.truncated) diagnostics.gitignoreTruncated = true
      try {
        matcher.add(read.content)
        diagnostics.gitignoreLoaded = true
      } catch {
        diagnostics.gitignoreInvalid = true
        matcher.add([])
      }
    } catch {
      diagnostics.gitignoreInvalid = true
      diagnostics.inaccessiblePaths.push(relativePath)
    } finally {
      closeDescriptor(opened.descriptor)
    }
    return matcher
  }

  private collectManifest(
    root: string,
    guard: PathGuard,
    matcher: Ignore,
    diagnostics: ProjectContextDiagnostics
  ): InternalManifestEntry[] {
    const entries: InternalManifestEntry[] = []
    const maxScanEntries = Math.min(this.config.maxContextFiles * 4, MAX_SCAN_ENTRIES_CEILING)
    let scanned = 0

    const walk = (directory: string, relativeDirectory: string, depth: number): void => {
      if (entries.length >= this.config.maxContextFiles || scanned >= maxScanEntries) {
        diagnostics.traversalTruncated = true
        return
      }

      const remainingScan = maxScanEntries - scanned
      const directoryRead = readBoundedDirectory(directory, remainingScan)
      if (!directoryRead) {
        diagnostics.inaccessiblePaths.push(relativeDirectory || '.')
        return
      }
      if (directoryRead.truncated) {
        diagnostics.traversalTruncated = true
        return
      }

      const children = directoryRead.entries
      children.sort(compareDirents)

      for (const child of children) {
        if (entries.length >= this.config.maxContextFiles || scanned >= maxScanEntries) {
          diagnostics.traversalTruncated = true
          return
        }
        if (child.name === '.' || child.name === '..' || /[\\/]/.test(child.name)) {
          diagnostics.excludedByName += 1
          continue
        }

        const relativePath = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name
        const candidate = path.join(directory, child.name)
        scanned += 1

        let stat: fs.Stats
        try {
          stat = fs.lstatSync(candidate)
        } catch {
          diagnostics.inaccessiblePaths.push(relativePath)
          continue
        }
        if (stat.isSymbolicLink()) {
          diagnostics.symlinksSkipped += 1
          continue
        }

        let resolved: string
        try {
          resolved = guard.resolve(candidate)
          stat = fs.lstatSync(resolved)
        } catch {
          diagnostics.inaccessiblePaths.push(relativePath)
          continue
        }

        if (stat.isDirectory()) {
          if (EXCLUDED_DIRECTORY_NAMES.has(child.name.toLowerCase()) || child.name.startsWith('.')) continue
          if (matcher.ignores(`${toPosix(relativePath)}/`)) {
            diagnostics.ignoredByGitignore += 1
            continue
          }
          if (depth >= this.config.maxContextDepth) {
            diagnostics.depthLimited = true
            continue
          }
          try {
            const beforeOpen = fs.lstatSync(resolved)
            if (!beforeOpen.isDirectory() || beforeOpen.isSymbolicLink()) {
              diagnostics.inaccessiblePaths.push(relativePath)
              continue
            }
          } catch {
            diagnostics.inaccessiblePaths.push(relativePath)
            continue
          }
          walk(resolved, relativePath, depth + 1)
          continue
        }

        if (!stat.isFile()) continue
        if (matcher.ignores(toPosix(relativePath))) {
          diagnostics.ignoredByGitignore += 1
          continue
        }
        if (looksSensitiveFileName(child.name)) {
          diagnostics.excludedAsSecret += 1
          continue
        }
        if (isExcludedFileName(child.name)) {
          diagnostics.excludedByName += 1
          continue
        }
        const extension = path.extname(child.name).toLowerCase()
        if (BINARY_EXTENSIONS.has(extension)) {
          diagnostics.excludedAsBinary += 1
          continue
        }
        if (stat.size > this.config.maxContextTotalBytes) {
          diagnostics.excludedAsLarge += 1
          continue
        }

        const opened = openValidatedFile(guard, candidate)
        if (!opened.ok) {
          if (opened.reason === 'symlink') diagnostics.symlinksSkipped += 1
          else diagnostics.inaccessiblePaths.push(relativePath)
          continue
        }

        let content = ''
        let contentTruncated = false
        try {
          if (opened.stat.size > this.config.maxContextTotalBytes) {
            diagnostics.excludedAsLarge += 1
            continue
          }
          const read = readTextFromDescriptor(
            opened.descriptor,
            Math.min(this.config.maxContextExcerptBytes, opened.stat.size)
          )
          content = read.content
          contentTruncated = read.truncated
          if (isBinarySample(read.sample)) {
            diagnostics.excludedAsBinary += 1
            continue
          }
          if (looksSensitiveContent(content)) {
            diagnostics.excludedAsSecret += 1
            continue
          }
        } catch {
          diagnostics.inaccessiblePaths.push(relativePath)
          continue
        } finally {
          closeDescriptor(opened.descriptor)
        }

        const priority = priorityFor(toPosix(relativePath))
        entries.push({
          path: relativePath,
          extension,
          sizeBytes: opened.stat.size,
          depth,
          directory: relativeDirectory,
          score: priority.score,
          reason: priority.reason,
          content,
          contentTruncated,
          selectedForExcerpt: false,
        })
      }
    }

    walk(root, '', 1)
    return entries
  }

  private selectExcerpts(entries: InternalManifestEntry[]): {
    excerpts: ProjectContextExcerpt[]
    usedBytes: number
    totalTruncated: boolean
  } {
    const candidates = [...entries].sort(
      (a, b) =>
        b.score - a.score ||
        a.depth - b.depth ||
        a.sizeBytes - b.sizeBytes ||
        compareStrings(a.path, b.path)
    )
    const excerpts: ProjectContextExcerpt[] = []
    let usedBytes = 0
    let totalTruncated = false

    for (const entry of candidates) {
      if (excerpts.length >= this.config.maxContextExcerptFiles) {
        totalTruncated = true
        break
      }
      const remaining = this.config.maxContextTotalBytes - usedBytes
      if (remaining <= 0) {
        totalTruncated = true
        break
      }
      const excerptTruncated = remaining < this.config.maxContextExcerptBytes
      if (excerptTruncated) totalTruncated = true

      const clipped = truncateTextToBytes(entry.content, Math.min(this.config.maxContextExcerptBytes, remaining))
      const bytes = Buffer.byteLength(clipped.content, 'utf8')
      excerpts.push({
        path: entry.path,
        reason: entry.reason,
        content: clipped.content,
        bytes,
        truncated: clipped.truncated || entry.contentTruncated || excerptTruncated,
        untrusted: true,
      })
      usedBytes += bytes
      entry.selectedForExcerpt = true
    }

    return { excerpts, usedBytes, totalTruncated }
  }
}
