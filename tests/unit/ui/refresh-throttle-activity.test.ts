import { describe, expect, it, vi } from 'vitest'
import { activityFromEvent, appendActivity, ACTIVITY_FEED_LIMIT } from '../../../src/app/view-models/activity'
import { paginate, needsPaging, pageAfterGrowth, PAGE_THRESHOLD } from '../../../src/app/view-models/paging'
import { refreshKeysForEvent } from '../../../src/app/view-models/refresh'
import { createKeyedThrottle, type Scheduler } from '../../../src/app/view-models/throttle'

describe('refreshKeysForEvent', () => {
  const sorted = (keys: string[]) => [...keys].sort()

  it('workflow events refresh the list, the workflow and its plan; terminal ones the report', () => {
    expect(sorted(refreshKeysForEvent({ type: 'workflow:updated', workflowId: 'w1' }))).toEqual(['plan:w1', 'workflow:w1', 'workflows'])
    expect(refreshKeysForEvent({ type: 'workflow:completed', workflowId: 'w1' })).toContain('report:w1')
  })

  it('task events refresh the board, plan and the task', () => {
    expect(sorted(refreshKeysForEvent({ type: 'task:failed', workflowId: 'w1', taskId: 't1' }))).toEqual(['plan:w1', 'task:t1', 'workflow:w1'])
    expect(refreshKeysForEvent({ type: 'task:attempt_started', workflowId: 'w1', taskId: 't1' })).toContain('task:t1')
  })

  it('assignment events refresh the plan; policy updates refresh the scoped policy', () => {
    expect(refreshKeysForEvent({ type: 'assignment:created', workflowId: 'w1', taskId: 't1' })).toEqual(expect.arrayContaining(['plan:w1', 'task:t1']))
    expect(refreshKeysForEvent({ type: 'assignment:policy_updated', workflowId: 'w1', payload: { scope: 'workflow' } })).toEqual(['policy:w1'])
    expect(refreshKeysForEvent({ type: 'assignment:policy_updated', workflowId: null, payload: { scope: 'global' } })).toEqual(['policy:global'])
  })

  it('profile events refresh profiles only', () => {
    expect(refreshKeysForEvent({ type: 'profile:version_created' })).toEqual(['profiles'])
  })

  it('agent:activity never triggers a re-read (it is streamed); other agent events refresh agents', () => {
    expect(refreshKeysForEvent({ type: 'agent:activity', workflowId: 'w1', taskId: 't1' })).toEqual([])
    expect(refreshKeysForEvent({ type: 'agent:started', workflowId: 'w1' })).toEqual(expect.arrayContaining(['agents:w1', 'workflow:w1']))
  })

  it('message receipt refreshes the workflow and its task timeline', () => {
    expect(sorted(refreshKeysForEvent({ type: 'message:received', workflowId: 'w1', taskId: 't1' }))).toEqual(['task:t1', 'workflow:w1'])
  })

  it('verification:completed refreshes the task, or the integration when there is no task', () => {
    expect(refreshKeysForEvent({ type: 'verification:completed', workflowId: 'w1', taskId: 't1' })).toEqual(expect.arrayContaining(['task:t1', 'workflow:w1']))
    expect(refreshKeysForEvent({ type: 'verification:completed', workflowId: 'w1' })).toContain('integration:w1')
  })

  it('integration and merge events refresh integration, merge, report and approvals', () => {
    expect(refreshKeysForEvent({ type: 'integration:blocked', workflowId: 'w1' })).toEqual(expect.arrayContaining(['integration:w1', 'merge:w1']))
    expect(refreshKeysForEvent({ type: 'merge:completed', workflowId: 'w1' })).toEqual(
      expect.arrayContaining(['merge:w1', 'report:w1', 'approvals', 'workflows'])
    )
  })

  it('approval events refresh history, plan and merge', () => {
    expect(sorted(refreshKeysForEvent({ type: 'approval:completed', workflowId: 'w1' }))).toEqual(['approvals', 'merge:w1', 'plan:w1'])
  })

  it('execution output refreshes logs only; completion also the task', () => {
    expect(refreshKeysForEvent({ type: 'execution:output', taskId: 't1' })).toEqual(['logs:t1'])
    expect(sorted(refreshKeysForEvent({ type: 'execution:completed', taskId: 't1' }))).toEqual(['logs:t1', 'task:t1'])
  })

  it('reads workflowId/taskId from the payload when the envelope lacks them', () => {
    expect(refreshKeysForEvent({ type: 'task:updated', payload: { workflowId: 'w2', taskId: 't2' } })).toEqual(expect.arrayContaining(['workflow:w2', 'task:t2']))
  })

  it('ignores unknown domains', () => {
    expect(refreshKeysForEvent({ type: 'model:usage', workflowId: 'w1' })).toEqual([])
  })
})

function fakeScheduler() {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { at: number; cb: () => void }>()
  const scheduler: Scheduler = {
    setTimeout: (cb, ms) => {
      const id = nextId++
      timers.set(id, { at: now + ms, cb })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
  }
  const advance = (ms: number) => {
    const target = now + ms
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = due[1].at
      due[1].cb()
    }
    now = target
  }
  return { scheduler, advance, pending: () => timers.size }
}

describe('createKeyedThrottle', () => {
  it('runs the first trigger immediately and collapses a burst into one trailing run', () => {
    const { scheduler, advance } = fakeScheduler()
    const fn = vi.fn()
    const throttle = createKeyedThrottle(fn, 500, scheduler)
    throttle.trigger('a')
    expect(fn).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 50; i += 1) throttle.trigger('a')
    expect(fn).toHaveBeenCalledTimes(1)
    advance(499)
    expect(fn).toHaveBeenCalledTimes(1)
    advance(1)
    expect(fn).toHaveBeenCalledTimes(2)
    advance(2000)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('never exceeds one call per key per interval under a sustained storm', () => {
    const { scheduler, advance } = fakeScheduler()
    const calls: number[] = []
    let clock = 0
    const throttle = createKeyedThrottle(() => calls.push(clock), 500, scheduler)
    for (let t = 0; t < 5000; t += 10) {
      clock = t
      throttle.trigger('task:1')
      advance(10)
    }
    for (let i = 1; i < calls.length; i += 1) expect(calls[i] - calls[i - 1]).toBeGreaterThanOrEqual(490)
    expect(calls.length).toBeLessThanOrEqual(11)
    expect(calls.length).toBeGreaterThanOrEqual(9)
  })

  it('throttles keys independently', () => {
    const { scheduler } = fakeScheduler()
    const fn = vi.fn()
    const throttle = createKeyedThrottle(fn, 500, scheduler)
    throttle.trigger('a')
    throttle.trigger('b')
    throttle.trigger('a')
    expect(fn.mock.calls.map((call) => call[0])).toEqual(['a', 'b'])
    expect(throttle.activeKeys()).toBe(2)
  })

  it('dispose cancels pending trailing runs', () => {
    const { scheduler, advance, pending } = fakeScheduler()
    const fn = vi.fn()
    const throttle = createKeyedThrottle(fn, 500, scheduler)
    throttle.trigger('a')
    throttle.trigger('a')
    throttle.dispose()
    expect(pending()).toBe(0)
    advance(1000)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe('activity feed', () => {
  it('builds an entry from agent:activity using the first text field, truncating long text', () => {
    const entry = activityFromEvent({
      type: 'agent:activity',
      eventId: 'e1',
      workflowId: 'w1',
      taskId: 't1',
      agentId: 'a1',
      occurredAt: 5,
      payload: { kind: 'tool', summary: 'x'.repeat(900) },
    })
    expect(entry).toMatchObject({ id: 'e1', kind: 'tool', workflowId: 'w1', taskId: 't1', agentId: 'a1', at: 5 })
    expect(entry?.text.length).toBe(500)
  })

  it('includes task/agent lifecycle events and excludes others', () => {
    expect(activityFromEvent({ type: 'task:failed', eventId: 'e', payload: { reason: 'boom' } })?.text).toBe('boom')
    expect(activityFromEvent({ type: 'workflow:updated', payload: {} })).toBeNull()
  })

  it('appends newest first, de-duplicates and caps', () => {
    let feed = appendActivity([], { id: '1', at: 1, workflowId: null, taskId: null, agentId: null, kind: 'k', text: 'a' })
    feed = appendActivity(feed, { id: '1', at: 1, workflowId: null, taskId: null, agentId: null, kind: 'k', text: 'a' })
    expect(feed).toHaveLength(1)
    for (let i = 2; i < ACTIVITY_FEED_LIMIT + 50; i += 1) {
      feed = appendActivity(feed, { id: String(i), at: i, workflowId: null, taskId: null, agentId: null, kind: 'k', text: '' })
    }
    expect(feed).toHaveLength(ACTIVITY_FEED_LIMIT)
    expect(feed[0].id).toBe(String(ACTIVITY_FEED_LIMIT + 49))
  })
})

describe('paging', () => {
  it('pages only above the threshold', () => {
    expect(needsPaging(PAGE_THRESHOLD)).toBe(false)
    expect(needsPaging(PAGE_THRESHOLD + 1)).toBe(true)
  })

  it('clamps the page and slices correctly', () => {
    const items = Array.from({ length: 1001 }, (_, i) => i)
    const last = paginate(items, 99, 200)
    expect(last).toMatchObject({ page: 5, pageCount: 6, total: 1001, start: 1000, end: 1001 })
    expect(last.items).toEqual([1000])
    expect(paginate(items, -3, 200).items[0]).toBe(0)
    expect(paginate([], 0).pageCount).toBe(1)
  })

  it('follows growing live logs only while the reader is on the newest page', () => {
    expect(pageAfterGrowth(0, 500, 501)).toBe(2)
    expect(pageAfterGrowth(2, 600, 801)).toBe(4)
    expect(pageAfterGrowth(1, 600, 801)).toBe(1)
    expect(pageAfterGrowth(2, 801, 801)).toBe(2)
  })
})
