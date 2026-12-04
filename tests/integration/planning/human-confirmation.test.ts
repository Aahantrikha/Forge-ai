/**
 * Review BC fixes: main-owned human confirmation (MAJOR-2), execution_start
 * approval bound to the assignment set (MINOR-1), atomic approval recording
 * (MINOR-4), dispose aborts planning (NIT-2), decidedBy must be 'user' (NIT-4).
 * Real IPC handlers; the "human" is a scripted HumanConfirmation fake.
 */
import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IpcChannels } from '../../../src/shared/ipc'
import type {
  ApprovePlanResult,
  CreatePlanCommandResult,
  PlanReadModel,
  RenewExecutionApprovalResult,
  TaskAssignment,
  WorkflowStartExecutionResult,
} from '../../../src/shared/domain'
import { executionStartHash } from '../../../electron/orchestration/execution-start-gate'
import { createDialogConfirmation, type MessageBoxOptionsLike } from '../../../electron/orchestration/human-confirmation'
import { Harness, plannerOutput, waitFor, type IpcInvokeError } from './harness'

const GOAL = 'Add a payments screen with an API and tests'

async function expectIpcError(promise: Promise<unknown>, code: string): Promise<IpcInvokeError> {
  try {
    await promise
  } catch (error) {
    expect((error as IpcInvokeError).code).toBe(code)
    return error as IpcInvokeError
  }
  throw new Error(`expected ${code}`)
}

let h: Harness
let created: CreatePlanCommandResult

beforeEach(async () => {
  h = new Harness()
  const projectId = await h.registerProject()
  h.respondWith(plannerOutput(GOAL))
  created = await h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
})

afterEach(async () => {
  await h.dispose()
})

const wf = () => created.workflowId
const getPlan = () => h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: wf() })
const approvalsOf = (type: string) => h.context.repositories.approvals.listByWorkflow(wf()).filter((approval) => approval.actionType === type)
const approve = () => h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, { workflowId: wf(), planFingerprint: created.planFingerprint })
const start = () => h.invoke<WorkflowStartExecutionResult>(IpcChannels.workflowStartExecution, { workflowId: wf() })

function databaseProfileForApiTask(): string {
  const profile = h.services.profiles.duplicate('builtin:database', { name: 'Database' })
  h.services.profiles.update(profile.id, { filesystem: { writableGlobs: ['electron/api/**'], readOnly: false } })
  return profile.id
}

async function assign(profiles = ['builtin:backend', 'builtin:frontend', 'builtin:qa']): Promise<void> {
  const plan = await getPlan()
  for (const [index, task] of plan.tasks.entries()) {
    await h.invoke<TaskAssignment>(IpcChannels.assignmentAssignManual, { taskId: task.id, profileId: profiles[index] })
  }
}

describe('workflow:approve-plan requires a native confirmation in main', () => {
  it('shows goal, task count and fingerprint prefix; a declined dialog records nothing', async () => {
    h.confirmAnswer = false
    const result = await approve()
    expect(result).toMatchObject({ approved: false, reason: 'user_declined', executionStarted: false, workflowStatus: 'awaiting_approval' })
    expect(approvalsOf('plan')).toEqual([])
    expect(h.services.review.isApproved(wf())).toBe(false)
    expect(h.confirmations).toHaveLength(1)
    const [request] = h.confirmations
    expect(request.kind).toBe('approve_plan')
    expect(request.message).toContain(GOAL)
    expect(request.detail).toContain('3 tasks')
    expect(request.detail).toContain(created.planFingerprint)
    expect(request.detail).toMatch(/does NOT start execution/)
  })

  it('records the approval only on confirm, once (idempotent, no second dialog)', async () => {
    const result = await approve()
    expect(result).toMatchObject({ approved: true, executionStarted: false })
    expect(approvalsOf('plan')).toHaveLength(1)
    const again = await approve()
    expect(again.approved && result.approved && again.approvalId === result.approvalId).toBe(true)
    expect(h.confirmations).toHaveLength(1)
  })

  it('re-validates after the dialog: a plan changed while the dialog was open is refused', async () => {
    const artifact = h.context.repositories.artifacts.getById(created.planArtifactId)!
    h.confirmAnswer = () => {
      fs.writeFileSync(artifact.filePath, fs.readFileSync(artifact.filePath, 'utf8').replace('Build the API', 'Build something else'))
      return true
    }
    await expectIpcError(approve(), 'CONFLICT')
    expect(approvalsOf('plan')).toEqual([])
  })

  it('create + decide is atomic: a failed decision leaves no pending row (MINOR-4)', async () => {
    const approvals = h.context.repositories.approvals
    const decide = approvals.decide.bind(approvals)
    approvals.decide = () => null
    try {
      await expectIpcError(approve(), 'INTERNAL')
    } finally {
      approvals.decide = decide
    }
    expect(h.context.repositories.approvals.listByWorkflow(wf())).toEqual([])
  })

  it('the plan gate only accepts decisions by the user (NIT-4)', async () => {
    const forged = h.context.repositories.approvals.create({
      workflowId: wf(),
      actionType: 'plan',
      requestedAction: 'forged',
      reason: 'forged',
      impact: 'forged',
      actionPayloadHash: created.planFingerprint,
      proposedPatchRef: created.planArtifactId,
      requestedBy: 'agent',
      expiresAt: Date.now() + 60_000,
    })
    h.context.repositories.approvals.decide(forged.id, 'approved', 'agent-1', null, created.planFingerprint)
    expect(h.services.review.isApproved(wf())).toBe(false)
  })
})

describe('workflow:start-execution requires a native confirmation of the exact assignment set', () => {
  beforeEach(async () => {
    await approve()
    await assign()
    h.confirmations.length = 0
  })

  it('lists task -> profile@version with flags; declining starts nothing and records nothing', async () => {
    h.confirmAnswer = false
    expect(await start()).toEqual({ started: false, reason: 'user_declined', dispatchEnabled: false })
    expect(h.context.repositories.workflows.getById(wf())!.status).toBe('awaiting_approval')
    expect(approvalsOf('execution_start')).toEqual([])
    const [request] = h.confirmations
    expect(request.kind).toBe('start_execution')
    expect(request.message).toContain('3 task(s)')
    expect(request.detail).toMatch(/"Build the API" -> "Backend"@v1 \[writes files/)
    expect(request.detail).toMatch(/"Test everything" -> "Qa"@v1 \[/)
    expect(request.detail).toContain(created.planFingerprint)
    expect(request.detail).toMatch(/Assignment set hash: [0-9a-f]{64}/)
  })

  it('describes a command-capable profile without write/edit tools accurately', async () => {
    const profile = h.services.profiles.duplicate('builtin:qa', { name: 'Command verifier' })
    h.services.profiles.update(profile.id, {
      filesystem: { readOnly: false, writableGlobs: [] },
      toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'run_command'],
    })
    const plan = await getPlan()
    await h.invoke<TaskAssignment>(IpcChannels.assignmentAssignManual, { taskId: plan.tasks[0].id, profileId: profile.id })
    h.confirmations.length = 0
    h.confirmAnswer = false

    expect(await start()).toMatchObject({ started: false, reason: 'user_declined' })
    const [request] = h.confirmations
    expect(request.detail).toContain('"Command verifier"@v2 [no write/edit tools, run_command]')
    expect(request.detail).not.toContain('"Command verifier"@v2 [writes files')
  })

  it('on confirm records an execution_start approval bound to plan fingerprint + assignment snapshots', async () => {
    const result = await start()
    expect(result).toMatchObject({ started: true, dispatchEnabled: false, dispatchedCount: 0 })
    const [approval] = approvalsOf('execution_start')
    const active = h.context.repositories.taskAssignments.listByWorkflow(wf(), { activeOnly: true })
    expect(approval).toMatchObject({
      status: 'approved',
      decidedBy: 'user',
      requestedBy: 'user',
      proposedPatchRef: created.planArtifactId,
      actionPayloadHash: executionStartHash(created.planFingerprint, active),
    })
    expect(h.services.control.executionApprovals.isApproved(wf())).toBe(true)
    expect((await getPlan()).executionApproved).toBe(true)
    expect(h.counts().dispatch).toBe(0)
  })

  it('assignments changed while the start dialog was open: refused, nothing recorded', async () => {
    const plan = await getPlan()
    const databaseProfileId = databaseProfileForApiTask()
    h.confirmAnswer = async () => {
      h.services.assignments.assignManual(plan.tasks[0].id, databaseProfileId, 'user')
      return true
    }
    await expectIpcError(start(), 'CONFLICT')
    expect(h.context.repositories.workflows.getById(wf())!.status).toBe('awaiting_approval')
    expect(approvalsOf('execution_start')).toEqual([])
  })

  describe('after start: assignment changes need confirmation and a renewed execution approval', () => {
    beforeEach(async () => {
      await start()
      h.confirmations.length = 0
    })

    it('declining the change applies nothing', async () => {
      const plan = await getPlan()
      const before = h.context.repositories.taskAssignments.getActiveByTask(plan.tasks[0].id)!.id
      const databaseProfileId = databaseProfileForApiTask()
      h.confirmAnswer = false
      const error = await expectIpcError(
        h.invoke(IpcChannels.assignmentAssignManual, { taskId: plan.tasks[0].id, profileId: databaseProfileId }),
        'PERMISSION_DENIED'
      )
      expect(error.details).toMatchObject({ reason: 'user_declined' })
      expect(h.context.repositories.taskAssignments.getActiveByTask(plan.tasks[0].id)!.id).toBe(before)
      expect(h.services.control.executionApprovals.isApproved(wf())).toBe(true)
      expect(h.confirmations.map((request) => request.kind)).toEqual(['assignment_change'])
    })

    it('a confirmed change closes the gate until the new set is confirmed (renewal)', async () => {
      const plan = await getPlan()
      const databaseProfileId = databaseProfileForApiTask()
      // Confirm the change, decline the immediate renewal.
      h.confirmAnswer = (request) => request.kind === 'assignment_change'
      await h.invoke(IpcChannels.assignmentAssignManual, { taskId: plan.tasks[0].id, profileId: databaseProfileId })
      expect(h.confirmations.map((request) => request.kind)).toEqual(['assignment_change', 'renew_execution'])
      expect(h.confirmations[1].detail).toMatch(/"Build the API" -> "Database"@v2/)
      expect(h.services.control.executionApprovals.isApproved(wf())).toBe(false)
      expect((await getPlan()).executionApproved).toBe(false)

      // Later renewal through IPC.
      h.confirmAnswer = true
      const renewed = await h.invoke<RenewExecutionApprovalResult>(IpcChannels.workflowRenewExecutionApproval, { workflowId: wf() })
      expect(renewed).toEqual({ workflowId: wf(), executionApproved: true })
      expect(h.services.control.executionApprovals.isApproved(wf())).toBe(true)
      // The superseded execution approval was revoked; exactly one is usable.
      expect(approvalsOf('execution_start').filter((approval) => approval.status === 'approved')).toHaveLength(1)
      expect(await h.invoke(IpcChannels.workflowRenewExecutionApproval, { workflowId: wf() })).toMatchObject({ reason: 'already_approved' })
    })

    it('revoke and auto-assign on a running workflow are guarded the same way', async () => {
      const plan = await getPlan()
      h.confirmAnswer = (request) => request.kind === 'assignment_change'
      await h.invoke(IpcChannels.assignmentRevoke, { taskId: plan.tasks[1].id, reason: 'swap' })
      expect(h.services.control.executionApprovals.isApproved(wf())).toBe(false)
      h.confirmAnswer = true
      await h.invoke(IpcChannels.assignmentAutoAssign, { workflowId: wf() })
      expect(h.confirmations.map((request) => request.kind)).toEqual(['assignment_change', 'renew_execution', 'assignment_change', 'renew_execution'])
    })

    it('pause keeps the gate; cancel revokes the execution approval', async () => {
      await h.invoke(IpcChannels.workflowPause, { workflowId: wf() })
      expect(h.services.control.executionApprovals.isApproved(wf())).toBe(true)
      await h.invoke(IpcChannels.workflowCancel, { workflowId: wf(), reason: 'stop' })
      expect(approvalsOf('execution_start').every((approval) => approval.status === 'cancelled')).toBe(true)
      expect(h.services.control.executionApprovals.isApproved(wf())).toBe(false)
    })
  })

  it('renewal is refused before start', async () => {
    await expectIpcError(h.invoke(IpcChannels.workflowRenewExecutionApproval, { workflowId: wf() }), 'CONFLICT')
    await expectIpcError(h.invoke(IpcChannels.workflowRenewExecutionApproval, { workflowId: wf(), actor: 'x' }), 'INVALID_ARGUMENT')
  })
})

describe('production confirmation and shutdown', () => {
  it('the native dialog defaults to Cancel and only button 0 confirms', async () => {
    const seen: MessageBoxOptionsLike[] = []
    const confirmation = createDialogConfirmation<'win'>(async (options, parent) => {
      seen.push(options)
      expect(parent).toBe('win')
      return { response: 1 }
    }, () => 'win')
    expect(await confirmation.confirm({ kind: 'approve_plan', title: 't', message: 'm', detail: 'd', confirmLabel: 'Approve plan' })).toBe(false)
    expect(seen[0]).toMatchObject({ buttons: ['Approve plan', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true })
    const yes = createDialogConfirmation(async () => ({ response: 0 }), () => null)
    expect(await yes.confirm({ kind: 'approve_plan', title: 't', message: 'm', detail: 'd', confirmLabel: 'ok' })).toBe(true)
    const broken = createDialogConfirmation(async () => {
      throw new Error('no window')
    }, () => null)
    expect(await broken.confirm({ kind: 'approve_plan', title: 't', message: 'm', detail: 'd', confirmLabel: 'ok' })).toBe(false)
  })

  it('dispose aborts an in-flight planner run and closes its session (NIT-2)', async () => {
    const projectId = h.context.repositories.workflows.getById(wf())!.projectId
    h.responder = null
    const pending = h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: 'Another goal' }).catch((error: unknown) => error)
    await waitFor(() => h.runtime.server.prompts.length === 2)
    const running = h.context.repositories.workflows.listByProject(projectId).find((workflow) => workflow.status === 'planning')!
    await h.services.dispose()
    expect((await pending) as IpcInvokeError).toMatchObject({ code: 'CONFLICT' })
    expect(h.context.repositories.workflows.getById(running.id)!.status).toBe('cancelled')
    expect(h.context.repositories.modelSessions.listByWorkflow(running.id)[0].status).toBe('closed')
  })
})
