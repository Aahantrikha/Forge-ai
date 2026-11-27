import { describe, expect, it } from 'vitest'
import { parseUnifiedDiff } from '../../../src/app/view-models/diff'

const MODIFY = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@ function top()',
  ' line1',
  '-line2',
  '+line2 changed',
  '+inserted',
  ' line3',
  ' line4',
  '@@ -10,2 +11,2 @@',
  ' ten',
  '-eleven',
  '+ELEVEN',
  '',
].join('\n')

describe('parseUnifiedDiff', () => {
  it('returns no files for empty input', () => {
    expect(parseUnifiedDiff('')).toEqual({ files: [], additions: 0, deletions: 0 })
    expect(parseUnifiedDiff(null)).toEqual({ files: [], additions: 0, deletions: 0 })
  })

  it('parses a modified file with two hunks, counts and line numbers', () => {
    const parsed = parseUnifiedDiff(MODIFY)
    expect(parsed.files).toHaveLength(1)
    const [file] = parsed.files
    expect(file.path).toBe('src/a.ts')
    expect(file.status).toBe('modified')
    expect(file.additions).toBe(3)
    expect(file.deletions).toBe(2)
    expect(parsed.additions).toBe(3)
    expect(parsed.deletions).toBe(2)
    expect(file.hunks).toHaveLength(2)
    const first = file.hunks[0]
    expect(first.header).toBe('@@ -1,4 +1,5 @@ function top()')
    expect(first.lines.map((line) => line.kind)).toEqual(['context', 'del', 'add', 'add', 'context', 'context'])
    expect(first.lines[0]).toMatchObject({ oldNumber: 1, newNumber: 1, text: 'line1' })
    expect(first.lines[1]).toMatchObject({ kind: 'del', oldNumber: 2, newNumber: null })
    expect(first.lines[2]).toMatchObject({ kind: 'add', oldNumber: null, newNumber: 2, text: 'line2 changed' })
    expect(first.lines[4]).toMatchObject({ oldNumber: 3, newNumber: 4 })
    expect(file.hunks[1].lines[2]).toMatchObject({ kind: 'add', newNumber: 12, text: 'ELEVEN' })
  })

  it('parses added, deleted, renamed and binary files in one diff', () => {
    const text = [
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+hello',
      '+world',
      'diff --git a/old.txt b/old.txt',
      'deleted file mode 100644',
      '--- a/old.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/from.ts b/to.ts',
      'similarity index 90%',
      'rename from from.ts',
      'rename to to.ts',
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
    ].join('\n')
    const parsed = parseUnifiedDiff(text)
    expect(parsed.files.map((file) => [file.path, file.status])).toEqual([
      ['new.txt', 'added'],
      ['old.txt', 'deleted'],
      ['to.ts', 'renamed'],
      ['img.png', 'modified'],
    ])
    expect(parsed.files[0].additions).toBe(2)
    expect(parsed.files[1].deletions).toBe(1)
    expect(parsed.files[1].hunks[0].oldLines).toBe(1)
    expect(parsed.files[2].oldPath).toBe('from.ts')
    expect(parsed.files[2].hunks).toEqual([])
    expect(parsed.files[3].binary).toBe(true)
  })

  it('treats "--- " / "+++ " lines inside a hunk body as content, not headers', () => {
    const text = ['--- a/x.md', '+++ b/x.md', '@@ -1,2 +1,2 @@', '--- old rule', '+++ new rule', ' keep'].join('\n')
    const parsed = parseUnifiedDiff(text)
    expect(parsed.files).toHaveLength(1)
    const lines = parsed.files[0].hunks[0].lines
    expect(lines.map((line) => [line.kind, line.text])).toEqual([
      ['del', '-- old rule'],
      ['add', '++ new rule'],
      ['context', 'keep'],
    ])
  })

  it('keeps "\\ No newline at end of file" as a note and handles CRLF', () => {
    const text = 'diff --git a/a b/a\r\n--- a/a\r\n+++ b/a\r\n@@ -1 +1 @@\r\n-x\r\n\\ No newline at end of file\r\n+y\r\n'
    const lines = parseUnifiedDiff(text).files[0].hunks[0].lines
    expect(lines.map((line) => line.kind)).toEqual(['del', 'note', 'add'])
    expect(lines[0].text).toBe('x')
  })

  it('parses a header-less (plain ---/+++) multi-file diff', () => {
    const text = ['--- a/one', '+++ b/one', '@@ -1 +1 @@', '-1', '+one', '--- a/two', '+++ b/two', '@@ -1 +1 @@', '-2', '+two'].join('\n')
    const parsed = parseUnifiedDiff(text)
    expect(parsed.files.map((file) => file.path)).toEqual(['one', 'two'])
    expect(parsed.additions).toBe(2)
  })

  it('treats a blank line inside a hunk as an empty context line', () => {
    const text = ['--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' a', '', '-c', '+C'].join('\n')
    const lines = parseUnifiedDiff(text).files[0].hunks[0].lines
    expect(lines.map((line) => line.kind)).toEqual(['context', 'context', 'del', 'add'])
    expect(lines[2].oldNumber).toBe(3)
  })

  it('handles quoted paths with spaces', () => {
    const parsed = parseUnifiedDiff('diff --git "a/my file.txt" "b/my file.txt"\n--- "a/my file.txt"\n+++ "b/my file.txt"\n@@ -1 +1 @@\n-a\n+b\n')
    expect(parsed.files[0].path).toBe('my file.txt')
  })
})
