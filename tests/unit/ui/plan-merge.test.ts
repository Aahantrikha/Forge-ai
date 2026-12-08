import { describe, expect, it } from 'vitest'
import { mergeActions, mergeExecutionNotice } from '../../../src/app/view-models/merge'
import { normalizeMerge, type IntegrationView, type MergeView } from '../../../src/app/view-models/contract'
import { assignmentState, createProfileVersionLoader, dispatchStatus, executionStartNotice, planActions, policyDraftForWorkflow, policyToForm, validateGoal, validatePolicyForm, validateReason, validateRevokeReason } from '../../../src/app/view-models/plan'
import type { AgentProfileVersionSummary, PlanReadModel, PlanTaskOwnership, Workflow, WorkflowStartExecutionResult, WorkflowStatus } from '../../../src/shared/domain'

const OWNER: PlanTaskOwnership = {
  taskId: 't1',
  assignmentId: 'a1',
  profileId: 'p1',
  profileName: 'Backend',
  profileRole: 'backend-engineer',
  profileVersion: 4,
  mode: 'assisted',
  source: 'ai_suggestion_accepted',
  createdAt: 1,
}

describe('assignmentState (suggested role vs actual assignment, G-2)', () => {
  it('unassigned keeps the suggestion advisory and labels the task Unassigned', () => {
    const state = assignmentState('backend-engineer', null)
    expect(state).toEqual({
      kind: 'unassigned',
      suggestedLabel: 'Suggested role: backend-engineer',
      assignedLabel: 'Unassigned',
      roleMatches: null,
      modeLabel: null,
    })
  })

  it('assigned shows profile@version, never the suggested role, plus the mode', () => {
    const state = assignmentState('backend-engineer', OWNER)
    expect(state.assignedLabel).toBe('Backend@v4')
    expect(state.assignedLabel).not.toContain('backend-engineer')
    expect(state.roleMatches).toBe(true)
    expect(state.modeLabel).toBe('Accepted suggestion')
  })

  it('flags a role mismatch and handles a missing suggestion', () => {
    expect(assignmentState('tester', OWNER).roleMatches).toBe(false)
    const none = assignmentState('  ', OWNER)
    expect(none.roleMatches).toBeNull()
    expect(none.suggestedLabel).toBe('No suggested role')
  })
})

function plan(status: WorkflowStatus, overrides: Partial<PlanReadModel> = {}) {
  return {
    workflow: { status } as Workflow,
    approved: false,
    dispatchEnabled: true,
    executionApproved: false,
    unassignedTaskIds: [] as string[],
    approval: null,
    ...overrides,
  } as Pick<PlanReadModel, 'workflow' | 'approved' | 'executionApproved' | 'unassignedTaskIds' | 'approval' | 'dispatchEnabled'>
}

describe('planActions mirrors main preconditions', () => {
  it('awaiting approval and not approved: approve + reject only', () => {
    const actions = planActions(plan('awaiting_approval'))
    expect(actions).toMatchObject({ canApprove: true, canReject: true, canStart: false, canRenew: false, canEditAssignments: true })
    expect(actions.gate).toBe('Plan needs approval.')
  })

  it('a non-current approval asks for re-approval', () => {
    const actions = planActions(
      plan('awaiting_approval', {
        approval: { approvalId: 'x', status: 'approved', planFingerprint: 'f', decidedBy: 'u', decidedAt: 1, expiresAt: null, current: false },
      })
    )
    expect(actions.canApprove).toBe(true)
    expect(actions.gate).toMatch(/approve again/)
  })

  it('reports unassigned tasks and gates confirmation until all assignments are present', () => {
    const unassigned = planActions(plan('awaiting_approval', { approved: true, unassignedTaskIds: ['a', 'b'] }))
    expect(unassigned).toMatchObject({ canApprove: false, canReject: true, canStart: false })
    expect(unassigned.gate).toContain('Assign 2 remaining tasks')
    const ready = planActions(plan('awaiting_approval', { approved: true }))
    expect(ready).toMatchObject({ canStart: true, gate: 'Plan approved and tasks assigned. Confirm execution to proceed.' })
    const readinessOnly = planActions(plan('awaiting_approval', { approved: true, dispatchEnabled: false }))
    expect(readinessOnly.canStart).toBe(true)
    expect(readinessOnly.gate).toContain('Dispatch is unavailable in this build.')
  })

  it('started without execution approval: renew only', () => {
    for (const status of ['executing', 'paused', 'blocked'] as WorkflowStatus[]) {
      const actions = planActions(plan(status, { approved: true, executionApproved: false }))
      expect(actions).toMatchObject({ canApprove: false, canReject: false, canStart: false, canRenew: true, canEditAssignments: true })
    }
    expect(planActions(plan('executing', { approved: true, executionApproved: true })).canRenew).toBe(false)
  })

  it('terminal and planning states allow nothing', () => {
    for (const status of ['completed', 'failed', 'cancelled', 'planning', 'integration_review', 'awaiting_merge_approval'] as WorkflowStatus[]) {
      const actions = planActions(plan(status, { approved: true }))
      expect(actions).toMatchObject({ canApprove: false, canReject: false, canStart: false, canRenew: false, canEditAssignments: false })
    }
  })
})

describe('execution capability and start feedback', () => {
  const result = {
    started: true,
    workflow: { status: 'executing' } as Workflow,
    readyTaskIds: ['task-1', 'task-2'],
    blockedTaskIds: ['task-3'],
    dispatchEnabled: true,
    dispatchedCount: 0,
    note: 'Execution started: optimistic legacy copy',
  } satisfies WorkflowStartExecutionResult

  it('warns when dispatch is disabled even if the result has optimistic copy or a conflicting count', () => {
    const notice = executionStartNotice({ ...result, dispatchEnabled: false, dispatchedCount: 1 })
    expect(notice).toMatchObject({ tone: 'warn' })
    expect(notice.text).toContain('Execution readiness confirmed.')
    expect(notice.text).toContain('2 ready, 1 blocked.')
    expect(notice.text).not.toContain('Execution started')
  })

  it('reports confirmation without dispatch and only celebrates a positive authoritative dispatch count', () => {
    expect(executionStartNotice(result)).toMatchObject({ tone: 'info', text: expect.stringContaining('No tasks dispatched yet.') })
    expect(executionStartNotice({ ...result, dispatchedCount: 1 }))
      .toMatchObject({ tone: 'good', text: expect.stringContaining('1 task dispatched.') })
  })

  it('preserves assignment refusal and distinguishes unavailable from unknown in the board capability', () => {
    expect(executionStartNotice({ started: false, reason: 'unassigned_tasks', dispatchEnabled: true, unassignedTasks: [] }))
      .toMatchObject({ tone: 'warn', text: expect.stringContaining('Assign every remaining task') })
    expect(dispatchStatus(false, false)).toMatchObject({ tone: 'warn', text: expect.stringContaining('unavailable') })
    expect(dispatchStatus(undefined, false)).toMatchObject({ tone: 'info', text: expect.stringContaining('unknown') })
    expect(dispatchStatus(true, false)).toMatchObject({ tone: 'info', text: expect.stringContaining('enabled') })
  })
})

describe('input validation', () => {
  it('keeps P2 versions when a slower P1 version request resolves last', async () => {
    const pending = new Map<string, (versions: AgentProfileVersionSummary[]) => void>()
    const shown: string[] = []
    const errors: unknown[] = []
    const version = (profileId: string, name: string): AgentProfileVersionSummary => ({
      profileId, version: 1, name, role: 'backend-engineer', definitionHash: '0'.repeat(64), createdAt: 1,
    })
    const loader = createProfileVersionLoader(
      (id) => new Promise((resolve) => pending.set(id, resolve)),
      (versions) => { shown.splice(0, shown.length, ...versions.map((item) => item.name)) },
      (error) => errors.push(error)
    )
    loader.select('P1')
    loader.select('P2')
    pending.get('P2')?.([version('P2', 'B version')])
    await Promise.resolve()
    pending.get('P1')?.([version('P1', 'A version')])
    await Promise.resolve()
    expect(shown).toEqual(['B version'])
    expect(errors).toEqual([])
  })

  it('never applies an unsaved assignment policy draft to a different workflow', () => {
    const edited = { mode: 'manual' as const, allowedProfileIds: ['profile-a'], requireRoleMatch: true, maxAutoAssignmentsPerProfile: '2' }
    const draft = { workflowId: 'workflow-a', form: edited }
    expect(policyDraftForWorkflow('workflow-a', draft)).toBe(edited)
    expect(policyDraftForWorkflow('workflow-b', draft)).toBeNull()
  })

  it('goal: required, max 2000 characters after trimming', () => {
    expect(validateGoal('   ')).toBeTruthy()
    expect(validateGoal('a'.repeat(2000))).toBeNull()
    expect(validateGoal(` ${'a'.repeat(2000)} `)).toBeNull()
    expect(validateGoal('a'.repeat(2001))).toMatch(/2000/)
  })

  it('reasons: required and bounded', () => {
    expect(validateReason('')).toBeTruthy()
    expect(validateReason('ok')).toBeNull()
    expect(validateReason('x'.repeat(501))).toBeTruthy()
    expect(validateRevokeReason('x'.repeat(500))).toBeNull()
  })

  it('policy form: converts, de-duplicates and bounds the cap', () => {
    const base = policyToForm({ mode: 'automatic', allowedProfileIds: ['a'], requireRoleMatch: true, maxAutoAssignmentsPerProfile: 2 })
    expect(base.maxAutoAssignmentsPerProfile).toBe('2')
    expect(validatePolicyForm({ ...base, allowedProfileIds: ['a', 'a', 'b'] }).policy).toEqual({
      mode: 'automatic',
      allowedProfileIds: ['a', 'b'],
      requireRoleMatch: true,
      maxAutoAssignmentsPerProfile: 2,
    })
    expect(validatePolicyForm({ ...base, maxAutoAssignmentsPerProfile: '0' }).error).toBeTruthy()
    expect(validatePolicyForm({ ...base, maxAutoAssignmentsPerProfile: '1001' }).error).toBeTruthy()
    expect(validatePolicyForm({ ...base, maxAutoAssignmentsPerProfile: '2.5' }).error).toBeTruthy()
  })
})

const READY: IntegrationView = {
  runId: 'r',
  status: 'ready',
  branch: 'forge/int',
  baseCommit: 'b',
  headCommit: 'h',
  diffHash: 'd',
  mergeOrder: [],
  mergedTasks: [],
  overlaps: [],
  conflicts: [],
  verification: null,
  failureReason: null,
}

function merge(status: string, extra: Partial<MergeView> = {}): MergeView {
  return {
    id: 'm',
    approvalId: 'ap',
    status,
    targetBranch: 'main',
    sourceRef: 'forge/int',
    sourceHeadSha: 'a'.repeat(40),
    targetHeadSha: 'b'.repeat(40),
    diffHash: 'c'.repeat(64),
    staleReason: null,
    mergeCommitSha: null,
    decidedBy: null,
    decidedAt: null,
    executedAt: null,
    ...extra,
  }
}

describe('mergeActions', () => {
  it('no proposal: approve only when integration is ready', () => {
    expect(mergeActions(READY, null)).toMatchObject({ canApprove: true, canExecute: false, canReject: false })
    expect(mergeActions({ ...READY, status: 'conflict' }, null)).toMatchObject({ canApprove: false, canExecute: false })
    expect(mergeActions(null, null).canApprove).toBe(false)
  })

  it('pending: approve or reject; approved: execute or reject', () => {
    expect(mergeActions(READY, merge('pending'))).toMatchObject({ canApprove: true, canExecute: false, canReject: true })
    expect(mergeActions(READY, merge('approved'))).toMatchObject({ canApprove: false, canExecute: true, canReject: true })
  })

  it('stale: shown clearly, execute blocked, re-approve offered', () => {
    const actions = mergeActions(READY, merge('stale', { staleReason: 'target branch moved' }))
    expect(actions).toMatchObject({ stale: true, canExecute: false, canApprove: true, approveIsReapprove: true, tone: 'bad' })
    expect(actions.explanation).toContain('target branch moved')
  })

  it('consumed / rejected / unknown offer nothing', () => {
    for (const status of ['consumed', 'rejected', 'mystery']) {
      expect(mergeActions(READY, merge(status))).toMatchObject({ canApprove: false, canExecute: false, canReject: false })
    }
    expect(mergeActions(READY, merge('consumed', { mergeCommitSha: 'f'.repeat(40) })))
      .toMatchObject({ label: 'Merged', tone: 'good', explanation: expect.stringContaining('ffffffffffff') })
  })

  it('keeps closed approval or integration labels unconfirmed without valid merge evidence on the record', () => {
    for (const status of ['consumed', 'merged']) {
      for (const mergeCommitSha of [null, '', 'placeholder', '0'.repeat(40)]) {
        const result = mergeActions(READY, merge(status, { mergeCommitSha }))
        expect(result).toMatchObject({ label: 'Merge outcome unconfirmed', tone: 'warn', confirmedMerged: false })
      }
    }
    const oldMerge = normalizeMerge({ approval: merge('consumed'), result: { mergeSha: 'a'.repeat(40) } })
    expect(oldMerge?.mergeCommitSha).toBeNull()
  })

  it('respects explicit execution refusals and requires a commit on explicit success', () => {
    expect(mergeExecutionNotice({ status: 'refused', reason: 'The target branch changed.', mergeSha: 'a'.repeat(40) }))
      .toEqual({ tone: 'warn', text: 'Merge refused. The target branch changed.' })
    expect(mergeExecutionNotice({ status: 'merged' })).toMatchObject({ tone: 'warn' })
    expect(mergeExecutionNotice({ mergeSha: 'a'.repeat(40) })).toMatchObject({ tone: 'warn' })
    expect(mergeExecutionNotice({ status: 'merged', mergeSha: 'a'.repeat(40) }))
      .toEqual({ tone: 'good', text: 'Merged at commit aaaaaaaaaaaa.' })
  })
})
