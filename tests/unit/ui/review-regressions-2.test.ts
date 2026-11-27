/**
 * Independent QA re-review of task G fixes (forge/task/g-workspace-ui @ c859b0d).
 * "[DEFECT]" tests are EXPECTED TO FAIL on c859b0d and document findings in
 * .forge-review-2.md; all other tests verify the fixes adversarially.
 *
 * Ported verbatim from g-workspace-ui.round2.review.test.ts (forge/review/g-round2 @ 0c3f590);
 * only import paths were changed. All [DEFECT] tests (R-2, R-3) must now pass.
 */
import { describe, expect, it } from 'vitest'
import { toPublicForgeError } from '../../../electron/ipc/forge-errors'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { encodeIpcError, rethrowIpcError } from '../../../src/shared/ipc-errors'
import { AgentProfileDefinitionSchema, type AgentProfileDefinition } from '../../../src/shared/domain'
import { mergeDecision } from '../../../src/app/forge-client'
import { normalizeVerificationProfile } from '../../../src/app/view-models/contract'
import { parseIssueString, toUiError } from '../../../src/app/view-models/errors'
import { parseGitHeaderPaths, parseUnifiedDiff } from '../../../src/app/view-models/diff'
import { applyLogsPage, createRequestGate, cursorFor, initialLogsState } from '../../../src/app/view-models/logs'
import { parseSecondsToMs, profileToForm, serverFieldErrors, validateProfileForm } from '../../../src/app/view-models/profile-form'
import type { LogEntryView } from '../../../src/app/view-models/contract'

const VALID: AgentProfileDefinition = {
  name: 'Backend dev',
  role: 'backend-engineer',
  specialization: '',
  systemInstructions: '',
  skills: [],
  model: null,
  toolPermissions: ['read_file', 'write_file'],
  filesystem: { writableGlobs: ['src/**'], readOnly: false },
  budgets: { tokenBudget: 1000, timeoutMs: 60_000, maxRetries: 1 },
  maxConcurrentInstances: 1,
}

/** Same shape as electron/agents/profiles/agent-profile-service.ts `invalid()` (lines 33-39), through the real IPC path. */
function serviceErrorToRenderer(definition: unknown): unknown {
  const parsed = AgentProfileDefinitionSchema.safeParse(definition)
  expect(parsed.success).toBe(false)
  if (parsed.success) throw new Error('unreachable')
  const serviceError = new ForgeErrorImpl('INVALID_ARGUMENT', 'Agent profile is invalid.', {
    issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
  })
  try {
    rethrowIpcError(encodeIpcError(toPublicForgeError(serviceError)))
  } catch (rendererSide) {
    return rendererSide
  }
  throw new Error('unreachable')
}

const entry = (text: string): LogEntryView => ({ sequence: null, stream: null, text, at: null })
const page = (prefix: string, n: number, nextCursor: string | number | null) => ({
  entries: Array.from({ length: n }, (_, i) => entry(`${prefix}${i}`)),
  nextCursor,
  total: null,
})

// ---------------------------------------------------------------------------
// F-2 fail-closed approval
// ---------------------------------------------------------------------------

describe('F-2 mergeDecision is fail-closed', () => {
  it('rejects every non-approval shape', () => {
    for (const value of [undefined, null, 0, 'approved', [], {}, { approved: 'true' }, { approved: 1 }, { status: 'APPROVED' }, { status: 'pending' }, { merge: null }, { merge: { status: 'stale' } }]) {
      expect(mergeDecision(value).approved, JSON.stringify(value)).toBe(false)
    }
  })

  it('[DEFECT] contradictory signals ({approved:false, status:"approved"}) fail closed', () => {
    expect(mergeDecision({ approved: false, status: 'approved' }).approved).toBe(false)
    expect(mergeDecision({ approved: false, merge: { status: 'approved' } }).approved).toBe(false)
  })

  it('verification approval is fail-closed', () => {
    expect(normalizeVerificationProfile({ approved: true, profile: null }).approved).toBe(false)
    expect(normalizeVerificationProfile({ approved: 'true', profile: { id: 'v', status: 'approved', commands: [] } }).approved).toBe(false)
    expect(normalizeVerificationProfile({ approved: false, profile: { id: 'v', status: 'approved', commands: [] } }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile: { id: 'v', status: 'pending_approval', commands: [] } }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile: { id: 'v', status: 'approved', commands: [] } }).approved).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// F-1 second real error path: agent-profile-service object issues (zod 4 messages contain ": ")
// ---------------------------------------------------------------------------

describe('F-1 service-level profile errors', () => {
  it('[DEFECT] a service INVALID_ARGUMENT whose zod message contains ": " still maps onto the field', () => {
    const ui = toUiError(serviceErrorToRenderer({ ...VALID, name: 'x'.repeat(200) }))
    // flattened by scrubDetailValue to "name: Too big: expected string to have <=80 characters"
    const fields = serverFieldErrors(ui.fieldErrors)
    expect(fields.name).toBeDefined()
  })

  it('[DEFECT] a service custom issue keeps its real reason (not "Invalid (<reason>).")', () => {
    const ui = toUiError(serviceErrorToRenderer({ ...VALID, filesystem: { readOnly: true, writableGlobs: [] } }))
    const message = serverFieldErrors(ui.fieldErrors).toolPermissions
    expect(message).toContain('read-only profile cannot use')
    expect(message?.startsWith('Invalid (')).toBe(false)
  })

  it('IPC-path issue strings are parsed exactly', () => {
    expect(parseIssueString('[0].definition.filesystem.writableGlobs.[2]: custom')[0]).toBe('definition.filesystem.writableGlobs.2')
    expect(parseIssueString('args: invalid_type')[0]).toBe('')
  })
})

// ---------------------------------------------------------------------------
// F-3 logs reducer + gate
// ---------------------------------------------------------------------------

describe('F-3 logs paging reducer adversarial', () => {
  it('more -> refresh -> more keeps all earlier pages in order and refresh appends new tail output', () => {
    let s = initialLogsState('t1')
    s = applyLogsPage(s, 'first', null, page('a', 200, 'c1'))
    s = applyLogsPage(s, 'more', cursorFor(s, 'more'), page('b', 200, 'c2'))
    expect(cursorFor(s, 'refresh')).toBe('c1')
    s = applyLogsPage(s, 'refresh', cursorFor(s, 'refresh'), page('b', 200, 'c2'))
    s = applyLogsPage(s, 'more', cursorFor(s, 'more'), page('c', 50, null))
    expect(s.entries).toHaveLength(450)
    s = applyLogsPage(s, 'refresh', cursorFor(s, 'refresh'), page('c', 80, null))
    expect(s.entries).toHaveLength(480)
    expect(s.entries[0].text).toBe('a0')
    expect(s.entries[200].text).toBe('b0')
    expect(s.entries[479].text).toBe('c79')
  })

  it('cap keeps the newest entries and a later refresh still replaces only the tail', () => {
    let s = initialLogsState('t1')
    s = applyLogsPage(s, 'first', null, page('p0-', 200, 1), 500)
    for (let i = 1; i < 5; i += 1) s = applyLogsPage(s, 'more', cursorFor(s, 'more'), page(`p${i}-`, 200, i + 1), 500)
    expect(s.entries).toHaveLength(500)
    expect(s.dropped).toBe(500)
    s = applyLogsPage(s, 'refresh', cursorFor(s, 'refresh'), page('p4-', 210, 6), 500)
    expect(s.entries).toHaveLength(500)
    expect(s.entries[s.entries.length - 1].text).toBe('p4-209')
    expect(s.entries.filter((e) => e.text.startsWith('p4-'))).toHaveLength(210)
  })

  it('request gate: superseded and previous-task tokens never apply', () => {
    const gate = createRequestGate()
    const a = gate.begin('t1')
    const b = gate.begin('t1')
    expect(gate.isCurrent(a)).toBe(false)
    expect(gate.isCurrent(b)).toBe(true)
    gate.reset('t2')
    expect(gate.isCurrent(b)).toBe(false)
    const c = gate.begin('t2')
    expect(gate.isCurrent(c)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// M-3 / M-4 / N-1 regression hunt
// ---------------------------------------------------------------------------

describe('diff header regressions', () => {
  it('renames with spaces still resolve via rename from/to', () => {
    const parsed = parseUnifiedDiff('diff --git a/old name.txt b/new name.txt\nsimilarity index 100%\nrename from old name.txt\nrename to new name.txt\n')
    expect(parsed.files[0]).toMatchObject({ status: 'renamed', oldPath: 'old name.txt', newPath: 'new name.txt', path: 'new name.txt' })
  })

  it('plain and quoted headers unchanged; a path that itself contains " b/" splits correctly', () => {
    expect(parseGitHeaderPaths('diff --git a/x.ts b/x.ts')).toEqual(['x.ts', 'x.ts'])
    expect(parseGitHeaderPaths('diff --git a/x.ts b/y.ts')).toEqual(['x.ts', 'y.ts'])
    expect(parseGitHeaderPaths('diff --git "a/q x" "b/q x"')).toEqual(['q x', 'q x'])
    expect(parseGitHeaderPaths('diff --git a/d b/e b/d b/e')).toEqual(['d b/e', 'd b/e'])
  })

  it('binary added file with spaces gets its path from the Binary line', () => {
    const parsed = parseUnifiedDiff('diff --git a/my pic.png b/my pic.png\nnew file mode 100644\nBinary files /dev/null and b/my pic.png differ\n')
    expect(parsed.files[0]).toMatchObject({ binary: true, status: 'added', path: 'my pic.png' })
  })
})

describe('N-1 seconds parsing parity', () => {
  it('rejects exotic numerics and enforces the schema minimum', () => {
    for (const bad of ['1e3', '-1', '1.2345', '', ' ', '0x10', 'Infinity', '.5']) expect(parseSecondsToMs(bad), bad).toBeNull()
    expect(parseSecondsToMs(' 1.005 ')).toBe(1005)
    const form = { ...profileToForm({ ...VALID, id: 'custom:x', version: 1, status: 'active', builtIn: false, createdAt: 1, updatedAt: 1 }), timeoutSeconds: '0.999' }
    expect(validateProfileForm(form).errors.timeoutSeconds).toBeDefined()
    expect(validateProfileForm({ ...form, timeoutSeconds: '3600.001' }).errors.timeoutSeconds).toBeDefined()
    expect(validateProfileForm({ ...form, timeoutSeconds: '3600' }).definition?.budgets.timeoutMs).toBe(3_600_000)
  })
})
