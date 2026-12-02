/**
 * Independent QA review of task B+C (M5.2-H). These tests drive the REAL IPC
 * handlers (registerWorkflowIpc) through the implementer's harness: real temp
 * DB, real git repo, real gateway/adapter/mediator; only the OpenCode HTTP
 * server is scripted.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import type { ApprovePlanResult, CreatePlanCommandResult, ForgeEvent, PlanReadModel, WorkflowStartExecutionResult } from '../../../src/shared/domain'
import { IpcChannels } from '../../../src/shared/ipc'
import { isPlannerProviderEvent } from '../../../electron/orchestration/create-plan-command'
import { Harness, plannerOutput, type IpcInvokeError } from './harness'

const GOAL = 'Add a payments screen with an API and tests'
const CANARY = 'REVIEW_CANARY_7f3a91'

async function ipcError(promise: Promise<unknown>): Promise<IpcInvokeError> {
  try {
    await promise
  } catch (error) {
    return error as IpcInvokeError
  }
  throw new Error('expected the IPC call to be rejected')
}

let h: Harness

afterEach(async () => {
  await h.dispose()
})

async function plan(projectId: string): Promise<CreatePlanCommandResult> {
  h.respondWith(plannerOutput(GOAL))
  return h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
}

async function assignAll(workflowId: string): Promise<void> {
  const model = await h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId })
  for (const task of model.tasks) {
    await h.invoke(IpcChannels.assignmentAssignManual, { taskId: task.id, profileId: `builtin:${task.suggestedRole}` })
  }
}

describe('review: the renderer can never supply paths / profiles / models / actors', () => {
  beforeEach(() => {
    h = new Harness()
  })

  it('every M5.2-H request channel rejects smuggled trusted fields before any side effect', async () => {
    const projectId = await h.registerProject()
    const created = await plan(projectId)
    const wf = created.workflowId
    const taskId = created.taskIds[0]
    const smuggled = {
      path: h.repo,
      workspacePath: h.repo,
      executionProfile: 'worker',
      modelId: 'opencode/paid',
      actor: 'system',
    }
    const requests: Array<[string, Record<string, unknown>]> = [
      [IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }],
      [IpcChannels.workflowCancelPlanning, { workflowId: wf }],
      [IpcChannels.workflowList, { projectId }],
      [IpcChannels.workflowGet, { workflowId: wf }],
      [IpcChannels.workflowGetPlan, { workflowId: wf }],
      [IpcChannels.workflowApprovePlan, { workflowId: wf, planFingerprint: created.planFingerprint }],
      [IpcChannels.workflowRejectPlan, { workflowId: wf, reason: 'x' }],
      [IpcChannels.workflowStartExecution, { workflowId: wf }],
      [IpcChannels.workflowPause, { workflowId: wf }],
      [IpcChannels.workflowResume, { workflowId: wf }],
      [IpcChannels.workflowCancel, { workflowId: wf }],
      [IpcChannels.assignmentAssignManual, { taskId, profileId: 'builtin:backend' }],
      [IpcChannels.assignmentAcceptSuggestion, { taskId, profileId: 'builtin:backend' }],
      [IpcChannels.assignmentAutoAssign, { workflowId: wf }],
      [IpcChannels.assignmentRevoke, { taskId, reason: 'x' }],
      [IpcChannels.assignmentSuggest, { taskId }],
      [IpcChannels.assignmentList, { workflowId: wf }],
    ]
    const before = JSON.stringify(h.counts())
    const approvalsBefore = h.context.repositories.approvals.listByWorkflow(wf).length
    for (const [channel, base] of requests) {
      for (const [key, value] of Object.entries(smuggled)) {
        const error = await ipcError(h.invoke(channel, { ...base, [key]: value }))
        expect(error.code, `${channel} + ${key}`).toBe('INVALID_ARGUMENT')
      }
    }
    // auto-assign cannot carry a replacement policy.
    expect((await ipcError(h.invoke(IpcChannels.assignmentAutoAssign, { workflowId: wf, policy: { mode: 'automatic' } }))).code).toBe(
      'INVALID_ARGUMENT'
    )
    expect(JSON.stringify(h.counts())).toBe(before)
    expect(h.context.repositories.approvals.listByWorkflow(wf)).toHaveLength(approvalsBefore)
    expect(h.context.repositories.workflows.getById(wf)!.status).toBe('awaiting_approval')
    expect(h.createdProfiles).toEqual(['planner'])
  })

  it('project:register refuses any renderer argument and never opens the picker for it', async () => {
    // If the picker ran, it would return this repo and a project row would appear.
    h.pickedDirectory = h.repo
    for (const arg of [h.repo, { path: h.repo }, [h.repo]]) {
      expect((await ipcError(h.invoke(IpcChannels.projectRegister, arg))).code).toBe('INVALID_ARGUMENT')
    }
    expect(h.context.repositories.projects.list()).toEqual([])
  })
})

describe('review: fingerprint gate vs expired / revoked / stale / foreign approvals', () => {
  it('an EXPIRED approval cannot start execution through IPC even when every task is assigned', async () => {
    h = new Harness({ approvalTtlMs: 200 })
    const projectId = await h.registerProject()
    const created = await plan(projectId)
    await assignAll(created.workflowId)
    await h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, {
      workflowId: created.workflowId,
      planFingerprint: created.planFingerprint,
    })
    expect(h.services.review.isApproved(created.workflowId)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await ipcError(h.invoke(IpcChannels.workflowStartExecution, { workflowId: created.workflowId }))).code).toBe('APPROVAL_REQUIRED')
    expect(h.context.repositories.workflows.getById(created.workflowId)!.status).toBe('awaiting_approval')
    const model = await h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: created.workflowId })
    expect(model.approved).toBe(false)
    // A fresh explicit approval is required (and works).
    const again = await h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, {
      workflowId: created.workflowId,
      planFingerprint: created.planFingerprint,
    })
    expect(again.executionStarted).toBe(false)
    const started = await h.invoke<WorkflowStartExecutionResult>(IpcChannels.workflowStartExecution, { workflowId: created.workflowId })
    expect(started.started).toBe(true)
    expect(h.counts().dispatch).toBe(0)
  })

  it('a REVOKED approval cannot start execution through IPC', async () => {
    h = new Harness()
    const projectId = await h.registerProject()
    const created = await plan(projectId)
    await assignAll(created.workflowId)
    await h.invoke(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: created.planFingerprint })
    h.services.review.revokeApprovals(created.workflowId, 'revoked by review')
    expect((await ipcError(h.invoke(IpcChannels.workflowStartExecution, { workflowId: created.workflowId }))).code).toBe('APPROVAL_REQUIRED')
    expect(h.context.repositories.workflows.getById(created.workflowId)!.status).toBe('awaiting_approval')
  })

  it('pending / undecided / wrong-artifact / foreign-workflow approval rows never satisfy the gate', async () => {
    h = new Harness()
    const projectId = await h.registerProject()
    const a = await plan(projectId)
    const b = await plan(projectId)
    expect(b.planFingerprint).not.toBe(a.planFingerprint)
    const repos = h.context.repositories
    const base = {
      workflowId: a.workflowId,
      actionType: 'plan' as const,
      requestedAction: 'forged',
      reason: 'forged',
      affectedFiles: [],
      impact: 'forged',
      actionPayloadHash: a.planFingerprint,
      requestedBy: 'user',
      expiresAt: Date.now() + 60_000,
    }
    // pending (never decided)
    repos.approvals.create({ ...base, proposedPatchRef: a.planArtifactId })
    expect(h.services.review.isApproved(a.workflowId)).toBe(false)
    // approved but bound to another (real) artifact id: workflow B's plan
    const wrongRef = repos.approvals.create({ ...base, proposedPatchRef: b.planArtifactId })
    h.approvals.decide(wrongRef.id, 'approved', 'user', null, a.planFingerprint)
    expect(repos.approvals.getById(wrongRef.id)!.status).toBe('approved')
    expect(h.services.review.isApproved(a.workflowId)).toBe(false)
    // approved but with a different action type
    const wrongType = repos.approvals.create({ ...base, actionType: 'command_execution', proposedPatchRef: a.planArtifactId })
    h.approvals.decide(wrongType.id, 'approved', 'user', null, a.planFingerprint)
    expect(h.services.review.isApproved(a.workflowId)).toBe(false)

    // A's real approval never approves workflow B (and B's fingerprint differs).
    await h.invoke(IpcChannels.workflowApprovePlan, { workflowId: a.workflowId, planFingerprint: a.planFingerprint })
    expect(h.services.review.isApproved(a.workflowId)).toBe(true)
    expect(h.services.review.isApproved(b.workflowId)).toBe(false)
    expect((await ipcError(h.invoke(IpcChannels.workflowApprovePlan, { workflowId: b.workflowId, planFingerprint: a.planFingerprint }))).code).toBe(
      'CONFLICT'
    )
    expect(h.services.review.isApproved(b.workflowId)).toBe(false)
  })
})

describe('review: no planner output reaches the renderer', () => {
  let forwardedAgentEvents: AgentEvent[]
  let forgeEvents: ForgeEvent[]

  beforeEach(() => {
    h = new Harness()
    forwardedAgentEvents = []
    forgeEvents = []
    // Exactly the sink main.ts installs on the gateway (electron/main.ts setEventSink).
    h.gateway.setEventSink((event) => {
      if (isPlannerProviderEvent(event)) return
      forwardedAgentEvents.push(event)
    })
    // Everything on the TypedEventBus is forwarded to the renderer as forge:event (main.ts).
    h.context.events.on('*', (event) => forgeEvents.push(event))
  })

  function streamWithReasoning(body: string): void {
    h.responder = ({ sessionId, directory }) => {
      const emit = (event: Record<string, unknown>) => h.runtime.server.emit(directory, event)
      emit({ type: 'message.part.updated', properties: { sessionID: sessionId, part: { id: 'prt_r', type: 'reasoning', sessionID: sessionId } } })
      emit({ type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'm', partID: 'prt_r', delta: `thinking ${CANARY}` } })
      emit({ type: 'message.part.updated', properties: { sessionID: sessionId, part: { id: 'prt_t', type: 'text', sessionID: sessionId } } })
      emit({ type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'm', partID: 'prt_t', delta: body } })
      emit({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } })
    }
  }

  it('successful run: neither planner reasoning nor raw planner text is forwarded on the agent-event path', async () => {
    const projectId = await h.registerProject()
    streamWithReasoning(plannerOutput(GOAL))
    const result = await h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
    expect(result.status).toBe('awaiting_approval')
    // The adapter really emitted planner events (the filter had something to drop).
    expect(h.agentEvents.some((event) => event.type === 'text_delta')).toBe(true)
    expect(forwardedAgentEvents.filter((event) => event.type === 'text_delta')).toEqual([])
    expect(JSON.stringify(forwardedAgentEvents)).not.toContain(CANARY)
    expect(JSON.stringify(forgeEvents)).not.toContain(CANARY)
    // Reasoning is not part of the answer text even internally.
    expect(h.agentEvents.some((event) => event.type === 'text_delta' && event.delta.includes(CANARY))).toBe(false)
  })

  it('failed run: model-chosen strings in invalid output must not be echoed to the renderer', async () => {
    const projectId = await h.registerProject()
    const parsed = JSON.parse(plannerOutput(GOAL)) as { tasks: Array<Record<string, unknown>> }
    parsed.tasks[0][CANARY] = 'x' // an unrecognized key chosen by the model
    streamWithReasoning(JSON.stringify(parsed))
    const error = await ipcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }))
    expect(error.code).toBe('PROVIDER_ERROR')
    const [workflow] = h.context.repositories.workflows.listByProject(projectId)
    expect(workflow.status).toBe('failed')
    // Renderer-visible surfaces: IPC error, workflow row (workflow:list/get), forge:event stream.
    // DEFECT evidence (see .forge-review.md): each surface is checked separately.
    expect.soft(JSON.stringify({ message: error.message, details: error.details }), 'IPC error').not.toContain(CANARY)
    expect.soft(workflow.failureReason ?? '', 'workflow.failureReason').not.toContain(CANARY)
    expect.soft(JSON.stringify(forgeEvents.filter((e) => e.type === 'workflow:plan_failed')), 'workflow:plan_failed event').not.toContain(CANARY)
    expect.soft(JSON.stringify(forgeEvents.filter((e) => e.type === 'workflow:updated')), 'workflow:updated event').not.toContain(CANARY)
  })
})

