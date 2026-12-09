import { describe, expect, it } from 'vitest'
import { defaultProjectSelection, defaultWorkflowSelection } from '../../../src/app/agent-workspace'
import { isAsyncLoadPending } from '../../../src/app/forge-events'

describe('Agent Workspace default selection', () => {
  it('chooses the most recently opened registered project and keeps a valid explicit choice', () => {
    const projects = [
      { id: 'older', lastOpenedAt: 10 },
      { id: 'recent', lastOpenedAt: 20 },
    ]

    expect(defaultProjectSelection(projects, null)).toBe('recent')
    expect(defaultProjectSelection(projects, 'older')).toBe('older')
    expect(defaultProjectSelection(projects, 'removed')).toBe('recent')
    expect(defaultProjectSelection([], null)).toBeNull()
  })

  it('chooses the newest workflow and keeps a valid explicit choice', () => {
    const workflows = [
      { id: 'older', createdAt: 10 },
      { id: 'newest', createdAt: 20 },
    ]

    expect(defaultWorkflowSelection(workflows, null)).toBe('newest')
    expect(defaultWorkflowSelection(workflows, 'older')).toBe('older')
    expect(defaultWorkflowSelection(workflows, 'removed')).toBe('newest')
    expect(defaultWorkflowSelection([], null)).toBeNull()
  })
})

describe('async screen loading state', () => {
  it('reports pending before the first effect has started the loader', () => {
    expect(isAsyncLoadPending('projects', null, false)).toBe(true)
    expect(isAsyncLoadPending('projects', 'older-key', false)).toBe(true)
    expect(isAsyncLoadPending('projects', 'projects', true)).toBe(true)
    expect(isAsyncLoadPending('projects', 'projects', false)).toBe(false)
    expect(isAsyncLoadPending(null, null, false)).toBe(false)
  })
})
