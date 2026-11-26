import type { DiffFile } from './diff-facts'

/**
 * Static security checks over the ACTUAL diff (pure).
 * - Secrets: only ADDED lines are scanned (a removal of a leaked key is good).
 * - `.env` files added/modified are a failure (examples/templates excepted).
 * - Large binary additions are flagged (warning, not a failure).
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
  { id: 'aws_access_key_id', description: 'AWS access key id', pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[0-9A-Z]{16}\b/ },
  {
    id: 'aws_secret_access_key',
    description: 'AWS secret access key assignment',
    pattern: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}\b/i,
  },
  { id: 'github_token', description: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/ },
  { id: 'anthropic_key', description: 'Anthropic API key', pattern: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/ },
  { id: 'anthropic_key_generic', description: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{24,}/ },
  {
    id: 'openai_key',
    description: 'OpenAI API key',
    // sk-..., sk-proj-..., sk-svcacct-..., sk-admin-... (sk-ant- is Anthropic, matched above)
    pattern: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}|\bsk-(?!ant-)(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{40,}|\bsk-[A-Za-z0-9]{48}\b/,
  },
  { id: 'slack_token', description: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: 'google_api_key', description: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
]

export const LARGE_BINARY_BYTES = 1024 * 1024

export type StaticFindingKind = 'secret' | 'env_file' | 'large_binary'

export interface StaticFinding {
  kind: StaticFindingKind
  severity: 'failure' | 'warning'
  file: string
  line: number | null
  rule: string
  /** Redacted preview; never the secret. */
  preview: string
}

export interface StaticCheckResult {
  ok: boolean
  findings: StaticFinding[]
}

function redactLine(line: string, match: RegExpExecArray): string {
  const start = match.index
  const secret = match[0]
  const shown = secret.slice(0, Math.min(4, secret.length))
  const before = line.slice(Math.max(0, start - 20), start)
  const after = line.slice(start + secret.length, start + secret.length + 20)
  return `${before}${shown}[REDACTED ${secret.length} chars]${after}`.slice(0, 200)
}

/** True for `.env`, `.env.local`, `prod.env`... but not `.env.example` / `.env.sample` / `.env.template`. */
export function isEnvFile(filePath: string): boolean {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? ''
  const lower = base.toLowerCase()
  if (/\.(example|sample|template|dist|defaults?)$/.test(lower)) return false
  return lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env')
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/**
 * Scans added lines of a unified diff for secret shapes. Line numbers refer
 * to the new file.
 */
export function scanAddedLines(unifiedDiff: string): StaticFinding[] {
  const findings: StaticFinding[] = []
  let file: string | null = null
  let newLine = 0
  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = null
      continue
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).replace(/\r$/, '')
      file = target === '/dev/null' ? null : target.replace(/^b\//, '')
      continue
    }
    if (line.startsWith('--- ')) continue
    const hunk = HUNK.exec(line)
    if (hunk) {
      newLine = Number.parseInt(hunk[1], 10)
      continue
    }
    if (line.startsWith('+')) {
      const content = line.slice(1)
      for (const rule of SECRET_RULES) {
        const match = rule.pattern.exec(content)
        if (match) {
          findings.push({ kind: 'secret', severity: 'failure', file: file ?? '(unknown)', line: newLine, rule: rule.id, preview: redactLine(content, match) })
          break
        }
      }
      newLine += 1
    } else if (line.startsWith(' ')) {
      newLine += 1
    }
  }
  return findings
}

export function runStaticChecks(
  unifiedDiff: string,
  files: readonly DiffFile[],
  binarySizes: ReadonlyMap<string, number>
): StaticCheckResult {
  const findings = scanAddedLines(unifiedDiff)
  for (const file of files) {
    if (file.status === 'D') continue
    if (isEnvFile(file.path)) {
      findings.push({ kind: 'env_file', severity: 'failure', file: file.path, line: null, rule: 'env_file', preview: 'environment file committed' })
    }
    const size = binarySizes.get(file.path)
    if (file.binary && size !== undefined && size > LARGE_BINARY_BYTES) {
      findings.push({
        kind: 'large_binary',
        severity: 'warning',
        file: file.path,
        line: null,
        rule: 'large_binary',
        preview: `binary file of ${size} bytes`,
      })
    }
  }
  return { ok: !findings.some((finding) => finding.severity === 'failure'), findings }
}
