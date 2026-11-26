import { describe, expect, it } from 'vitest'
import { computeDoomed, computeReadySet, DEPENDENCY_BLOCK_PREFIX, type ReadySetTask } from '../../../electron/orchestration/ready-set'
import type { TaskStatus } from '../../../src/shared/domain'

function t(id: string, status: TaskStatus, dependencies: string[] = [], extra: Partial<ReadySetTask> = {}): ReadySetTask {
  return { id, status, dependencies, priority: 0, createdAt: 1, ...extra }
}

describe('computeReadySet', () => {
  it('promotes roots, keeps dependents pending until every dependency completed (diamond)', () => {
    //   a
    //  / \
    // b   c
    //  \ /
    //   d
    const initial = [t('a', 'pending'), t('b', 'pending', ['a']), t('c', 'pending', ['a']), t('d', 'pending', ['b', 'c'])]
    let result = computeReadySet(initial)
    expect(result.promote).toEqual([{ taskId: 'a', from: 'pending' }])
    expect(result.block).toEqual([])
    expect(result.ready.map((task) => task.id)).toEqual(['a'])

    result = computeReadySet([t('a', 'completed'), t('b', 'pending', ['a']), t('c', 'pending', ['a']), t('d', 'pending', ['b', 'c'])])
    expect(result.promote.map((p) => p.taskId)).toEqual(['b', 'c'])

    // only one side of the diamond completed: d must keep waiting
    result = computeReadySet([t('a', 'completed'), t('b', 'completed', ['a']), t('c', 'running', ['a']), t('d', 'pending', ['b', 'c'])])
    expect(result.promote).toEqual([])
    expect(result.ready).toEqual([])

    // review is not completion
    result = computeReadySet([t('a', 'completed'), t('b', 'completed', ['a']), t('c', 'review', ['a']), t('d', 'pending', ['b', 'c'])])
    expect(result.promote).toEqual([])

    result = computeReadySet([t('a', 'completed'), t('b', 'completed', ['a']), t('c', 'completed', ['a']), t('d', 'pending', ['b', 'c'])])
    expect(result.promote).toEqual([{ taskId: 'd', from: 'pending' }])
  })

  it('blocks dependents of failed or cancelled tasks with a reason; does not touch unrelated tasks', () => {
    const result = computeReadySet([
      t('a', 'failed'),
      t('b', 'cancelled'),
      t('c', 'pending', ['a']),
      t('d', 'pending', ['b']),
      t('e', 'pending'),
      t('f', 'ready', ['a']),
    ])
    expect(result.block).toEqual(
      expect.arrayContaining([
        { taskId: 'c', from: 'pending', reason: `${DEPENDENCY_BLOCK_PREFIX}a is failed` },
        { taskId: 'd', from: 'pending', reason: `${DEPENDENCY_BLOCK_PREFIX}b is cancelled` },
        { taskId: 'f', from: 'ready', reason: `${DEPENDENCY_BLOCK_PREFIX}a is failed` },
      ])
    )
    expect(result.block).toHaveLength(3)
    expect(result.promote).toEqual([{ taskId: 'e', from: 'pending' }])
    expect(result.ready.map((task) => task.id)).toEqual(['e'])
  })

  it('a diamond with one failed branch blocks the join, never runs it', () => {
    const result = computeReadySet([
      t('a', 'completed'),
      t('b', 'failed', ['a']),
      t('c', 'completed', ['a']),
      t('d', 'pending', ['b', 'c']),
    ])
    expect(result.block).toEqual([{ taskId: 'd', from: 'pending', reason: `${DEPENDENCY_BLOCK_PREFIX}b is failed` }])
    expect(result.ready).toEqual([])
  })

  it('blocks transitively in ONE evaluation: every descendant of a failed task is blocked', () => {
    const result = computeReadySet([
      t('a', 'failed'),
      t('b', 'pending', ['a']),
      t('c', 'pending', ['b']),
      t('d', 'ready', ['c']),
      t('e', 'pending', ['ghost']),
      t('f', 'pending', ['e']),
      t('ok', 'pending'),
    ])
    const blocked = Object.fromEntries(result.block.map((b) => [b.taskId, b.reason]))
    expect(Object.keys(blocked).sort()).toEqual(['b', 'c', 'd', 'e', 'f'])
    expect(blocked.b).toBe(`${DEPENDENCY_BLOCK_PREFIX}a is failed`)
    expect(blocked.c).toMatch(/^dependency:b is blocked/)
    expect(blocked.d).toMatch(/^dependency:c is blocked/)
    expect(blocked.f).toMatch(/^dependency:e is blocked/)
    expect(result.promote).toEqual([{ taskId: 'ok', from: 'pending' }])
  })

  it('an already dependency-blocked task blocks its dependents; a manual retry of the root un-dooms the chain', () => {
    const doomed = computeDoomed([
      t('a', 'failed'),
      t('b', 'blocked', ['a'], { failureReason: `${DEPENDENCY_BLOCK_PREFIX}a is failed` }),
      t('c', 'pending', ['b']),
    ])
    expect([...doomed.keys()].sort()).toEqual(['b', 'c'])

    const afterRetry = computeReadySet([
      t('a', 'ready'),
      t('b', 'blocked', ['a'], { failureReason: `${DEPENDENCY_BLOCK_PREFIX}a is failed` }),
      t('c', 'pending', ['b']),
    ])
    expect(afterRetry.block).toEqual([])
    expect(afterRetry.promote).toEqual([]) // b waits for a to complete, then is promoted
    expect(computeDoomed([t('a', 'running'), t('b', 'pending', ['a'])]).size).toBe(0)
  })

  it('blocks on missing dependencies', () => {
    const result = computeReadySet([t('a', 'pending', ['ghost'])])
    expect(result.block).toEqual([{ taskId: 'a', from: 'pending', reason: `${DEPENDENCY_BLOCK_PREFIX}ghost is missing` }])
  })

  it('unblocks only dependency-blocked tasks once dependencies complete (e.g. after a manual retry)', () => {
    const result = computeReadySet([
      t('a', 'completed'),
      t('b', 'blocked', ['a'], { failureReason: `${DEPENDENCY_BLOCK_PREFIX}a is failed` }),
      t('c', 'blocked', ['a'], { failureReason: 'awaiting human input' }),
    ])
    expect(result.promote).toEqual([{ taskId: 'b', from: 'blocked' }])
  })

  it('orders candidates deterministically: priority desc, createdAt asc, id asc', () => {
    const tasks = [
      t('z', 'ready', [], { priority: 1, createdAt: 5 }),
      t('y', 'ready', [], { priority: 5, createdAt: 9 }),
      t('x', 'pending', [], { priority: 1, createdAt: 5 }),
      t('w', 'assigned', [], { priority: 1, createdAt: 2 }),
      t('v', 'running', [], { priority: 99 }),
    ]
    const ids = computeReadySet(tasks).ready.map((task) => task.id)
    expect(ids).toEqual(['y', 'w', 'x', 'z'])
    expect(computeReadySet([...tasks].reverse()).ready.map((task) => task.id)).toEqual(ids)
  })
})
