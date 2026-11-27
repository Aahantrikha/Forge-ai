/**
 * Unified diff (git format) parser for the diff viewer. Pure and tolerant:
 * unknown lines are skipped, never thrown on. Hunk bodies are delimited by the
 * line counts in the `@@` header, so content lines such as "--- x" are never
 * mistaken for file headers. The output is rendered as plain text only.
 */

export type DiffLineKind = 'context' | 'add' | 'del' | 'note'

export interface DiffLine {
  kind: DiffLineKind
  text: string
  oldNumber: number | null
  newNumber: number | null
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export type DiffFileStatus = 'modified' | 'added' | 'deleted' | 'renamed'

export interface DiffFile {
  oldPath: string | null
  newPath: string | null
  /** Display path: new path, or old path for deletions. */
  path: string
  status: DiffFileStatus
  binary: boolean
  additions: number
  deletions: number
  hunks: DiffHunk[]
}

export interface ParsedDiff {
  files: DiffFile[]
  additions: number
  deletions: number
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

function stripPrefix(path: string): string | null {
  const trimmed = path.replace(/\t.*$/, '').trim()
  if (trimmed === '/dev/null') return null
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed
  return unquoted.replace(/^[ab]\//, '')
}

function createFile(oldPath: string | null, newPath: string | null): DiffFile {
  return { oldPath, newPath, path: '(unknown)', status: 'modified', binary: false, additions: 0, deletions: 0, hunks: [] }
}

function finalize(file: DiffFile): DiffFile {
  if (file.status === 'modified') {
    if (file.oldPath === null && file.newPath !== null) file.status = 'added'
    else if (file.newPath === null && file.oldPath !== null) file.status = 'deleted'
    else if (file.oldPath && file.newPath && file.oldPath !== file.newPath) file.status = 'renamed'
  }
  file.path = (file.status === 'deleted' ? file.oldPath : file.newPath ?? file.oldPath) ?? '(unknown)'
  return file
}

export function parseUnifiedDiff(text: string | null | undefined): ParsedDiff {
  const files: DiffFile[] = []
  if (!text) return { files, additions: 0, deletions: 0 }
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  let oldNo = 0
  let newNo = 0
  let oldLeft = 0
  let newLeft = 0
  /** True after "diff --git" (or "---") until the first hunk: extended header lines are accepted. */
  let inHeader = false

  const flush = () => {
    if (file) files.push(finalize(file))
    file = null
    hunk = null
    oldLeft = 0
    newLeft = 0
  }

  for (const line of lines) {
    const inBody = hunk !== null && (oldLeft > 0 || newLeft > 0)
    if (inBody && hunk && file) {
      if (line.startsWith('+')) {
        hunk.lines.push({ kind: 'add', text: line.slice(1), oldNumber: null, newNumber: newNo })
        newNo += 1
        newLeft -= 1
        file.additions += 1
        continue
      }
      if (line.startsWith('-')) {
        hunk.lines.push({ kind: 'del', text: line.slice(1), oldNumber: oldNo, newNumber: null })
        oldNo += 1
        oldLeft -= 1
        file.deletions += 1
        continue
      }
      if (line.startsWith(' ') || line === '') {
        hunk.lines.push({ kind: 'context', text: line.slice(1), oldNumber: oldNo, newNumber: newNo })
        oldNo += 1
        newNo += 1
        oldLeft -= 1
        newLeft -= 1
        continue
      }
      if (line.startsWith('\\')) {
        hunk.lines.push({ kind: 'note', text: line, oldNumber: null, newNumber: null })
        continue
      }
      // Malformed body: fall through and treat the line as a header.
      oldLeft = 0
      newLeft = 0
    }
    if (line.startsWith('\\') && hunk) {
      hunk.lines.push({ kind: 'note', text: line, oldNumber: null, newNumber: null })
      continue
    }
    if (line.startsWith('diff --git ')) {
      flush()
      const match = /^diff --git ("[^"]+"|\S+) ("[^"]+"|\S+)$/.exec(line)
      file = createFile(match ? stripPrefix(match[1]) : null, match ? stripPrefix(match[2]) : null)
      inHeader = true
      continue
    }
    if (line.startsWith('--- ')) {
      if (!inHeader || !file) {
        flush()
        file = createFile(null, null)
      }
      file.oldPath = stripPrefix(line.slice(4))
      inHeader = true
      continue
    }
    if (line.startsWith('+++ ') && file && inHeader) {
      file.newPath = stripPrefix(line.slice(4))
      continue
    }
    const hunkMatch = HUNK_RE.exec(line)
    if (hunkMatch) {
      if (!file) file = createFile(null, null)
      inHeader = false
      oldNo = Number(hunkMatch[1])
      newNo = Number(hunkMatch[3])
      oldLeft = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2])
      newLeft = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4])
      hunk = { header: line, oldStart: oldNo, oldLines: oldLeft, newStart: newNo, newLines: newLeft, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (file && inHeader) {
      if (line.startsWith('new file mode')) {
        file.status = 'added'
        file.oldPath = null
      } else if (line.startsWith('deleted file mode')) {
        file.status = 'deleted'
        file.newPath = null
      } else if (line.startsWith('rename from ')) {
        file.oldPath = line.slice('rename from '.length)
        file.status = 'renamed'
      } else if (line.startsWith('rename to ')) {
        file.newPath = line.slice('rename to '.length)
        file.status = 'renamed'
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        file.binary = true
      }
    }
  }
  flush()
  return {
    files,
    additions: files.reduce((sum, item) => sum + item.additions, 0),
    deletions: files.reduce((sum, item) => sum + item.deletions, 0),
  }
}
