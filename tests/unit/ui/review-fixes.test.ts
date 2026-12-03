import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeVerificationProfile, type IntegrationView, type LogEntryView, type MergeView } from '../../../src/app/view-models/contract'
import { parseGitHeaderPaths, parseUnifiedDiff } from '../../../src/app/view-models/diff'
import { parseIssueString } from '../../../src/app/view-models/errors'
import { applyLogsPage, catchUpLogTail, createRequestGate, cursorFor, initialLogsState, isAtLogBottom, loadLogPages, MAX_LIVE_LOG_PAGES, MAX_LOG_ENTRIES, retryMode, shouldQueue } from '../../../src/app/view-models/logs'
import { mergeActions } from '../../../src/app/view-models/merge'
import { emptyProfileForm, parseSecondsToMs, validateProfileForm } from '../../../src/app/view-models/profile-form'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const entries = (from: number, count: number): LogEntryView[] =>
  Array.from({ length: count }, (_, i) => ({ sequence: from + i, stream: 'stdout', text: `line ${from + i}`, at: null }))

describe('F-3 logs paging reducer', () => {
  it('follows the log viewport at the bottom but leaves an older scroll position alone', () => {
    expect(isAtLogBottom(0, 420, 420)).toBe(true)
    expect(isAtLogBottom(172, 600, 420)).toBe(true)
    expect(isAtLogBottom(100, 600, 420)).toBe(false)
  })
  it.each([201, 401])('catches up automatically when log output crosses a full page at %i entries', async (total) => {
    const all = entries(1, total)
    const first = applyLogsPage(initialLogsState('t1'), 'first', null, { entries: all.slice(0, 200), nextCursor: null, total: null })
    const cursors: Array<number | string | null> = []
    const updated = await loadLogPages(first, 'refresh', async (cursor) => {
      cursors.push(cursor)
      const remaining = all.filter((item) => (item.sequence ?? 0) > Number(cursor ?? 0))
      const page = remaining.slice(0, 200)
      return { entries: page, nextCursor: remaining.length > page.length ? page[page.length - 1].sequence : null, total: null }
    }, MAX_LIVE_LOG_PAGES)
    expect(updated?.entries.map((item) => item.sequence)).toEqual(all.map((item) => item.sequence))
    expect(updated?.nextCursor).toBeNull()
    expect(cursors).toEqual(total === 201 ? [null, 200] : [null, 200, 400])
  })

  it('yields after a bounded batch and reaches the newest output from one final burst', async () => {
    const all = entries(1, 1201)
    const first = applyLogsPage(initialLogsState('t1'), 'first', null, { entries: all.slice(0, 200), nextCursor: null, total: null })
    const fetch = async (cursor: number | string | null) => {
      const remaining = all.filter((item) => (item.sequence ?? 0) > Number(cursor ?? 0))
      const page = remaining.slice(0, 200)
      return { entries: page, nextCursor: remaining.length > page.length ? page[page.length - 1].sequence : null, total: null }
    }
    const yielded = vi.fn(async () => undefined)
    const snapshots: number[] = []
    const caughtUp = await catchUpLogTail(first, 'refresh', fetch, () => true, (state) => snapshots.push(state.entries.length), yielded)
    expect(yielded).toHaveBeenCalledTimes(1)
    expect(snapshots).toEqual([200, 400, 600, 800, 1000, 1200, 1201])
    expect(caughtUp?.entries).toHaveLength(1201)
    expect(caughtUp?.nextCursor).toBeNull()
  })

  it('does not apply a page after the selected task changes', async () => {
    const gate = createRequestGate()
    const token = gate.begin('old-task')
    let resolve!: (page: { entries: LogEntryView[]; nextCursor: null; total: null }) => void
    const pending = new Promise<{ entries: LogEntryView[]; nextCursor: null; total: null }>((done) => { resolve = done })
    const onPage = vi.fn()
    const load = loadLogPages(initialLogsState('old-task'), 'first', () => pending, 1, () => gate.isCurrent(token), onPage)
    gate.reset('new-task')
    resolve({ entries: entries(1, 1), nextCursor: null, total: null })
    expect(await load).toBeNull()
    expect(onPage).not.toHaveBeenCalled()
  })

  it('cancels a later catch-up batch when the task changes during the UI yield', async () => {
    const all = entries(1, 1201)
    const first = applyLogsPage(initialLogsState('old-task'), 'first', null, { entries: all.slice(0, 200), nextCursor: null, total: null })
    let active = true
    let calls = 0
    const fetch = async (cursor: number | string | null) => {
      calls += 1
      const remaining = all.filter((item) => (item.sequence ?? 0) > Number(cursor ?? 0))
      const page = remaining.slice(0, 200)
      return { entries: page, nextCursor: remaining.length > page.length ? page[page.length - 1].sequence : null, total: null }
    }
    const result = await catchUpLogTail(first, 'refresh', fetch, () => active, () => undefined, async () => { active = false })
    expect(result).toBeNull()
    expect(calls).toBe(MAX_LIVE_LOG_PAGES)
  })

  it('stops an in-flight catch-up after unmount invalidates the request gate', async () => {
    const all = entries(1, 1201)
    const first = applyLogsPage(initialLogsState('task'), 'first', null, { entries: all.slice(0, 200), nextCursor: null, total: null })
    const gate = createRequestGate()
    const token = gate.begin('task')
    const onPage = vi.fn()
    let reads = 0
    const result = await catchUpLogTail(
      first,
      'refresh',
      async (cursor) => {
        reads += 1
        const remaining = all.filter((item) => (item.sequence ?? 0) > Number(cursor ?? 0))
        const page = remaining.slice(0, 200)
        return { entries: page, nextCursor: remaining.length > page.length ? page[page.length - 1].sequence : null, total: null }
      },
      () => gate.isCurrent(token),
      onPage,
      async () => { gate.reset(null) }
    )
    expect(result).toBeNull()
    expect(reads).toBe(MAX_LIVE_LOG_PAGES)
    expect(onPage).toHaveBeenCalledTimes(MAX_LIVE_LOG_PAGES)
    expect(gate.isCurrent(token)).toBe(false)
  })

  it('rejects a non-advancing server cursor instead of spinning on repeated pages', async () => {
    const first = applyLogsPage(initialLogsState('t1'), 'first', null, { entries: entries(1, 200), nextCursor: 200, total: null })
    await expect(loadLogPages(first, 'more', async () => ({ entries: entries(201, 200), nextCursor: 200, total: null }), 2)).rejects.toThrow('Log pagination did not advance')
  })

  it('first page, load more, then a live refresh keeps earlier pages and replaces only the last page', () => {
    let state = initialLogsState('t1')
    expect(cursorFor(state, 'first')).toBeNull()
    state = applyLogsPage(state, 'first', null, { entries: entries(0, 200), nextCursor: 200, total: null })
    expect(cursorFor(state, 'more')).toBe(200)
    state = applyLogsPage(state, 'more', 200, { entries: entries(200, 50), nextCursor: null, total: null })
    expect(state.entries).toHaveLength(250)
    expect(state.lastPageStart).toBe(200)
    expect(cursorFor(state, 'refresh')).toBe(200)
    // The running task produced 30 more lines: the refresh of the last page returns 80.
    state = applyLogsPage(state, 'refresh', 200, { entries: entries(200, 80), nextCursor: null, total: null })
    expect(state.entries).toHaveLength(280)
    expect(state.entries[0].sequence).toBe(0)
    expect(state.entries[279].sequence).toBe(279)
    expect(state.loaded).toBe(true)
  })

  it('refresh before any "more" re-reads page 1 only', () => {
    let state = applyLogsPage(initialLogsState('t1'), 'first', null, { entries: entries(0, 3), nextCursor: null, total: null })
    state = applyLogsPage(state, 'refresh', cursorFor(state, 'refresh'), { entries: entries(0, 5), nextCursor: null, total: null })
    expect(state.entries.map((e) => e.sequence)).toEqual([0, 1, 2, 3, 4])
  })

  it('caps stored entries, drops the oldest and counts them', () => {
    let state = applyLogsPage(initialLogsState('t1'), 'first', null, { entries: entries(0, 4000), nextCursor: 4000, total: null })
    state = applyLogsPage(state, 'more', 4000, { entries: entries(4000, 2000), nextCursor: null, total: null })
    expect(state.entries).toHaveLength(MAX_LOG_ENTRIES)
    expect(state.dropped).toBe(1000)
    expect(state.entries[0].sequence).toBe(1000)
    expect(state.lastPageStart).toBe(3000)
    // A refresh of the last page keeps everything before it.
    state = applyLogsPage(state, 'refresh', 4000, { entries: entries(4000, 2001), nextCursor: null, total: null })
    expect(state.entries).toHaveLength(MAX_LOG_ENTRIES)
    expect(state.dropped).toBe(1001)
    expect(state.entries[MAX_LOG_ENTRIES - 1].sequence).toBe(6000)
  })

  it('request gate ignores stale responses and responses for a previous task', () => {
    const gate = createRequestGate()
    const slowOldTask = gate.begin('t1')
    gate.reset('t2')
    const newTask = gate.begin('t2')
    expect(gate.isCurrent(slowOldTask)).toBe(false)
    expect(gate.isCurrent(newTask)).toBe(true)
    const newer = gate.begin('t2')
    expect(gate.isCurrent(newTask)).toBe(false)
    expect(gate.isCurrent(newer)).toBe(true)
  })
})

describe('R-1 failed first logs load is retried', () => {
  it('ticks / deferred / manual retries request page 1 until a page has loaded, then refresh the tail', () => {
    const fresh = initialLogsState('t1')
    expect(retryMode(fresh)).toBe('first')
    const loaded = applyLogsPage(fresh, 'first', null, { entries: [], nextCursor: null, total: null })
    expect(retryMode(loaded)).toBe('refresh')
  })
  it('first-page and refresh requests are queued while one is in flight; "more" is not', () => {
    expect(shouldQueue('first')).toBe(true)
    expect(shouldQueue('refresh')).toBe(true)
    expect(shouldQueue('more')).toBe(false)
  })
})

describe('R-3 service issue strings', () => {
  it('splits on the first ": " whose left side is a valid path and keeps non-code text verbatim', () => {
    expect(parseIssueString('name: Too big: expected string to have <=80 characters')).toEqual(['name', 'Too big: expected string to have <=80 characters'])
    expect(parseIssueString('toolPermissions.1: A read-only profile cannot use "write_file".')).toEqual([
      'toolPermissions.1',
      'A read-only profile cannot use "write_file".',
    ])
    expect(parseIssueString('[0].definition.name: too_big')).toEqual(['definition.name', 'Too long or too large.'])
    expect(parseIssueString('Something went wrong: details here')).toEqual(['', 'Something went wrong: details here'])
  })
})

describe('R-2 contradictory merge signals', () => {
  it('explicit approved:false wins over any status', async () => {
    const { mergeDecision } = await import('../../../src/app/forge-client')
    expect(mergeDecision({ approved: false, status: 'approved' }).approved).toBe(false)
    expect(mergeDecision({ status: 'approved', merge: { approved: false, status: 'approved' } }).approved).toBe(false)
    expect(mergeDecision({ approved: true, merge: { status: 'approved' } }).approved).toBe(true)
  })
})

describe('F-2 / M-6 fail-closed approval interpretation', () => {
  async function client(result: unknown) {
    vi.resetModules()
    vi.stubGlobal('window', { forgeAI: { merge: { approve: vi.fn(async () => result) } } })
    return (await import('../../../src/app/forge-client')).forgeClient
  }

  it('merge: approved only for approved === true or status === "approved"', async () => {
    expect((await (await client({ approved: true })).approveMerge('w')).approved).toBe(true)
    expect((await (await client({ status: 'approved' })).approveMerge('w')).approved).toBe(true)
    expect((await (await client({ merge: { status: 'approved' } })).approveMerge('w')).approved).toBe(true)
    for (const response of [{ approved: 'yes' }, { approved: 1 }, { status: 'APPROVED' }, { status: 'stale' }, 'approved', true]) {
      const result = await (await client(response)).approveMerge('w')
      expect(result.approved, JSON.stringify(response)).toBe(false)
    }
    expect(await (await client(undefined)).approveMerge('w')).toEqual({ approved: false, reason: 'unrecognized_response' })
  })

  it('verification: approved only when main says approved === true (W {profile, approved, proposed})', () => {
    const profile = { id: 'v', status: 'pending', commands: [] }
    expect(normalizeVerificationProfile({ profile, approved: false, proposed: [] }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile, approved: true, proposed: [] }).approved).toBe(true)
    expect(normalizeVerificationProfile({ profile: { ...profile, status: 'approved' }, approved: false }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile, approved: 'true' }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile: null, approved: true }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile: { ...profile, status: 'approved' } }).approved).toBe(true)
    expect(normalizeVerificationProfile({ profile: { ...profile, status: 'pending_approval' } }).approved).toBe(false)
    expect(normalizeVerificationProfile({ profile, proposed: [{ name: 'lint', executable: 'npx', args: [], timeoutMs: 1000 }] }).proposals).toHaveLength(1)
  })
})

describe('N-2 stale merge re-approve requires a fetched, ready integration', () => {
  const merge: MergeView = {
    id: 'm', approvalId: 'a', status: 'stale', targetBranch: 'main', sourceRef: 's', sourceHeadSha: null, targetHeadSha: null,
    diffHash: null, staleReason: null, mergeCommitSha: null, decidedBy: null, decidedAt: null, executedAt: null,
  }
  it('integration fetch failed (null) => no re-approve', () => {
    expect(mergeActions(null, merge).canApprove).toBe(false)
  })
  it('ready integration => re-approve', () => {
    expect(mergeActions({ status: 'ready' } as IntegrationView, merge)).toMatchObject({ canApprove: true, approveIsReapprove: true })
  })
})

describe('M-3 / M-4 diff headers', () => {
  it('splits unquoted header paths with spaces by symmetry', () => {
    expect(parseGitHeaderPaths('diff --git a/my dir/a b.txt b/my dir/a b.txt')).toEqual(['my dir/a b.txt', 'my dir/a b.txt'])
    expect(parseGitHeaderPaths('diff --git a/x b/y')).toEqual(['x', 'y'])
    expect(parseGitHeaderPaths('diff --git "a/q x" "b/q x"')).toEqual(['q x', 'q x'])
  })

  it('a text file with spaces keeps its path and a binary added file is detected', () => {
    const parsed = parseUnifiedDiff('diff --git a/new pic.png b/new pic.png\nnew file mode 100644\nBinary files /dev/null and b/new pic.png differ\n')
    expect(parsed.files[0]).toMatchObject({ path: 'new pic.png', status: 'added', binary: true })
  })

  it('no phantom line for a complete diff ending in a newline either', () => {
    const lines = parseUnifiedDiff('--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n').files[0].hunks[0].lines
    expect(lines.map((line) => line.kind)).toEqual(['context', 'del', 'add'])
  })
})

describe('N-1 exact timeout', () => {
  it('parses seconds with up to 3 decimals into exact milliseconds', () => {
    expect(parseSecondsToMs('1.5')).toBe(1500)
    expect(parseSecondsToMs('900')).toBe(900_000)
    expect(parseSecondsToMs('1.234')).toBe(1234)
    expect(parseSecondsToMs('1.2345')).toBeNull()
    expect(parseSecondsToMs('-1')).toBeNull()
    expect(parseSecondsToMs('abc')).toBeNull()
  })
  it('validates sub-second budgets against the schema minimum', () => {
    const base = { ...emptyProfileForm(), name: 'n', role: 'r' }
    expect(validateProfileForm({ ...base, timeoutSeconds: '1.5' }).definition?.budgets.timeoutMs).toBe(1500)
    expect(validateProfileForm({ ...base, timeoutSeconds: '0.5' }).errors.timeoutSeconds).toBeTruthy()
  })
})

describe('M-1 feed / recent-events snapshots are throttled', () => {
  it('publishes at most once per 500 ms under an event storm', async () => {
    vi.useFakeTimers()
    vi.resetModules()
    let emit: ((event: unknown) => void) | null = null
    vi.stubGlobal('window', {
      forgeAI: {
        events: {
          onForgeEvent: (listener: (event: unknown) => void) => {
            emit = listener
            return () => {
              emit = null
            }
          },
        },
      },
    })
    const { refreshHub } = await import('../../../src/app/forge-events')
    refreshHub.retain()
    const listener = vi.fn()
    const unsubscribe = refreshHub.subscribeFeed(listener)
    for (let i = 0; i < 1000; i += 1) {
      emit!({ eventId: `e${i}`, type: 'execution:output', workflowId: 'w1', taskId: 't1', agentId: null, payload: {}, sequence: i, occurredAt: i })
    }
    expect(listener).toHaveBeenCalledTimes(1) // leading publish only
    expect(refreshHub.getRecent()).toHaveLength(1)
    vi.advanceTimersByTime(500)
    expect(listener).toHaveBeenCalledTimes(2) // one trailing publish with the latest snapshot
    expect(refreshHub.getRecent().length).toBe(300)
    vi.advanceTimersByTime(5000)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    refreshHub.release()
  })
})
