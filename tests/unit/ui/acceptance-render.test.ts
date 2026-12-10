import { Children, createElement, isValidElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { forgeClient } from '../../../src/app/forge-client'
import type { AgentNav } from '../../../src/app/agent-workspace'
import { ChatView } from '../../../src/views/ChatView'
import { CacheCleanupControls, SettingsView, StorageUsagePanel } from '../../../src/views/SettingsView'
import { ApprovalsScreen } from '../../../src/views/agents/ApprovalsScreen'
import { BoardScreen } from '../../../src/views/agents/BoardScreen'
import { IntegrationScreen } from '../../../src/views/agents/IntegrationScreen'
import { PlanReviewScreen } from '../../../src/views/agents/PlanReviewScreen'
import { ProjectsScreen } from '../../../src/views/agents/ProjectsScreen'
import { TaskDetailScreen } from '../../../src/views/agents/TaskDetailScreen'

const fixture = vi.hoisted(() => new Map<string, unknown>())
const actionState = vi.hoisted(() => ({ calls: 0, planError: null as unknown }))

vi.mock('../../../src/shared/bridge', () => ({ forgeApi: { agent: {} } }))
vi.mock('../../../src/app/forge-events', () => ({
  useActivityFeed: () => [],
  useAction: () => ({
    busy: null,
    error: ++actionState.calls === 2 ? actionState.planError : null,
    setError: vi.fn(),
    run: vi.fn(),
  }),
  useRecentEvents: () => [],
  useRefreshTick: () => 0,
  useAsyncData: (_loader: unknown, key: string | null) => ({
    data: key ? fixture.get(key) ?? null : null,
    error: null,
    loading: false,
    reload: () => undefined,
  }),
}))

const nav: AgentNav = {
  selection: { workflowId: 'workflow-1', projectId: 'project-1', taskId: null },
  go: vi.fn(),
  selectProject: vi.fn(),
  selectTask: vi.fn(),
  selectWorkflow: vi.fn(),
}

const workflow = { id: 'workflow-1', status: 'executing', objective: 'Prepare a release' }

function chat(modelId: string): string {
  return renderToStaticMarkup(createElement(ChatView, {
    selectedAgent: 'opencode',
    selectedModel: modelId,
    onSelectAgent: vi.fn(),
    onSelectModel: vi.fn(),
    activeSession: null,
    onActiveSessionChange: vi.fn(),
    workspace: null,
    onOpenFolder: vi.fn(),
  }))
}

describe('acceptance states rendered by Forge', () => {
  it('gives each selected task its own log component with a pending first page', () => {
    const keys = ['writer', 'verifier'].map(taskId => {
      const props = { nav: { ...nav, selection: { ...nav.selection, taskId } } }
      const screen = TaskDetailScreen(props)
      const logs = Children.toArray(screen.props.children).find(
        child => isValidElement<{ taskId?: string }>(child) && child.props.taskId === taskId,
      )
      if (!isValidElement(logs)) throw new Error('Missing logs for selected task')
      expect(renderToStaticMarkup(createElement(TaskDetailScreen, props))).toContain('Loading logs')
      return logs.key
    })
    expect(keys[0]).not.toBe(keys[1])
  })

  beforeEach(() => {
    fixture.clear()
    actionState.calls = 0
    actionState.planError = null
  })

  it('shows the safe actionable provider usage-limit guidance in the planning error alert', () => {
    const guidance = "The model provider's free usage limit has been reached. Subscribe to Go or switch to a model with available usage, then retry planning."
    fixture.set('projects', [{ id: 'project-1', name: 'Demo', defaultBranch: 'main', repoRemote: null }])
    fixture.set('workflows:project-1', [])
    actionState.planError = { code: 'PROVIDER_ERROR', message: guidance, fieldErrors: {} }

    const markup = renderToStaticMarkup(createElement(ProjectsScreen, { nav }))

    expect(markup).toContain('role="alert"')
    expect(markup).toContain(guidance.replaceAll("'", '&#x27;'))
    expect(markup).toContain('PROVIDER_ERROR')
  })

  it('keeps unrelated provider failures generic in the planning error alert', () => {
    const rawProviderError = 'provider request_token=private-token'
    fixture.set('projects', [{ id: 'project-1', name: 'Demo', defaultBranch: 'main', repoRemote: null }])
    fixture.set('workflows:project-1', [])
    actionState.planError = {
      code: 'PROVIDER_ERROR',
      message: 'Planning failed during generation_failed.',
      fieldErrors: {},
    }

    const markup = renderToStaticMarkup(createElement(ProjectsScreen, { nav }))

    expect(markup).toContain('Planning failed during generation_failed.')
    expect(markup).not.toContain(rawProviderError)
    expect(markup).not.toContain('private-token')
  })

  it('guides failed planning workflows without a plan back to New plan', () => {
    fixture.set('projects', [{ id: 'project-1', name: 'Demo', defaultBranch: 'main', repoRemote: null }])
    fixture.set('workflows:project-1', [{
      id: 'workflow-no-plan',
      projectId: 'project-1',
      objective: 'Add a feature',
      status: 'failed',
      planArtifactId: null,
      baseCommit: 'abc123',
      baseBranch: 'main',
      failureReason: "The model provider's free usage limit has been reached.",
      metadata: null,
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      completedAt: 2,
    }])

    const markup = renderToStaticMarkup(createElement(ProjectsScreen, { nav }))

    expect(markup).toContain('No plan was created. Create a new plan above to try again.')
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*title="This workflow does not have a plan."[^>]*>Plan<\/button>/)
  })

  it('shows the selected registered project and workflow in the project list', () => {
    fixture.set('projects', [{ id: 'project-1', name: 'Demo', defaultBranch: 'main', repoRemote: null }])
    fixture.set('workflows:project-1', [
      { ...workflow, projectId: 'project-1', planArtifactId: 'plan-1', createdAt: 2 },
      { id: 'workflow-older', projectId: 'project-1', status: 'blocked', objective: 'Older blocked workflow', planArtifactId: 'plan-older', createdAt: 1 },
    ])

    const markup = renderToStaticMarkup(createElement(ProjectsScreen, { nav }))

    expect(markup).toContain('class="ag-list-item active" aria-pressed="true"')
    expect(markup).toContain('Demo')
    expect(markup).toContain('class="ag-selected" aria-selected="true"')
    expect(markup).toContain('Prepare a release')
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1)
  })

  it.each([[1, 1, false], [1, 2, true], [2, 2, false]] as const)(
    'shows retry availability for attempt %i of %i',
    (attemptCount, maxAttempts, canRetry) => {
      const availability = vi.spyOn(forgeClient, 'isAvailable').mockReturnValue(true)
      try {
        fixture.set('wf:workflow-1', { workflow, tasks: [
          { id: 'writer', objective: 'Write file', status: 'failed', attemptCount, maxAttempts },
        ] })
        fixture.set('asg:workflow-1', [{ taskId: 'writer', profileVersion: 1, profileSnapshot: { profile: { name: 'Writer' } } }])
        const markup = renderToStaticMarkup(createElement(BoardScreen, { nav }))
        expect(markup).toContain(`attempt ${attemptCount}/${maxAttempts}`)
        expect(markup.includes('>Retry</button>')).toBe(canRetry)
      } finally {
        availability.mockRestore()
      }
    },
  )

  it('keeps a disabled dispatch capability visible on the board', () => {
    fixture.set('wf:workflow-1', { workflow, tasks: [], planFingerprint: 'plan-fingerprint' })
    fixture.set('dispatch:workflow-1', false)
    const markup = renderToStaticMarkup(createElement(BoardScreen, { nav }))
    expect(markup).toContain('Agent dispatch unavailable in this build')
    expect(markup).toContain('execution confirmed')
    expect(markup).toContain('Review plan and assignments')
    expect(markup).not.toContain('Execution started')
  })

  it('shows assignment as the next action before the readiness confirmation', () => {
    fixture.set('plan:workflow-1', {
      workflow: { ...workflow, status: 'awaiting_approval' },
      goal: workflow.objective,
      approved: true,
      dispatchEnabled: false,
      tasks: [{ id: 'task-1', title: 'Write release notes', dependencies: [] }],
      assignments: [],
      unassignedTaskIds: ['task-1'],
      dependencyEdges: [],
    })
    const markup = renderToStaticMarkup(createElement(PlanReviewScreen, { nav }))
    expect(markup).toContain('Assign Write release notes')
    expect(markup).toContain('1 unassigned task')
    expect(markup).toContain('disabled="">Confirm execution readiness')
  })

  it('labels execution authorization in approval history without asserting task activity', () => {
    fixture.set('approvals:workflow-1', [{
      id: 'approval-1',
      status: 'consumed',
      type: 'execution_start',
      decidedAt: 1,
      requestedAt: 1,
      requestedBy: 'user',
      decidedBy: 'user',
      summary: null,
    }])
    const markup = renderToStaticMarkup(createElement(ApprovalsScreen, { nav }))
    expect(markup).toContain('Execution authorization')
    expect(markup).toContain('Approval status')
    expect(markup).toContain('>used<')
    expect(markup).not.toContain('Execution started')
  })

  it('reports an unavailable selection and unknown price without a free badge', () => {
    fixture.set('chat-models', [{
      id: 'opencode/some-model',
      name: 'Some Model',
      providerId: 'opencode',
      isFree: true,
      pricing: 'unknown',
      cost: { input: 0, output: 0 },
    }])
    const selected = chat('opencode/some-model')
    expect(selected).toContain('Price unknown')
    expect(selected).not.toContain('>Free<')
    const unavailable = chat('opencode/retired')
    expect(unavailable).toContain('opencode/retired')
    expect(unavailable).toContain('Unavailable')
    expect(unavailable).toContain('Choose an available model')
    expect(unavailable).not.toContain('Some Model')
  })

  it('shows OpenCode as available while Codex and Gemini integrations remain planned', () => {
    const markup = renderToStaticMarkup(createElement(SettingsView))
    expect(markup).toMatch(/<div class="row-name">OpenCode<\/div>.*?<span class="badge badge-primary">Available<\/span>/)
    expect(markup).toMatch(/<div class="row-name">OpenAI Codex<\/div>.*?<span class="badge badge-planned">Milestone 4<\/span>/)
    expect(markup).toMatch(/<div class="row-name">Gemini<\/div>.*?<span class="badge badge-planned">Milestone 5<\/span>/)
  })

  it('describes local SQLite and workspace persistence without claiming it is future work', () => {
    const markup = renderToStaticMarkup(createElement(SettingsView))
    expect(markup).toContain('Chat and workflow data are stored locally in SQLite.')
    expect(markup).toContain('Recent workspace locations are stored on this device.')
    expect(markup).toContain('Artifacts and OpenCode data are also kept locally and can grow over time.')
    expect(markup).toContain('This estimate covers Forge&#x27;s local profile only; it does not include workspace folders.')
    expect(markup).toContain('Measuring Forge profile size…')
    expect(markup).toContain('Measuring…')
    expect(markup).toContain('aria-live="polite"')
    expect(markup).not.toContain('Preferences storage arrives with SQLite in Milestone 8')
  })

  it('renders the scoped storage estimate, categories, partial status and accessible refresh affordance', () => {
    const markup = renderToStaticMarkup(createElement(StorageUsagePanel, {
      usage: {
        totalBytes: 1_048_576,
        categories: { 'database-and-logs': 10, artifacts: 20, opencode: 30, other: 40 },
        scannedFiles: 4,
        incomplete: true,
        generatedAt: 0,
      },
      state: 'ready',
      onRefresh: vi.fn(),
    }))

    expect(markup).toContain('1.0 MB')
    expect(markup).toContain('scan is partial')
    expect(markup).toContain('Database and logs')
    expect(markup).toContain('Artifacts')
    expect(markup).toContain('OpenCode data')
    expect(markup).toContain('Other profile files')
    expect(markup).toContain('role="status" aria-live="polite"')
    expect(markup).toContain('class="btn btn-sm"')
    expect(markup).toContain('Refresh Forge profile size estimate')
  })

  it('shows a retry action when profile measurement fails', () => {
    const markup = renderToStaticMarkup(createElement(StorageUsagePanel, {
      usage: null,
      state: 'error',
      onRefresh: vi.fn(),
    }))

    expect(markup).toContain('Forge profile size is unavailable.')
    expect(markup).toContain('Retry measurement')
    expect(markup).toContain('role="status" aria-live="polite"')
  })

  it('offers cache removal only after a nonempty preview and labels the reduction as an estimate', () => {
    const actions = { onPreview: vi.fn(), onConfirm: vi.fn(), onCancel: vi.fn() }
    const preview = { scope: 'chromium-http-cache' as const, previewId: 'preview-1', estimatedBytes: 2048, expiresAt: 100 }
    const render = (state: Parameters<typeof CacheCleanupControls>[0]['state']) =>
      renderToStaticMarkup(createElement(CacheCleanupControls, { state, ...actions }))
    for (const phase of ['idle', 'measuring', 'clearing', 'expired', 'previewError', 'clearError'] as const) {
      expect(render({ phase })).not.toContain('>Clear network cache<')
    }
    const empty = render({ phase: 'preview', preview: { ...preview, estimatedBytes: 0 } })
    expect(empty).toContain('network cache is empty')
    expect(empty).not.toContain('>Clear network cache<')
    const ready = render({ phase: 'preview', preview })
    expect(ready).toContain('Clear an estimated 2.0 KB')
    expect(ready).toContain('>Cancel<')
    expect(ready).toContain('>Clear network cache<')
    const done = render({ phase: 'done', result: {
      scope: 'chromium-http-cache', estimatedBeforeBytes: 2048, observedAfterBytes: 1024, estimatedFreedBytes: 1024,
    } })
    expect(done).toContain('Estimated reduction: 1.0 KB. Remaining cache: 1.0 KB.')
    expect(done).not.toContain('>Clear network cache<')
    expect(render({ phase: 'done', result: {
      scope: 'chromium-http-cache', estimatedBeforeBytes: 2048, observedAfterBytes: null, estimatedFreedBytes: null,
    } })).toContain('Cache cleared. The remaining size could not be measured.')
  })

  it('announces a refresh while retaining the last measured profile snapshot', () => {
    const markup = renderToStaticMarkup(createElement(StorageUsagePanel, {
      usage: {
        totalBytes: 10,
        categories: { 'database-and-logs': 10, artifacts: 0, opencode: 0, other: 0 },
        scannedFiles: 1,
        incomplete: false,
        generatedAt: 0,
      },
      state: 'loading',
      onRefresh: vi.fn(),
    }))

    expect(markup).toContain('10 B')
    expect(markup).toContain('Refreshing Forge profile estimate…')
    expect(markup).toContain('disabled=""')
  })

  it('renders an unconfirmed merge when approval history lacks a merge commit', () => {
    fixture.set('int:workflow-1', { status: 'merged', overlaps: [], conflicts: [], mergeOrder: [] })
    fixture.set('merge:workflow-1', { id: 'merge-1', status: 'consumed', mergeCommitSha: null })
    const markup = renderToStaticMarkup(createElement(IntegrationScreen, { nav }))
    expect(markup).toContain('Merge outcome unconfirmed')
    expect(markup).not.toMatch(/>merged[.<]/i)
  })
})
