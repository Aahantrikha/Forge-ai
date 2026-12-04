import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IpcChannels } from '../../../src/shared/ipc'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type {
  ApprovePlanResult,
  CreatePlanCommandResult,
  PlanReadModel,
  ProjectView,
  TaskAssignment,
  WorkflowControlResult,
  WorkflowDetail,
  WorkflowStartExecutionResult,
} from '../../../src/shared/domain'
import { isPlannerProviderEvent, namespacePlanTaskIds } from '../../../electron/orchestration/create-plan-command'
import { PLANNER_USAGE_LIMIT_CODE, PLANNER_USAGE_LIMIT_MESSAGE } from '../../../electron/planning/planning-engine'
import { Harness, git, plannerOutput, waitFor, type IpcInvokeError } from './harness'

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

beforeEach(() => {
  h = new Harness()
})

afterEach(async () => {
  await h.dispose()
})

async function createPlan(projectId: string, goal = GOAL): Promise<CreatePlanCommandResult> {
  h.respondWith(plannerOutput(goal))
  return h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId, goal })
}

describe('workflow:create-plan — renderer supplies only { projectId, goal } (BC-1, BC-5)', () => {
  it('uses the model selected after startup for the new planner session', async () => {
    await h.dispose()
    let selected = 'opencode/initial'
    h = new Harness({ plannerModelId: () => selected })
    const projectId = await h.registerProject()
    selected = 'opencode/selected-for-planning'
    const result = await createPlan(projectId)
    const session = h.context.database.db.prepare('SELECT model_id FROM model_sessions WHERE workflow_id = ?').get(result.workflowId)
    expect(session).toMatchObject({ model_id: selected })
  })

  it('rejects any extra field (path, profile, model, limits, workflowId) before doing anything', async () => {
    const projectId = await h.registerProject()
    const extras: Array<Record<string, unknown>> = [
      { path: h.repo },
      { workspacePath: h.repo },
      { executionProfile: 'worker' },
      { profile: 'chat' },
      { modelId: 'opencode/expensive' },
      { providerId: 'opencode' },
      { timeoutMs: 1 },
      { executionLimits: { timeoutMs: 1 } },
      { maxTasksPerPlan: 1 },
      { workflowId: 'w-forged' },
      { actor: 'system' },
    ]
    for (const extra of extras) {
      const error = await expectIpcError(
        h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL, ...extra }),
        'INVALID_ARGUMENT'
      )
      expect(JSON.stringify(error.details)).toContain('unrecognized_keys')
    }
    // Wrong arity / types are refused too.
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan), 'INVALID_ARGUMENT')
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }, h.repo), 'INVALID_ARGUMENT')
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: '   ' }), 'INVALID_ARGUMENT')
    expect(h.counts().workflows).toBe(0)
    expect(h.createdProfiles).toEqual([])
    expect(h.runtime.server.prompts).toEqual([])
  })

  it('refuses an unknown project without creating a workflow or a session', async () => {
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId: 'no-such-project', goal: GOAL }), 'NOT_FOUND')
    expect(h.counts().workflows).toBe(0)
    expect(h.createdProfiles).toEqual([])
  })

  it('refuses a project whose directory is not (or is no longer) a git repository root', async () => {
    const plain = path.join(h.base, 'plain')
    fs.mkdirSync(plain)
    await expect(h.services.projects.registerPath(plain)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    // A project row pointing at a non-git directory (registered earlier, repo removed since).
    const stale = h.context.repositories.projects.upsert({ name: 'stale', path: fs.realpathSync.native(plain) })
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId: stale.id, goal: GOAL }), 'INVALID_ARGUMENT')
    // A sub-directory of a repository is not a repository root.
    const sub = h.context.repositories.projects.upsert({ name: 'sub', path: path.join(h.repo, 'src') })
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId: sub.id, goal: GOAL }), 'INVALID_ARGUMENT')
    // A missing directory.
    const gone = h.context.repositories.projects.upsert({ name: 'gone', path: path.join(h.base, 'gone') })
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId: gone.id, goal: GOAL }), 'NOT_FOUND')
    expect(h.counts().workflows).toBe(0)
    expect(h.createdProfiles).toEqual([])
  })

  it('runs steps 1-8: workflow at awaiting_approval with base commit/branch, tasks persisted, nothing assigned or dispatched', async () => {
    const projectId = await h.registerProject()
    const forgeEvents: string[] = []
    h.context.events.on('*', (event) => forgeEvents.push(event.type))

    const result = await createPlan(projectId)

    expect(result.status).toBe('awaiting_approval')
    expect(result.planFingerprint).toMatch(/^[0-9a-f]{64}$/)
    const workflow = h.context.repositories.workflows.getById(result.workflowId)!
    expect(workflow).toMatchObject({
      projectId,
      objective: GOAL,
      status: 'awaiting_approval',
      baseCommit: h.headCommit,
      baseBranch: 'main',
      planArtifactId: result.planArtifactId,
      startedAt: null,
    })
    // Task ids are namespaced by workflow (global primary keys) and equal the plan ids.
    expect(result.taskIds).toEqual([`${workflow.id}.api`, `${workflow.id}.ui`, `${workflow.id}.tests`])
    const tasks = h.context.repositories.tasks.listByWorkflow(workflow.id)
    expect(tasks.map((task) => task.status)).toEqual(['pending', 'pending', 'pending'])
    expect(tasks.find((task) => task.id.endsWith('.tests'))!.dependencies.sort()).toEqual([`${workflow.id}.api`, `${workflow.id}.ui`])

    // Nothing was assigned, dispatched or executed.
    expect(h.counts()).toMatchObject({ workflows: 1, tasks: 3, assignments: 0, dispatch: 0, agents: 0, worktrees: 0, executions: 0 })
    expect(forgeEvents).toEqual(expect.arrayContaining(['workflow:created', 'workflow:plan_created', 'workflow:plan_validated', 'task:created', 'workflow:updated']))
    for (const forbidden of ['workflow:plan_approved', 'workflow:started', 'task:ready', 'task:assigned', 'assignment:created', 'agent:created', 'execution:queued', 'worktree:created', 'approval:required']) {
      expect(forgeEvents).not.toContain(forbidden)
    }
    // The planner session is closed afterwards.
    const sessions = h.context.repositories.modelSessions.listByWorkflow(workflow.id)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].status).toBe('closed')
    expect(h.runtime.mediator.listBindings()).toEqual([])
  })

  it('creates the planner session ONLY with the deny-all planner profile (BC-2)', async () => {
    const projectId = await h.registerProject()
    await createPlan(projectId)
    expect(h.createdProfiles).toEqual(['planner'])
    expect(h.promptedProfiles).toEqual(['planner'])
    // The prompt reached a session bound in the Forge-owned planner directory, not the repository.
    expect(h.runtime.server.prompts).toHaveLength(1)
    expect(path.basename(h.runtime.server.prompts[0].directory)).toBe('planner')
    expect(h.runtime.server.prompts[0].directory.startsWith(h.repo)).toBe(false)
  })

  it('a planner tool attempt fails the run: workflow failed, no tasks, session poisoned and closed (BC-2)', async () => {
    const projectId = await h.registerProject()
    h.respondWithToolAttempt('read')
    const forgeEvents: Array<{ type: string; payload: Record<string, unknown> }> = []
    h.context.events.on('*', (event) => forgeEvents.push(event))
    const started = Date.now()
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }), 'PROVIDER_ERROR')
    expect(Date.now() - started).toBeLessThan(10_000)

    const [workflow] = h.context.repositories.workflows.listByProject(projectId)
    expect(workflow.status).toBe('failed')
    expect(workflow.failureReason).toMatch(/Planning failed during generation_failed/)
    expect(workflow.failureReason!.length).toBeLessThanOrEqual(2_001)
    expect(workflow.planArtifactId).toBeNull()
    expect(h.counts()).toMatchObject({ tasks: 0, assignments: 0, dispatch: 0 })
    expect(h.context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
    expect(h.runtime.records.some((record) => record.kind === 'profile_violation')).toBe(true)
    const [session] = h.context.repositories.modelSessions.listByWorkflow(workflow.id)
    expect(session.status).toBe('closed')
    expect(h.runtime.mediator.listBindings()).toEqual([])
    expect(forgeEvents.find((event) => event.type === 'workflow:plan_failed')?.payload).toMatchObject({ stage: 'generation_failed' })
    // The repository was not touched.
    expect(git(h.repo, 'status', '--porcelain')).toBe('')
  })

  it('shows safe actionable guidance for the known free-usage quota failure', async () => {
    const projectId = await h.registerProject()
    const providerSecret = 'request_token=private-provider-token'
    h.responder = ({ sessionId, directory }) => {
      h.runtime.server.emit(directory, {
        type: 'session.status',
        properties: {
          sessionID: sessionId,
          status: { type: 'retry', message: `Free usage exceeded, subscribe to Go. ${providerSecret}` },
        },
      })
    }

    const error = await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }), 'PROVIDER_ERROR')
    expect(error.message).toBe(PLANNER_USAGE_LIMIT_MESSAGE)
    expect(JSON.stringify(error)).not.toContain(providerSecret)

    const [workflow] = h.context.repositories.workflows.listByProject(projectId)
    expect(workflow).toMatchObject({ status: 'failed', failureReason: PLANNER_USAGE_LIMIT_MESSAGE })
    expect(h.context.repositories.tasks.listByWorkflow(workflow.id)).toEqual([])
    const planFailed = h.context.repositories.events.listByWorkflow(workflow.id).find((event) => event.type === 'workflow:plan_failed')
    expect(planFailed?.payload).toMatchObject({
      reason: PLANNER_USAGE_LIMIT_MESSAGE,
      stage: 'generation_failed',
      issues: [PLANNER_USAGE_LIMIT_CODE],
    })
    expect(JSON.stringify(planFailed)).not.toContain(providerSecret)
  })

  it('sanitizes provider failures raised before the planner session is created', async () => {
    const projectId = await h.registerProject()
    const providerSecret = 'authorization=private-provider-token'
    h.gateway.createSession = async () => {
      throw new ForgeErrorImpl('PROVIDER_ERROR', `Session creation failed: ${providerSecret}`, { providerSecret })
    }

    const error = await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }), 'PROVIDER_ERROR')
    expect(error.message).toBe('Planning failed. Review the workflow status and retry.')
    expect(JSON.stringify(error)).not.toContain(providerSecret)

    const [workflow] = h.context.repositories.workflows.listByProject(projectId)
    expect(workflow).toMatchObject({ status: 'failed', failureReason: 'Planning failed: internal error.' })
    const planFailed = h.context.repositories.events.listByWorkflow(workflow.id).find((event) => event.type === 'workflow:plan_failed')
    expect(JSON.stringify(planFailed)).not.toContain(providerSecret)
    expect(h.context.repositories.tasks.listByWorkflow(workflow.id)).toEqual([])
  })

  it('invalid model output fails the run with a bounded reason and no partial tasks', async () => {
    const projectId = await h.registerProject()
    h.respondWith('Sure! Here is your plan: ```json {"goal": 1}```')
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL }), 'PROVIDER_ERROR')
    const [workflow] = h.context.repositories.workflows.listByProject(projectId)
    expect(workflow.status).toBe('failed')
    // Built from stage + model-free codes only (review MAJOR-1).
    expect(workflow.failureReason).toBe('Planning failed during invalid_model_output: output: malformed_json')
    // Raw model output never reaches the persisted reason or events.
    expect(workflow.failureReason).not.toContain('Sure! Here is your plan')
    const events = h.context.repositories.events.listByWorkflow(workflow.id)
    expect(JSON.stringify(events)).not.toContain('Sure! Here is your plan')
    expect(h.counts().tasks).toBe(0)
  })

  it('refuses a second planning run for the same project while one is in progress (CONFLICT)', async () => {
    const projectId = await h.registerProject()
    h.responder = null // the model never answers
    const first = h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
    await waitFor(() => h.runtime.server.prompts.length === 1)
    await expectIpcError(h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: 'Another goal' }), 'CONFLICT')
    const [running] = h.context.repositories.workflows.listByProject(projectId)
    await h.invoke(IpcChannels.workflowCancelPlanning, { workflowId: running.id })
    await expectIpcError(first, 'CONFLICT')
    expect(h.counts().workflows).toBe(1)
  })

  it('cancel-planning aborts the run (cancelled, session closed) and a retry uses a NEW planner session', async () => {
    const projectId = await h.registerProject()
    h.responder = null
    const pending = h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
    await waitFor(() => h.runtime.server.prompts.length === 1)
    const [workflow] = h.context.repositories.workflows.listByProject(projectId)
    expect(h.services.createPlan.isPlanning(workflow.id)).toBe(true)

    const cancelled = await h.invoke<{ status: string; cancelled: boolean }>(IpcChannels.workflowCancelPlanning, { workflowId: workflow.id })
    expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true })
    await expectIpcError(pending, 'CONFLICT')
    expect(h.context.repositories.workflows.getById(workflow.id)).toMatchObject({ status: 'cancelled', failureReason: 'Planning cancelled by user.' })
    const firstSession = h.context.repositories.modelSessions.listByWorkflow(workflow.id)[0]
    expect(firstSession.status).toBe('closed')
    expect(h.runtime.server.calls).toContain(`abort:${firstSession.providerSessionId}`)
    expect(h.counts().tasks).toBe(0)

    const retry = await createPlan(projectId)
    expect(retry.workflowId).not.toBe(workflow.id)
    const secondSession = h.context.repositories.modelSessions.listByWorkflow(retry.workflowId)[0]
    expect(secondSession.providerSessionId).not.toBe(firstSession.providerSessionId)
    expect(h.createdProfiles).toEqual(['planner', 'planner'])
  })

  it('fails planning workflows orphaned by a previous process at startup (recoverInterrupted)', async () => {
    const projectId = await h.registerProject()
    const orphan = h.context.repositories.workflows.create({ projectId, objective: 'orphan' })
    // The orphan blocks a new run for the project until recovered.
    await expectIpcError(createPlan(projectId), 'CONFLICT')
    expect(h.services.createPlan.recoverInterrupted()).toEqual([orphan.id])
    expect(h.context.repositories.workflows.getById(orphan.id)).toMatchObject({ status: 'failed' })
    await expect(createPlan(projectId)).resolves.toMatchObject({ status: 'awaiting_approval' })
  })

  it('keeps planner provider output away from the renderer filter used by main', async () => {
    const projectId = await h.registerProject()
    const result = await createPlan(projectId)
    const plannerDeltas = h.agentEvents.filter((event) => event.type === 'text_delta')
    expect(plannerDeltas.length).toBeGreaterThan(0)
    // The gateway enriches planner events with the workflow id and no agent id: main drops them.
    const enriched = plannerDeltas.map((event) => ({ ...event, workflowId: result.workflowId }))
    expect(enriched.every((event) => isPlannerProviderEvent(event))).toBe(true)
    expect(isPlannerProviderEvent({ workflowId: undefined })).toBe(false)
    expect(isPlannerProviderEvent({ workflowId: 'w', agentId: 'a' })).toBe(false)
  })

  it('namespacing is idempotent and keeps dependencies consistent', () => {
    const plan = {
      version: 1 as const,
      workflowId: 'w1',
      goal: 'g',
      createdAt: 1,
      planningMetadata: null,
      tasks: [
        { id: 'a', title: 'A', objective: 'o', description: '', taskType: 'coding' as const, dependencies: [], priority: 0, suggestedRole: 'backend', fileOwnership: [], expectedOutput: '', acceptanceCriteria: ['x'] },
        { id: 'b', title: 'B', objective: 'o', description: '', taskType: 'coding' as const, dependencies: ['a'], priority: 0, suggestedRole: 'qa', fileOwnership: [], expectedOutput: '', acceptanceCriteria: ['x'] },
      ],
      validation: { valid: true, issues: [] },
    }
    const once = namespacePlanTaskIds(plan, 'w1')
    expect(once.tasks.map((task) => [task.id, task.dependencies])).toEqual([['w1.a', []], ['w1.b', ['w1.a']]])
    expect(namespacePlanTaskIds(once, 'w1')).toBe(once)
  })
})

describe('plan read model, approval and execution start (BC-3, BC-4)', () => {
  let projectId: string
  let created: CreatePlanCommandResult

  beforeEach(async () => {
    projectId = await h.registerProject()
    created = await createPlan(projectId)
  })

  const getPlan = () => h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: created.workflowId })

  it('exposes tasks, dependencies, suggested roles, criteria, scope, limits and fingerprint; ownership comes only from assignments', async () => {
    const plan = await getPlan()
    expect(plan.planFingerprint).toBe(created.planFingerprint)
    expect(plan.goal).toBe(GOAL)
    expect(plan.dispatchEnabled).toBe(false)
    expect(plan.approved).toBe(false)
    expect(plan.tasks.map((task) => task.suggestedRole)).toEqual(['backend', 'frontend', 'qa'])
    const api = plan.tasks[0]
    expect(api).toMatchObject({
      title: 'Build the API',
      objective: 'Complete api',
      description: 'Details for api',
      taskType: 'coding',
      acceptanceCriteria: ['api works'],
      fileOwnership: ['electron/api/**'],
      scope: ['electron/api/**'],
      expectedOutput: 'Output of api',
      priority: 2,
      status: 'pending',
      proposedOwnership: null,
    })
    expect(api.executionLimits).toEqual({ timeoutMs: 600_000, tokenBudget: 100_000, maxRetries: 2, maxRecursionDepth: 2 })
    expect(plan.dependencyEdges).toEqual([
      { from: `${created.workflowId}.api`, to: `${created.workflowId}.tests` },
      { from: `${created.workflowId}.ui`, to: `${created.workflowId}.tests` },
    ])
    // Suggested roles are NOT assignments.
    expect(plan.assignments).toEqual([])
    expect(plan.unassignedTaskIds).toHaveLength(3)
    expect(h.counts().assignments).toBe(0)

    // workflow:get also carries the suggested role per task.
    const detail = await h.invoke<WorkflowDetail>(IpcChannels.workflowGet, { workflowId: created.workflowId })
    expect(detail.tasks.map((task) => task.suggestedRole)).toEqual(['backend', 'frontend', 'qa'])
    expect(detail.planFingerprint).toBe(created.planFingerprint)

    // Proposed ownership = active assignment with profile name + version.
    const apiScopedQa = h.services.profiles.duplicate('builtin:qa', { name: 'QA' })
    h.services.profiles.update(apiScopedQa.id, { filesystem: { writableGlobs: ['electron/api/**'], readOnly: false } })
    const assignment = await h.invoke<TaskAssignment>(IpcChannels.assignmentAssignManual, { taskId: api.id, profileId: apiScopedQa.id })
    expect(assignment.suggestedRole).toBe('backend') // audit copy only; the compatible profile chosen has the QA role
    const after = await getPlan()
    expect(after.tasks[0].proposedOwnership).toMatchObject({ profileId: apiScopedQa.id, profileVersion: 2, mode: 'manual', source: 'user' })
    expect(after.tasks[0].proposedOwnership!.profileName.length).toBeGreaterThan(0)
    expect(after.tasks[0].suggestedRole).toBe('backend')
    expect(after.assignments).toHaveLength(1)
    // Assignments never change the plan fingerprint.
    expect(after.planFingerprint).toBe(created.planFingerprint)
  })

  it('approval is explicit, bound to the exact fingerprint, recorded as a user plan approval, and never starts execution', async () => {
    const plan = await getPlan()
    const events: string[] = []
    h.context.events.on('*', (event) => events.push(event.type))
    const approved = await h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, {
      workflowId: created.workflowId,
      planFingerprint: plan.planFingerprint,
    })
    expect(approved).toMatchObject({ approved: true, workflowStatus: 'awaiting_approval', executionStarted: false, planFingerprint: plan.planFingerprint })
    if (!approved.approved) throw new Error('unreachable')
    expect(h.confirmations.map((request) => request.kind)).toEqual(['approve_plan'])
    const record = h.context.repositories.approvals.getById(approved.approvalId)!
    expect(record).toMatchObject({
      actionType: 'plan',
      actionPayloadHash: plan.planFingerprint,
      status: 'approved',
      decidedBy: 'user',
      requestedBy: 'user',
      proposedPatchRef: plan.planArtifactId,
    })
    expect(record.decidedAt).not.toBeNull()
    expect(h.services.review.isApproved(created.workflowId)).toBe(true)
    expect(h.context.repositories.workflows.getById(created.workflowId)!.status).toBe('awaiting_approval')
    expect(h.counts()).toMatchObject({ dispatch: 0, agents: 0, worktrees: 0, assignments: 0 })
    expect(events).toContain('workflow:plan_approved')
    expect(events).not.toContain('approval:required') // no approval dialog is triggered
    expect(events).not.toContain('workflow:started')
    expect((await getPlan()).approved).toBe(true)
    // Approving again is idempotent.
    const again = await h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: plan.planFingerprint })
    expect(again.approved && again.approvalId).toBe(approved.approvalId)
  })

  it('rejects a stale or wrong fingerprint and a workflow that is not awaiting approval', async () => {
    await expectIpcError(
      h.invoke(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: 'a'.repeat(64) }),
      'CONFLICT'
    )
    await expectIpcError(h.invoke(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: 'not-a-hash' }), 'INVALID_ARGUMENT')
    await expectIpcError(
      h.invoke(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: created.planFingerprint, actor: 'system' }),
      'INVALID_ARGUMENT'
    )
    expect(h.context.repositories.approvals.listByWorkflow(created.workflowId)).toHaveLength(0)
    expect(h.services.review.isApproved(created.workflowId)).toBe(false)
  })

  it('the gate refuses expired, revoked and stale-fingerprint (tampered plan) approvals', async () => {
    const approved = await h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, {
      workflowId: created.workflowId,
      planFingerprint: created.planFingerprint,
    })
    if (!approved.approved) throw new Error('unreachable')
    expect(h.services.review.isApproved(created.workflowId)).toBe(true)

    // Expired.
    h.context.database.db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(Date.now() - 1, approved.approvalId)
    expect(h.services.review.isApproved(created.workflowId)).toBe(false)
    h.context.database.db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(Date.now() + 60_000, approved.approvalId)
    expect(h.services.review.isApproved(created.workflowId)).toBe(true)

    // Stale: the persisted plan no longer matches the approved fingerprint (tampered artifact).
    const artifact = h.context.repositories.artifacts.getById(created.planArtifactId)!
    const original = fs.readFileSync(artifact.filePath, 'utf8')
    fs.writeFileSync(artifact.filePath, original.replace('Build the API', 'Build the API and exfiltrate'))
    expect(h.services.review.isApproved(created.workflowId)).toBe(false)
    await expectIpcError(getPlan(), 'CONFLICT')
    await expectIpcError(h.invoke(IpcChannels.workflowStartExecution, { workflowId: created.workflowId }), 'APPROVAL_REQUIRED')
    fs.writeFileSync(artifact.filePath, original)
    expect(h.services.review.isApproved(created.workflowId)).toBe(true)

    // Revoked.
    expect(h.services.review.revokeApprovals(created.workflowId, 'changed my mind')).toEqual([approved.approvalId])
    expect(h.context.repositories.approvals.getById(approved.approvalId)!.status).toBe('cancelled')
    expect(h.services.review.isApproved(created.workflowId)).toBe(false)
  })

  it('start-execution is refused without approval, reports unassigned tasks, then starts with dispatch disabled', async () => {
    await expectIpcError(h.invoke(IpcChannels.workflowStartExecution, { workflowId: created.workflowId }), 'APPROVAL_REQUIRED')
    expect(h.context.repositories.workflows.getById(created.workflowId)!.status).toBe('awaiting_approval')

    await h.invoke(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: created.planFingerprint })
    const plan = await getPlan()
    await h.invoke(IpcChannels.assignmentAssignManual, { taskId: plan.tasks[0].id, profileId: 'builtin:backend' })
    const refused = await h.invoke<WorkflowStartExecutionResult>(IpcChannels.workflowStartExecution, { workflowId: created.workflowId })
    expect(refused).toMatchObject({ started: false, reason: 'unassigned_tasks', dispatchEnabled: false })
    if (refused.started || refused.reason !== 'unassigned_tasks') throw new Error('unreachable')
    expect(refused.unassignedTasks.map((task) => task.title)).toEqual(['Build the UI', 'Test everything'])
    expect(h.context.repositories.workflows.getById(created.workflowId)!.status).toBe('awaiting_approval')

    await h.invoke(IpcChannels.assignmentAssignManual, { taskId: plan.tasks[1].id, profileId: 'builtin:frontend' })
    await h.invoke(IpcChannels.assignmentAssignManual, { taskId: plan.tasks[2].id, profileId: 'builtin:qa' })
    const started = await h.invoke<WorkflowStartExecutionResult>(IpcChannels.workflowStartExecution, { workflowId: created.workflowId })
    expect(started).toMatchObject({ started: true, dispatchEnabled: false, dispatchedCount: 0 })
    if (!started.started) throw new Error('unreachable')
    expect(started.workflow.status).toBe('executing')
    expect(started.readyTaskIds.sort()).toEqual([plan.tasks[0].id, plan.tasks[1].id].sort())
    expect(started.note).toMatch(/dispatch is not wired yet/)
    expect(h.context.repositories.tasks.getById(plan.tasks[2].id)!.status).toBe('pending')
    // Nothing was dispatched: no attempts, agents, worktrees or executions.
    expect(h.counts()).toMatchObject({ dispatch: 0, agents: 0, worktrees: 0, executions: 0 })
    // A second start is refused (no longer awaiting approval).
    await expectIpcError(h.invoke(IpcChannels.workflowStartExecution, { workflowId: created.workflowId }), 'CONFLICT')

    // pause / resume / cancel through IPC.
    expect((await h.invoke<WorkflowControlResult>(IpcChannels.workflowPause, { workflowId: created.workflowId })).workflow.status).toBe('paused')
    expect((await h.invoke<WorkflowControlResult>(IpcChannels.workflowResume, { workflowId: created.workflowId })).workflow.status).toBe('executing')
    expect(h.counts().dispatch).toBe(0)
    const cancelled = await h.invoke<WorkflowControlResult>(IpcChannels.workflowCancel, { workflowId: created.workflowId, reason: 'stop' })
    expect(cancelled.workflow.status).toBe('cancelled')
  })

  it('reject-plan cancels the workflow and its tasks and revokes plan approvals', async () => {
    const approved = await h.invoke<ApprovePlanResult>(IpcChannels.workflowApprovePlan, {
      workflowId: created.workflowId,
      planFingerprint: created.planFingerprint,
    })
    if (!approved.approved) throw new Error('unreachable')
    const result = await h.invoke<WorkflowControlResult>(IpcChannels.workflowRejectPlan, { workflowId: created.workflowId, reason: 'Too broad' })
    expect(result.workflow).toMatchObject({ status: 'cancelled', failureReason: 'Plan rejected: Too broad' })
    expect(h.context.repositories.tasks.listByWorkflow(created.workflowId).every((task) => task.status === 'cancelled')).toBe(true)
    expect(h.context.repositories.approvals.getById(approved.approvalId)!.status).toBe('cancelled')
    expect(h.services.review.isApproved(created.workflowId)).toBe(false)
    await expectIpcError(h.invoke(IpcChannels.workflowRejectPlan, { workflowId: created.workflowId, reason: 'again' }), 'CONFLICT')
    await expectIpcError(h.invoke(IpcChannels.workflowRejectPlan, { workflowId: created.workflowId, reason: '' }), 'INVALID_ARGUMENT')
  })

  it('materialization stays idempotent for the persisted plan and refuses a non-planning workflow', async () => {
    const plan = h.services.review.loadCurrentPlan(created.workflowId).plan
    const again = h.context.planMaterializer.materialize({ plan, trustedWorkflowId: created.workflowId, requestedBy: 'user' })
    expect(again.planArtifactId).toBe(created.planArtifactId)
    expect(h.counts().tasks).toBe(3)
    expect(h.context.repositories.events.listByWorkflow(created.workflowId).filter((event) => event.type === 'workflow:updated')).toHaveLength(1)

    // A workflow that left 'planning' (cancelled) can never be materialized into.
    const other = h.context.repositories.workflows.create({ projectId, objective: 'x' })
    h.context.repositories.workflows.transitionStatus(other.id, 'planning', 'cancelled')
    expect(() =>
      h.context.planMaterializer.materialize({ plan: { ...plan, workflowId: other.id, tasks: plan.tasks.map((task, index) => ({ ...task, id: `other-${index}`, dependencies: [] })) }, trustedWorkflowId: other.id, requestedBy: 'user' })
    ).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(h.context.repositories.tasks.listByWorkflow(other.id)).toHaveLength(0)
  })

  it('workflow:list returns workflows, optionally per project, and rejects extra keys', async () => {
    const all = await h.invoke<Array<{ id: string }>>(IpcChannels.workflowList, undefined)
    expect(all.map((workflow) => workflow.id)).toEqual([created.workflowId])
    const mine = await h.invoke<Array<{ id: string }>>(IpcChannels.workflowList, { projectId })
    expect(mine).toHaveLength(1)
    await expectIpcError(h.invoke(IpcChannels.workflowList, { projectId, path: 'x' }), 'INVALID_ARGUMENT')
    const projects = await h.invoke<ProjectView[]>(IpcChannels.projectList)
    expect(projects.map((project) => project.id)).toEqual([projectId])
  })
})
