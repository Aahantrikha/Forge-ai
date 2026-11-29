import { redactCredentialText } from '../security/credential-redaction'
import { isNonRegularChange, pathProblem, REGULAR_FILE_MODES, type DiffFacts } from './diff-facts'
import { runGit } from './git'
import { archiveKind, isEnvFile, MAX_SCANNABLE_BLOB_BYTES, runStaticChecks, scanContent, type BlobContent, type StaticCheckResult } from './static-checks'

export const DIFF_WITHHELD = '[Diff withheld because it may contain credentials or could not be safely scanned.]'

/** Read blobs from the immutable subject, without checkout filters or diff attributes. */
export async function readChangedBlobs(cwd: string, facts: Pick<DiffFacts, 'files' | 'baseCommit' | 'headCommit'>, side: 'base' | 'head' = 'head'): Promise<Map<string, BlobContent>> {
  const blobs = new Map<string, BlobContent>()
  for (const file of facts.files) {
    const mode = side === 'base' ? file.oldMode : file.newMode
    if (!REGULAR_FILE_MODES.has(mode)) continue
    const commit = side === 'base' ? facts.baseCommit : facts.headCommit
    const spec = `${commit}:${file.path}`
    const sized = await runGit(cwd, ['cat-file', '-s', spec], { allowFailure: true })
    const size = Number(sized.stdout.trim())
    if (sized.exitCode !== 0 || !/^\d+$/.test(sized.stdout.trim()) || !Number.isSafeInteger(size)) {
      blobs.set(file.path, { size: 0, content: null })
      continue
    }
    if (size > MAX_SCANNABLE_BLOB_BYTES) {
      blobs.set(file.path, { size, content: null })
      continue
    }
    const blob = await runGit(cwd, ['cat-file', 'blob', spec], { allowFailure: true })
    const content = blob.exitCode === 0 && blob.stdoutBuffer.length === size ? blob.stdoutBuffer.toString('latin1') : null
    blobs.set(file.path, { size, content })
  }
  return blobs
}

export function safeDiffPath(file: string): string {
  return redactCredentialText(file) !== file ? '[redacted path]' : file
}

/** Check the exact bytes to be published, including headers, hunk context and removed lines. */
export function inspectDiffText(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) || /^GIT binary patch$|^Binary files .* differ$/m.test(text)) return null
    if (redactCredentialText(text) !== text) return null
    // Diff markers can interrupt matches spanning consecutive lines.
    const hunkContent = text.replace(/^[ +-]/gm, '')
    return redactCredentialText(hunkContent) === hunkContent ? text : null
  } catch {
    return null
  }
}

/** Binary/opaque files and a failed static scan never have a public patch. */
export async function inspectCommittedDiff(cwd: string, facts: DiffFacts, checks?: StaticCheckResult): Promise<string | null> {
  if (facts.files.some((file) =>
    file.binary || isEnvFile(file.path) || pathProblem(file.path) || safeDiffPath(file.path) !== file.path ||
    (file.oldMode !== '000000' && !REGULAR_FILE_MODES.has(file.oldMode)) || isNonRegularChange(file)
  )) return null
  try {
    const result = checks ?? runStaticChecks({ scanText: facts.scanText, files: facts.files, blobs: await readChangedBlobs(cwd, facts) })
    if (!result.ok || inspectDiffText(Buffer.from(facts.scanText, 'latin1')) === null) return null
    const patch = inspectDiffText(facts.unified)
    if (patch === null) return null
    const baseBlobs = await readChangedBlobs(cwd, facts, 'base')
    for (const file of facts.files) {
      if (file.oldMode === '000000') continue
      const blob = baseBlobs.get(file.path)
      if (!blob || blob.content === null || archiveKind(blob.content) || scanContent(file.path, blob.content).length > 0) return null
    }
    return patch
  } catch {
    return null
  }
}
