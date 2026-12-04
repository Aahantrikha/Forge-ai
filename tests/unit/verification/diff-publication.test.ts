import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { ProcessOutputRedactor } from '../../../electron/security/credential-redaction'
import { inspectCommittedDiff, inspectDiffText } from '../../../electron/verification/diff-publication'
import type { DiffFacts } from '../../../electron/verification/diff-facts'

describe('credential-safe diff publication', () => {
  it('scans the entire patch before returning text and withholds opaque patch bytes', () => {
    const key = ['AKIA', 'Q7XZ', 'R2LM', 'N4PB', 'W8KD'].join('')
    expect(inspectDiffText(Buffer.from('@@ -1 +1 @@\n-old value\n+new value\n'))).toContain('+new value')
    for (const prefix of ['+', '-', ' ']) {
      expect(inspectDiffText(Buffer.from(prefix + key + '\n'))).toBeNull()
    }
    expect(inspectDiffText(Buffer.from('GIT binary patch\nliteral 4\n'))).toBeNull()
    expect(inspectDiffText(Buffer.from([0xff, 0x01]))).toBeNull()
  })

  it('withholds a clean-looking patch if its static scan or Git blob read fails', async () => {
    const patch = '@@ -1 +1 @@\n-before\n+after\n'
    const facts: DiffFacts = {
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      diffHash: 'c'.repeat(64),
      files: [{ path: 'sample.txt', status: 'M', added: 1, deleted: 1, binary: false, oldMode: '100644', newMode: '100644' }],
      changedFiles: ['sample.txt'],
      unified: Buffer.from(patch),
      scanText: patch,
    }
    await expect(inspectCommittedDiff(os.tmpdir(), facts, { ok: false, hold: true, findings: [] })).resolves.toBeNull()
    await expect(inspectCommittedDiff(os.tmpdir(), facts, { ok: true, hold: false, findings: [] })).resolves.toBeNull()
  })
})

describe('subprocess output redaction', () => {
  it('holds incomplete text and redacts an assignment split across chunks and lines', () => {
    const redactor = new ProcessOutputRedactor()
    expect(redactor.push('ready\npass')).toBe('ready\n')
    expect(redactor.push('word =\nsynthetic-')).toBe('password =\n')
    expect(redactor.push('credential\nnormal output')).toBe('***REDACTED***\n')
    expect(redactor.end()).toBe('normal output')
  })

  it('never emits a fragment of an oversized, uninspectable line', () => {
    const redactor = new ProcessOutputRedactor()
    expect(redactor.push('raw-fixture'.repeat(6000))).toBe('[oversized output withheld]')
    expect(redactor.push('oversized-suffix\n')).toBe('\n')
    expect(redactor.end()).toBe('***REDACTED***')
  })
})
