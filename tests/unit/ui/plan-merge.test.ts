import { describe, expect, it } from 'vitest'
import { mergeActions } from '../../../src/app/view-models/merge'
import type { IntegrationView, MergeView } from '../../../src/app/view-models/contract'
import { assignmentState, planActions, policyToForm, validateGoal, validatePolicyForm, validateReason, validateRevokeReason } from '../../../src/app/view-models/plan'
import type { PlanReadModel, PlanTaskOwnership, Workflow, WorkflowStatus } from '../../../src/shared/domain'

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
    executionApproved: false,
    unassignedTaskIds: [] as string[],
    approval: null,
    ...overrides,
  } as Pick<PlanReadModel, 'workflow' | 'approved' | 'executionApproved' | 'unassignedTaskIds' | 'approval'>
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

  it('approved: start enabled, gate reports unassigned tasks', () => {
    const actions = planActions(plan('awaiting_approval', { approved: true, unassignedTaskIds: ['a', 'b'] }))
    expect(actions).toMatchObject({ canApprove: false, canReject: true, canStart: true })
    expect(actions.gate).toBe('2 task(s) still unassigned.')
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

describe('input validation', () => {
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
    expect(mergeActions(READY, merge('consumed', { mergeCommitSha: 'f'.repeat(40) })).explanation).toContain('ffffffffffff')
  })
})
