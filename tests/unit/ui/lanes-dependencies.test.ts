import { describe, expect, it } from 'vitest'
import { BOARD_LANES, groupTasksByLane, isRetryable, laneForStatus } from '../../../src/app/view-models/lanes'
import { computeDependencyLevels, dependentsOf } from '../../../src/app/view-models/dependencies'

describe('board lanes', () => {
  it('maps every board status to its own lane, assigned to running, unknown to pending', () => {
    for (const lane of BOARD_LANES) expect(laneForStatus(lane)).toBe(lane)
    expect(laneForStatus('assigned')).toBe('running')
    expect(laneForStatus('weird')).toBe('pending')
    expect(laneForStatus(null)).toBe('pending')
  })

  it('groups tasks into all nine lanes (empty lanes present) sorted by priority desc then id', () => {
    const lanes = groupTasksByLane([
      { id: 'b', status: 'running', priority: 1 },
      { id: 'a', status: 'running', priority: 1 },
      { id: 'c', status: 'running', priority: 5 },
      { id: 'd', status: 'assigned', priority: 0 },
      { id: 'e', status: 'failed' },
      { id: 'f', status: 'completed' },
    ])
    expect(Object.keys(lanes)).toEqual([...BOARD_LANES])
    expect(lanes.running.map((task) => task.id)).toEqual(['c', 'a', 'b', 'd'])
    expect(lanes.failed.map((task) => task.id)).toEqual(['e'])
    expect(lanes.completed.map((task) => task.id)).toEqual(['f'])
    expect(lanes.pending).toEqual([])
    expect(lanes.review).toEqual([])
  })

  it('never loses a task', () => {
    const tasks = ['pending', 'ready', 'assigned', 'running', 'awaiting_approval', 'blocked', 'review', 'completed', 'failed', 'cancelled', 'x'].map(
      (status, index) => ({ id: String(index), status })
    )
    const lanes = groupTasksByLane(tasks)
    expect(Object.values(lanes).reduce((sum, lane) => sum + lane.length, 0)).toBe(tasks.length)
  })

  it('offers retry only for failed tasks', () => {
    expect(isRetryable('failed')).toBe(true)
    for (const status of ['completed', 'cancelled', 'running', 'review', null]) expect(isRetryable(status)).toBe(false)
  })
})

describe('dependency levels', () => {
  it('layers a diamond graph', () => {
    const result = computeDependencyLevels([
      { id: 'd', dependencies: ['b', 'c'] },
      { id: 'b', dependencies: ['a'] },
      { id: 'c', dependencies: ['a'] },
      { id: 'a', dependencies: [] },
    ])
    expect(result.levels).toEqual([['a'], ['b', 'c'], ['d']])
    expect(result.cyclic).toEqual([])
    expect(result.missing).toEqual([])
  })

  it('puts a task at max(prereq level)+1 even when prerequisites are on different levels', () => {
    const result = computeDependencyLevels([
      { id: 'a', dependencies: [] },
      { id: 'b', dependencies: ['a'] },
      { id: 'c', dependencies: ['a', 'b'] },
    ])
    expect(result.levels).toEqual([['a'], ['b'], ['c']])
  })

  it('reports cycles (including self-dependencies) and tasks downstream of them', () => {
    const result = computeDependencyLevels([
      { id: 'a', dependencies: [] },
      { id: 'x', dependencies: ['y'] },
      { id: 'y', dependencies: ['x'] },
      { id: 'z', dependencies: ['y'] },
      { id: 's', dependencies: ['s'] },
    ])
    expect(result.levels).toEqual([['a']])
    expect(result.cyclic).toEqual(['s', 'x', 'y', 'z'])
  })

  it('reports unknown dependencies and ignores them for layering', () => {
    const result = computeDependencyLevels([{ id: 'a', dependencies: ['ghost'] }])
    expect(result.levels).toEqual([['a']])
    expect(result.missing).toEqual([{ taskId: 'a', dependsOn: 'ghost' }])
  })

  it('builds the reverse dependency map', () => {
    const map = dependentsOf([
      { id: 'a', dependencies: [] },
      { id: 'b', dependencies: ['a'] },
      { id: 'c', dependencies: ['a'] },
    ])
    expect(map.get('a')).toEqual(['b', 'c'])
  })
})
