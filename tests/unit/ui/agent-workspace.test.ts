import { describe, expect, it, vi } from 'vitest'
import {
  defaultProjectSelection,
  defaultWorkflowSelection,
  reconcileProjectSelection,
  reconcileWorkflowSelection,
} from '../../../src/app/agent-workspace'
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
    expect(defaultProjectSelection([], 'removed')).toBeNull()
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
    expect(defaultWorkflowSelection([], 'removed')).toBeNull()
  })

  it('applies null when the selected project no longer exists', () => {
    const select = vi.fn()
    reconcileProjectSelection([], 'removed', select)
    expect(select).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('applies null when the selected workflow no longer exists', () => {
    const select = vi.fn()
    reconcileWorkflowSelection([], 'removed', select)
    expect(select).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('preserves a valid project and workflow without redundant selection updates', () => {
    const selectProject = vi.fn()
    const selectWorkflow = vi.fn()
    reconcileProjectSelection([{ id: 'project-1', lastOpenedAt: 2 }], 'project-1', selectProject)
    reconcileWorkflowSelection([{ id: 'workflow-1', createdAt: 2 }], 'workflow-1', selectWorkflow)
    expect(selectProject).not.toHaveBeenCalled()
    expect(selectWorkflow).not.toHaveBeenCalled()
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
