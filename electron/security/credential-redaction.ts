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

const REDACTED = '***REDACTED***'
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|$)/g
const PRIVATE_KEY_START = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/
const PRIVATE_KEY_END = /-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/
const PLAIN_CREDENTIALS = [
  /(?:sk-|AIza|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{8,}/g,
  /(?:bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  ...SECRET_RULES.filter((rule) => rule.id !== 'private_key').map((rule) => new RegExp(rule.pattern.source, rule.pattern.flags + 'g')),
]
const NAMED_CREDENTIALS = /((?:^|[^A-Za-z0-9_-])["']?(?:[A-Za-z0-9]+[_-])*(?:api[_.-]?key|access[_-]?key(?:[_-]?id)?|token|secret|password|passwd)["']?\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^"'\s,}]{4,})/gi
const PENDING_ASSIGNMENT = /(?:api[_.-]?key|access[_-]?key(?:[_-]?id)?|token|secret|password|passwd)["']?\s*[:=]\s*["']?$/i

export function redactCredentialText(value: string): string {
  let redacted = value.replace(PRIVATE_KEY_BLOCK, REDACTED)
  for (const pattern of PLAIN_CREDENTIALS) redacted = redacted.replace(pattern, REDACTED)
  return redacted.replace(NAMED_CREDENTIALS, (_match, prefix: string) => prefix + REDACTED)
}

const SENSITIVE_FLAG = /^(--?[\w.-]*(?:api[_.-]?key|access[_.-]?key|token|secret|password|passwd|auth(?:orization)?|credentials|private[_.-]?key))(?:(=|:)(.*))?$/i

/** Produces display-only argv while the original remains the execution and approval input. */
export function redactCommandParts(executable: string, args: readonly string[]): { executable: string; args: string[] } {
  let sensitiveValue = false
  return {
    executable: redactCredentialText(executable),
    args: args.map((arg) => {
      if (sensitiveValue) {
        sensitiveValue = false
        return REDACTED
      }
      const flag = SENSITIVE_FLAG.exec(arg)
      if (!flag) return redactCredentialText(arg)
      if (flag[2]) return flag[1] + flag[2] + REDACTED
      sensitiveValue = true
      return flag[1]
    }),
  }
}

const MAX_LINE_CHARS = 64 * 1024
const TERMINAL_CODES = new RegExp(String.fromCharCode(27) + '\\[[0-?]*[ -/]*[@-~]', 'g')

/** Delays incomplete lines so chunk boundaries never expose partial credentials. */
export class ProcessOutputRedactor {
  private tail = ''
  private droppingLine = false
  private privateKey = false
  private pendingAssignment = false

  push(text: string): string {
    const lines = text.split('\n')
    const safe: string[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const complete = index < lines.length - 1
      const part = lines[index]
      if (!this.droppingLine && this.tail.length + part.length <= MAX_LINE_CHARS) {
        this.tail += part
      } else if (!this.droppingLine) {
        // Overflow cannot be inspected reliably. Discard the record and
        // suppress subsequent output until a private key end marker, if any.
        this.droppingLine = true
        this.privateKey = true
        this.tail = ''
        safe.push('[oversized output withheld]')
      }
      if (!complete) continue
      safe.push(this.finishLine(), '\n')
    }
    return safe.join('')
  }

  end(): string {
    return this.finishLine()
  }

  private finishLine(): string {
    const line = this.tail
    this.tail = ''
    if (this.droppingLine) {
      this.droppingLine = false
      return ''
    }
    // Strip terminal escape sequences before matching credentials.
    const visible = line.replace(TERMINAL_CODES, '')
    const wasInPrivateKey = this.privateKey
    const startsPrivateKey = PRIVATE_KEY_START.test(visible)
    const endsPrivateKey = PRIVATE_KEY_END.test(visible)
    if (wasInPrivateKey || startsPrivateKey) {
      this.privateKey = !endsPrivateKey
      this.pendingAssignment = false
      return wasInPrivateKey ? REDACTED : redactCredentialText(visible)
    }
    const pending = this.pendingAssignment
    this.pendingAssignment = PENDING_ASSIGNMENT.test(visible) || (pending && visible.trim() === '')
    if (pending && visible.trim() !== '') return REDACTED
    return redactCredentialText(visible)
  }
}
