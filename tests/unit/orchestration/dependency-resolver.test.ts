import { describe, expect, it } from 'vitest'
import { validateTaskDependencies } from '../../../electron/orchestration/dependency-resolver'

describe('dependency resolver', () => {
  it('accepts a valid acyclic graph', () => {
    const result = validateTaskDependencies([
      { id: 'a', workflowId: 'wf-1', dependencies: [] },
      { id: 'b', workflowId: 'wf-1', dependencies: ['a'] },
      { id: 'c', workflowId: 'wf-1', dependencies: ['a', 'b'] },
    ])
    expect(result).toEqual({ valid: true, issues: [] })
  })

  it('reports duplicate, self, missing, duplicate dependency, cross-workflow, and cycle issues deterministically', () => {
    const result = validateTaskDependencies([
      { id: 'b', workflowId: 'wf-1', dependencies: ['c'] },
      { id: 'c', workflowId: 'wf-1', dependencies: ['b'] },
      { id: 'a', workflowId: 'wf-1', dependencies: ['a', 'missing', 'missing', 'x', 'x'] },
      { id: 'a', workflowId: 'wf-1', dependencies: [] },
      { id: 'x', workflowId: 'wf-2', dependencies: [] },
    ], 'wf-1')

    expect(result.valid).toBe(false)
    expect(result.issues).toEqual([
      'Dependency cycle detected among: b, c.',
      'Duplicate task id "a".',
      'Task "a" depends on cross-workflow task "x".',
      'Task "a" depends on itself.',
      'Task "a" depends on missing task "missing".',
      'Task "a" lists dependency "missing" more than once.',
      'Task "a" lists dependency "x" more than once.',
      'Task "x" belongs to workflow "wf-2", not "wf-1".',
    ])
  })

  it('detects a longer cycle without false positives on converging edges', () => {
    const result = validateTaskDependencies([
      { id: 'a', dependencies: [] },
      { id: 'b', dependencies: ['a'] },
      { id: 'c', dependencies: ['a'] },
      { id: 'd', dependencies: ['b', 'c'] },
    ])
    expect(result.valid).toBe(true)

    const cyclic = validateTaskDependencies([
      { id: 'a', dependencies: ['c'] },
      { id: 'b', dependencies: ['a'] },
      { id: 'c', dependencies: ['b'] },
    ])
    expect(cyclic.issues).toEqual(['Dependency cycle detected among: a, b, c.'])
  })
})
