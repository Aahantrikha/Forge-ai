import { describe, expect, it } from 'vitest'
import {
  commandToRow,
  normalizeApprovalHistory,
  normalizeCheck,
  normalizeDefaultModel,
  normalizeDiff,
  normalizeIntegration,
  normalizeLogs,
  normalizeMerge,
  normalizeReport,
  normalizeReview,
  normalizeTaskDetail,
  normalizeVerificationProfile,
  rowsToCommands,
} from '../../../src/app/view-models/contract'
import { NotAvailableError, isNotAvailable, isUserDeclined, toUiError } from '../../../src/app/view-models/errors'
import { clip, elapsedMs, formatDuration, profileRef, shortHash, shortId } from '../../../src/app/view-models/format'

describe('toUiError', () => {
  it('keeps ForgeError code/message and maps zod issues to field paths', () => {
    const error = Object.assign(new Error('Invalid profile.'), {
      code: 'INVALID_ARGUMENT',
      details: { issues: [{ path: ['definition', 'name'], message: 'Too long' }, { path: [], message: 'General' }] },
    })
    const ui = toUiError(error)
    expect(ui.code).toBe('INVALID_ARGUMENT')
    expect(ui.message).toBe('Invalid profile.')
    expect(ui.fieldErrors).toEqual({ 'definition.name': 'Too long', _: 'General' })
  })

  it('handles plain errors, strings and junk without swallowing them', () => {
    expect(toUiError(new Error('boom'))).toMatchObject({ code: 'ERROR', message: 'boom' })
    expect(toUiError('text')).toMatchObject({ message: 'text' })
    expect(toUiError(undefined)).toMatchObject({ message: 'Unexpected error.' })
  })

  it('recognizes not-available and user-declined errors', () => {
    const missing = toUiError(new NotAvailableError('forge:report:get'))
    expect(isNotAvailable(missing)).toBe(true)
    expect(missing.message).toContain('forge:report:get')
    expect(isUserDeclined(toUiError(Object.assign(new Error('no'), { code: 'PERMISSION_DENIED', details: { reason: 'user_declined' } })))).toBe(true)
    expect(isUserDeclined(toUiError(Object.assign(new Error('no'), { code: 'PERMISSION_DENIED' })))).toBe(false)
  })
})

describe('format helpers', () => {
  it('formats hashes, ids, durations and refs', () => {
    expect(shortHash('a'.repeat(64))).toBe('a'.repeat(12))
    expect(shortHash(null)).toBe('—')
    expect(shortId('0123456789abcdef')).toBe('01234567…')
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(65_000)).toBe('1m 05s')
    expect(formatDuration(3_725_000)).toBe('1h 02m')
    expect(formatDuration(-1)).toBe('—')
    expect(elapsedMs(1000, null, 4000)).toBe(3000)
    expect(elapsedMs(1000, 2000, 9000)).toBe(1000)
    expect(elapsedMs(null, null, 1)).toBeNull()
    expect(profileRef('Backend', 2)).toBe('Backend@v2')
    expect(clip('abcdef', 4)).toBe('abc…')
  })
})

describe('W response normalizers', () => {
  it('normalizes an F-shaped integration run with conflicts and verification', () => {
    const view = normalizeIntegration({
      run: {
        id: 'r1',
        status: 'conflict',
        baseCommit: 'base',
        headCommit: null,
        branch: 'forge/integration/w1',
        diffHash: null,
        mergeOrder: ['t1', 't2'],
        mergedTasks: [{ taskId: 't1', headCommit: 'h1', mergeCommit: 'm1', attemptId: null, verificationRunId: 'v' }],
        overlaps: [{ taskIds: ['t1', 't2'], files: ['src/a.ts'] }],
        failureReason: 'merge conflict',
      },
      conflicts: [{ taskIds: ['t2'], files: ['src/a.ts'] }],
      verification: { id: 'v1', status: 'failed', failureClass: 'command_failed', checks: [{ id: 'c', name: 'tests', status: 'failed', exitCode: 1 }] },
    })
    expect(view).toMatchObject({ runId: 'r1', status: 'conflict', mergeOrder: ['t1', 't2'], failureReason: 'merge conflict' })
    expect(view?.overlaps).toEqual([{ taskIds: ['t1', 't2'], files: ['src/a.ts'] }])
    expect(view?.conflicts).toEqual([{ taskIds: ['t2'], files: ['src/a.ts'] }])
    expect(view?.verification?.checks[0]).toMatchObject({ name: 'tests', exitCode: 1 })
  })

  it('returns null (explicit empty state) when no integration exists', () => {
    expect(normalizeIntegration(null)).toBeNull()
    expect(normalizeIntegration({ run: null })).toBeNull()
  })

  it('normalizes a merge approval with its binding', () => {
    const view = normalizeMerge({
      merge: {
        id: 'm',
        approvalId: 'a',
        status: 'stale',
        staleReason: 'target moved',
        binding: { targetBranch: 'main', sourceRef: 'forge/int', sourceHeadSha: 's'.repeat(40), targetHeadSha: 't'.repeat(40), diffHash: 'd'.repeat(64), repoPath: 'C:/secret' },
      },
    })
    expect(view).toMatchObject({ status: 'stale', targetBranch: 'main', staleReason: 'target moved', diffHash: 'd'.repeat(64) })
    expect(JSON.stringify(view)).not.toContain('C:/secret')
    expect(normalizeMerge(null)).toBeNull()
    expect(normalizeMerge({ merge: null })).toBeNull()
  })

  it('normalizes approval history newest first', () => {
    const rows = normalizeApprovalHistory([
      { id: '1', actionType: 'plan', actionPayloadHash: 'h1', status: 'approved', requestedBy: 'system', decidedBy: 'user', createdAt: 1, decidedAt: 2 },
      { id: '2', actionType: 'git_merge', actionPayloadHash: 'h2', status: 'pending', requestedBy: 'system', createdAt: 5 },
    ])
    expect(rows.map((row) => row.id)).toEqual(['2', '1'])
    expect(rows[1]).toMatchObject({ type: 'plan', hash: 'h1', decidedBy: 'user', decidedAt: 2 })
    expect(rows[0].decidedBy).toBeNull()
    expect(normalizeApprovalHistory({ approvals: [{ id: 'x', type: 'execution_start', status: 'consumed' }] })[0].type).toBe('execution_start')
  })

  it('normalizes task detail including attempts order, checks, reviews and findings', () => {
    const view = normalizeTaskDetail(
      {
        task: { id: 't1', title: 'Build API', status: 'failed', attemptCount: 2, maxAttempts: 3 },
        attempts: [
          { id: 'a2', attempt: 2, state: 'failed', failureClass: 'timeout', failureReason: 'too slow' },
          { id: 'a1', attempt: 1, state: 'failed', failureClass: 'execution_failed' },
        ],
        changedFiles: ['src/api.ts', 42],
        verificationRuns: [{ id: 'v', status: 'failed', checks: [{ id: 'c', name: 'unit', status: 'failed', details: { executable: 'npx', args: ['vitest'], outputExcerpt: 'FAIL' } }] }],
        reviews: [{ id: 'r', status: 'valid', overall: 'fail', criteria: [{ criterion: 'has tests', verdict: 'not_met', evidence: 'none' }, { criterion: 'x', verdict: 'bogus', evidence: '' }] }],
        scopeFindings: [{ kind: 'scope_violation', message: 'outside scope', file: 'README.md' }],
        secretFindings: [{ type: 'secret', reason: 'token', path: '.env' }],
      },
      't1'
    )
    expect(view.attempts.map((a) => a.attempt)).toEqual([1, 2])
    expect(view.changedFiles).toEqual(['src/api.ts'])
    expect(view.verification[0].checks[0]).toMatchObject({ command: 'npx vitest', outputExcerpt: 'FAIL' })
    expect(view.reviews[0].criteria.map((c) => c.verdict)).toEqual(['not_met', 'unclear'])
    expect(view.findings).toEqual([
      { kind: 'scope_violation', message: 'outside scope', file: 'README.md' },
      { kind: 'secret', message: 'token', file: '.env' },
    ])
  })

  it('normalizes diff, logs, report, default model and checks/reviews', () => {
    expect(normalizeDiff('diff text')).toEqual({ diff: 'diff text', truncated: false, diffHash: null, files: [] })
    expect(normalizeDiff({ diff: 'd', truncated: true, diffHash: 'h' })).toMatchObject({ truncated: true, diffHash: 'h' })
    expect(normalizeLogs({ entries: [{ sequence: 1, stream: 'stderr', chunk: 'err' }, 'plain'], nextCursor: 10 })).toEqual({
      entries: [
        { sequence: 1, stream: 'stderr', text: 'err', at: null },
        { sequence: null, stream: null, text: 'plain', at: null },
      ],
      nextCursor: 10,
      total: null,
    })
    expect(normalizeReport({ markdown: '# R', json: { a: 1 } })).toEqual({ markdown: '# R', json: { a: 1 } })
    expect(normalizeReport(null)).toBeNull()
    expect(normalizeReport({})).toBeNull()
    expect(normalizeDefaultModel({ providerId: 'p', modelId: 'm' })).toEqual({ providerId: 'p', modelId: 'm' })
    expect(normalizeDefaultModel({ model: null })).toBeNull()
    expect(normalizeCheck({ name: 'lint', status: 'passed', command: 'npx eslint .', durationMs: 5 })).toMatchObject({ command: 'npx eslint .', durationMs: 5 })
    expect(normalizeReview({ status: 'invalid', problem: 'bad json' })).toMatchObject({ status: 'invalid', problem: 'bad json', criteria: [] })
  })

  it('normalizes verification profiles and proposals', () => {
    const view = normalizeVerificationProfile({
      profile: { id: 'vp', version: 2, status: 'pending_approval', commandsHash: 'h', commands: [{ name: 'tests', executable: 'npx', args: ['vitest', 'run'], timeoutMs: 600000 }] },
      proposals: [{ command: { name: 'lint', executable: 'npx', args: ['eslint'], timeoutMs: 60000 }, source: 'package.json', reason: 'lint script' }],
    })
    expect(view.profile?.status).toBe('pending_approval')
    expect(view.profile?.commands[0].args).toEqual(['vitest', 'run'])
    expect(view.proposals[0]).toMatchObject({ source: 'package.json', reason: 'lint script' })
    expect(normalizeVerificationProfile({ profile: null, proposals: [] }).profile).toBeNull()
  })

  it('validates verification command rows like the F schema', () => {
    const row = commandToRow({ name: 'tests', executable: 'npx', args: ['vitest', 'run'], timeoutMs: 600_000 })
    expect(row).toEqual({ name: 'tests', executable: 'npx', argsText: 'vitest\nrun', timeoutSeconds: '600' })
    expect(rowsToCommands([row])).toEqual({ commands: [{ name: 'tests', executable: 'npx', args: ['vitest', 'run'], timeoutMs: 600_000 }], errors: [] })
    expect(rowsToCommands([]).errors[0]).toMatch(/at least one/)
    expect(rowsToCommands([{ ...row, executable: 'npm run test' }]).errors.join()).toMatch(/single program/)
    expect(rowsToCommands([{ ...row, timeoutSeconds: '0' }]).commands).toBeNull()
    expect(rowsToCommands([{ ...row, timeoutSeconds: '3601' }]).commands).toBeNull()
    expect(rowsToCommands([{ ...row, name: '' }]).commands).toBeNull()
    expect(rowsToCommands(Array.from({ length: 21 }, () => row)).errors.join()).toMatch(/At most 20/)
  })
})
