import { isNonRegularChange, type DiffFile } from './diff-facts'

/**
 * Static security checks over the ACTUAL change (pure).
 *
 * - Secrets: (1) every ADDED line of the `--text` diff (parsed with real
 *   header/hunk state, so content such as `++ key` is still an added line),
 *   and (2) the FULL content of every added/modified blob at head, read from
 *   git as bytes (latin1) so binary files and attribute tricks (`-diff`,
 *   `binary`) cannot hide anything. Blob scanning is independent of diff text.
 * - A blob too large to scan is `hold` (never passes; a human must decide).
 * - `.env` files added/modified are a failure (examples/templates excepted).
 * - Symlinks / gitlinks (non-regular modes) are a failure (no allow-list yet).
 * - Large binary additions are flagged (warning).
 * Findings never contain the secret itself: only rule, file, line and a
 * redacted preview.
 */

export interface SecretRule {
  id: string
  description: string
  pattern: RegExp
}

export const SECRET_RULES: readonly SecretRule[] = [
  {
    id: 'private_key',
    description: 'PEM private key block',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/,
  },
  { id: 'aws_access_key_id', description: 'AWS access key id', pattern: /(?<![0-9A-Z])(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[0-9A-Z]{16}(?![0-9A-Z])/ },
  {
    id: 'aws_secret_access_key',
    description: 'AWS secret access key assignment',
    pattern: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/i,
  },
  { id: 'github_token', description: 'GitHub token', pattern: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})/ },
  { id: 'anthropic_key', description: 'Anthropic API key', pattern: /(?<![A-Za-z0-9_-])sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/ },
  { id: 'anthropic_key_generic', description: 'Anthropic API key', pattern: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{24,}/ },
  {
    id: 'openai_key',
    description: 'OpenAI API key',
    // sk-..., sk-proj-..., sk-svcacct-..., sk-admin-... (sk-ant- is Anthropic, matched above)
    pattern: /(?<![A-Za-z0-9_-])sk-(?!ant-)(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9_-])sk-(?!ant-)(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{40,}|(?<![A-Za-z0-9_-])sk-[A-Za-z0-9]{48}(?![A-Za-z0-9])/,
  },
  { id: 'slack_token', description: 'Slack token', pattern: /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: 'google_api_key', description: 'Google API key', pattern: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
]

export const LARGE_BINARY_BYTES = 1024 * 1024
/** Blobs larger than this cannot be scanned and are held for a human. */
export const MAX_SCANNABLE_BLOB_BYTES = 2 * 1024 * 1024

export type StaticFindingKind = 'secret' | 'env_file' | 'large_binary' | 'unscannable' | 'non_regular_file'

export interface StaticFinding {
  kind: StaticFindingKind
  /** failure => attempt fails; hold => never passes, task held for a human; warning => recorded only. */
  severity: 'failure' | 'hold' | 'warning'
  file: string
  line: number | null
  rule: string
  /** Redacted preview; never the secret. */
  preview: string
}

export interface StaticCheckResult {
  /** No failure and no hold. */
  ok: boolean
  /** At least one finding requires a human (and nothing failed outright). */
  hold: boolean
  findings: StaticFinding[]
}

/** Content of one added/modified blob at head (`content` null => too large / unreadable). */
export interface BlobContent {
  size: number
  content: string | null
}

function redactLine(line: string, match: RegExpExecArray): string {
  const start = match.index
  const secret = match[0]
  const printable = (value: string) => value.replace(/[^\x20-\x7e]/g, '.')
  const shown = secret.slice(0, Math.min(4, secret.length))
  const before = line.slice(Math.max(0, start - 20), start)
  const after = line.slice(start + secret.length, start + secret.length + 20)
  return printable(`${before}${shown}[REDACTED ${secret.length} chars]${after}`).slice(0, 200)
}

/** True for `.env`, `.env.local`, `prod.env`... but not `.env.example` / `.env.sample` / `.env.template`. */
export function isEnvFile(filePath: string): boolean {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? ''
  const lower = base.toLowerCase()
  if (/\.(example|sample|template|dist|defaults?)$/.test(lower)) return false
  return lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env')
}

function firstSecret(content: string): { rule: SecretRule; match: RegExpExecArray } | null {
  for (const rule of SECRET_RULES) {
    const match = rule.pattern.exec(content)
    if (match) return { rule, match }
  }
  return null
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * Scans added lines of a unified diff for secret shapes. Header lines
 * (`diff --git`, `---`, `+++`, `index`, mode lines) are only recognised
 * OUTSIDE a hunk; inside a hunk the remaining old/new line counts from the
 * `@@` header decide, so an added line whose content starts with `++ ` is an
 * added line, not a file header. Line numbers refer to the new file.
 */
export function scanAddedLines(unifiedDiff: string): StaticFinding[] {
  const findings: StaticFinding[] = []
  let file: string | null = null
  let oldRemaining = 0
  let newRemaining = 0
  let newLine = 0
  for (const rawLine of unifiedDiff.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const inHunk = oldRemaining > 0 || newRemaining > 0
    if (!inHunk) {
      if (line.startsWith('diff --git ')) {
        file = null
        continue
      }
      if (line.startsWith('+++ ')) {
        const target = line.slice(4)
        file = target === '/dev/null' ? null : target.replace(/^b\//, '')
        continue
      }
      const hunk = HUNK.exec(line)
      if (hunk) {
        oldRemaining = hunk[1] === undefined ? 1 : Number.parseInt(hunk[1], 10)
        newLine = Number.parseInt(hunk[2], 10)
        newRemaining = hunk[3] === undefined ? 1 : Number.parseInt(hunk[3], 10)
      }
      continue
    }
    if (line.startsWith('\\')) continue // "\ No newline at end of file"
    const marker = line.charAt(0)
    if (marker === '+') {
      const content = line.slice(1)
      const found = firstSecret(content)
      if (found) findings.push({ kind: 'secret', severity: 'failure', file: file ?? '(unknown)', line: newLine, rule: found.rule.id, preview: redactLine(content, found.match) })
      newLine += 1
      newRemaining -= 1
    } else if (marker === '-') {
      oldRemaining -= 1
    } else {
      // context line (' ' or an empty line produced by a stripped trailing space)
      newLine += 1
      newRemaining -= 1
      oldRemaining -= 1
    }
    if (oldRemaining < 0) oldRemaining = 0
    if (newRemaining < 0) newRemaining = 0
  }
  return findings
}

function swapBytes(bytes: Buffer): Buffer {
  const swapped = Buffer.alloc(bytes.length - (bytes.length % 2))
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    swapped[index] = bytes[index + 1]
    swapped[index + 1] = bytes[index]
  }
  return swapped
}

/**
 * Text views of a blob to scan (N5): always the raw bytes as latin1, plus a
 * UTF-16 LE/BE decoding when the blob has a UTF-16 BOM or the typical
 * alternating-NUL byte pattern (so `A\0K\0I\0A\0...` cannot hide a key).
 */
export function decodeForScan(content: string): string[] {
  const views = [content]
  const bytes = Buffer.from(content, 'latin1')
  if (bytes.length < 4) return views
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return [...views, bytes.subarray(2).toString('utf16le')]
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return [...views, swapBytes(bytes.subarray(2)).toString('utf16le')]
  const sample = bytes.subarray(0, 8192)
  let nulEven = 0
  let nulOdd = 0
  for (let index = 0; index < sample.length; index += 1) {
    if (sample[index] === 0) {
      if (index % 2 === 0) nulEven += 1
      else nulOdd += 1
    }
  }
  const half = sample.length / 2
  if (nulOdd / half > 0.3 && nulEven / half < 0.05) views.push(bytes.toString('utf16le'))
  else if (nulEven / half > 0.3 && nulOdd / half < 0.05) views.push(swapBytes(bytes).toString('utf16le'))
  return views
}

/** Compressed / archive containers cannot be pattern-scanned (N5): detected by magic bytes. */
export function archiveKind(content: string): string | null {
  const head = content.slice(0, 16)
  if (['PK\x03\x04', 'PK\x05\x06', 'PK\x07\x08'].some((magic) => head.startsWith(magic))) return 'zip'
  if (head.startsWith('\x1f\x8b')) return 'gzip'
  if (head.startsWith('7z\xbc\xaf\x27\x1c')) return '7z'
  if (head.startsWith('Rar!\x1a\x07')) return 'rar'
  if (/^BZh[1-9]1AY&SY/.test(head)) return 'bzip2'
  if (head.startsWith('\xfd7zXZ\x00')) return 'xz'
  if (head.startsWith('\x28\xb5\x2f\xfd')) return 'zstd'
  if (content.length >= 262 && content.slice(257, 262) === 'ustar') return 'tar'
  return null
}

/** Scans the full content of one blob (latin1 bytes, plus UTF-16 decodings). */
export function scanContent(file: string, content: string): StaticFinding[] {
  const findings: StaticFinding[] = []
  const seen = new Set<string>()
  for (const view of decodeForScan(content)) {
    const lines = view.split(/\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const found = firstSecret(lines[index])
      if (!found || seen.has(`${index}|${found.rule.id}`)) continue
      seen.add(`${index}|${found.rule.id}`)
      findings.push({ kind: 'secret', severity: 'failure', file, line: index + 1, rule: found.rule.id, preview: redactLine(lines[index], found.match) })
    }
  }
  return findings
}

export interface StaticCheckInput {
  /** `--text` unified diff (scanned for added lines). */
  scanText: string
  files: readonly DiffFile[]
  /** Content of every added/modified regular blob at head, keyed by path. */
  blobs: ReadonlyMap<string, BlobContent>
}

export function runStaticChecks(input: StaticCheckInput): StaticCheckResult {
  const findings: StaticFinding[] = []
  const seen = new Set<string>()
  const add = (finding: StaticFinding) => {
    const key = `${finding.kind}|${finding.file}|${finding.line}|${finding.rule}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push(finding)
  }
  for (const finding of scanAddedLines(input.scanText)) add(finding)
  for (const file of input.files) {
    if (file.status === 'D') continue
    if (isNonRegularChange(file)) {
      add({ kind: 'non_regular_file', severity: 'failure', file: file.path, line: null, rule: `mode_${file.newMode}`, preview: file.newMode === '120000' ? 'symbolic link' : file.newMode === '160000' ? 'gitlink (submodule)' : `mode ${file.newMode}` })
      continue
    }
    if (isEnvFile(file.path)) add({ kind: 'env_file', severity: 'failure', file: file.path, line: null, rule: 'env_file', preview: 'environment file committed' })
    const blob = input.blobs.get(file.path)
    if (!blob || blob.content === null) {
      add({
        kind: 'unscannable',
        severity: 'hold',
        file: file.path,
        line: null,
        rule: 'unscannable_content',
        preview: blob ? `blob of ${blob.size} bytes exceeds the ${MAX_SCANNABLE_BLOB_BYTES}-byte scan limit` : 'blob content could not be read',
      })
      continue
    }
    const archive = archiveKind(blob.content)
    if (archive) {
      add({ kind: 'unscannable', severity: 'hold', file: file.path, line: null, rule: 'unscannable_content', preview: `${archive} archive cannot be scanned for secrets` })
      continue
    }
    for (const finding of scanContent(file.path, blob.content)) add(finding)
    if (file.binary && blob.size > LARGE_BINARY_BYTES) {
      add({ kind: 'large_binary', severity: 'warning', file: file.path, line: null, rule: 'large_binary', preview: `binary file of ${blob.size} bytes` })
    }
  }
  const failed = findings.some((finding) => finding.severity === 'failure')
  const hold = !failed && findings.some((finding) => finding.severity === 'hold')
  return { ok: !failed && !hold, hold, findings }
}
