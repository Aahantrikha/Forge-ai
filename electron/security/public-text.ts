import { redactCredentialText } from './credential-redaction'

const QUOTED_PATH = /(["'])(?:[A-Za-z]:[\\/]|\\\\|\/)[^"'\r\n]*\1/g
const WINDOWS_PATH = /[A-Za-z]:[\\/][^\s'"`,;)]*/g
const UNC_PATH = /\\\\[^\s'"`,;)]+/g
const POSIX_PATH = /(^|[\s'"`(])\/(?:[^\s'"`,;)/]+\/)+[^\s'"`,;)]*/g

export function scrubText(value: string, max: number, privatePaths: readonly string[] = []): string {
  const withoutPrivatePaths = privatePaths.filter(Boolean).reduce((text, root) => {
    const normalized = root.replace(/\\/g, '/')
    const escaped = root.replace(/\\/g, '\\\\')
    return [root, normalized, escaped].reduce((value, item) => value.split(item).join('<path>'), text)
  }, value)
  const redacted = redactCredentialText(withoutPrivatePaths)
    .replace(QUOTED_PATH, (_match, quote: string) => quote + '<path>' + quote)
    .replace(UNC_PATH, '<path>')
    .replace(WINDOWS_PATH, '<path>')
    .replace(POSIX_PATH, (_match, lead: string) => `${lead}<path>`)
  return redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted
}
