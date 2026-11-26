/**
 * Full create-plan command against the REAL hardened OpenCode stack (pinned
 * server, permission mediator, Forge tool server) with a real model.
 *
 * Opt-in: FORGE_OPENCODE_INTEGRATION=1 FORGE_OPENCODE_MODEL=1 (needs model
 * quota). Model: FORGE_MODEL_ID or opencode/big-pickle. Temp git repository,
 * temp database, temp OpenCode root; nothing pre-existing is touched.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import type { CreatePlanCommandResult, PlanReadModel } from '../../../src/shared/domain'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { OpencodeRuntime } from '../../../electron/opencode/opencode-runtime'
import type { SecurityRecord } from '../../../electron/opencode/permission-mediator'
import { createWorkflowServices, type WorkflowServices } from '../../../electron/orchestration/workflow-services'
import { git, initRepository } from './harness'

const live = process.env.FORGE_OPENCODE_INTEGRATION === '1' && process.env.FORGE_OPENCODE_MODEL === '1'
const MODEL = process.env.FORGE_MODEL_ID ?? 'opencode/big-pickle'
const GOAL = 'Add a function sum(a, b) to src/math.ts that returns a + b, export it from src/index.ts, and add a unit test for it.'

describe.skipIf(!live)('create-plan against the real hardened OpenCode stack (opt-in)', () => {
  let base: string
  let repo: string
  let head: string
  let context: ForgeContext
  let runtime: OpencodeRuntime
  let adapter: OpencodeAdapter
  let services: WorkflowServices
  const records: SecurityRecord[] = []
  const agentEvents: AgentEvent[] = []
  const createdProfiles: unknown[] = []
  const confirmations: string[] = []

  beforeAll(async () => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bc-real-')))
    repo = path.join(base, 'repo')
    head = initRepository(repo)
    context = createForgeContext(path.join(base, 'userdata'))
    runtime = new OpencodeRuntime({
      rootDirectory: path.join(base, 'userdata', 'opencode'),
      repositories: context.repositories,
      recordSecurity: (record) => records.push(record),
      pollIntervalMs: 500,
    })
    const gateway = new ModelGateway(new ProviderRegistry(), context.repositories.modelSessions, context.events, context.logger)
    adapter = new OpencodeAdapter((event) => {
      agentEvents.push(event)
      gateway.ingestProviderEvent(event)
    }, runtime)
    const createSession = adapter.createSession.bind(adapter)
    adapter.createSession = (options) => {
      createdProfiles.push(options.executionProfile)
      return createSession(options)
    }
    gateway.getRegistry().register(adapter)
    services = createWorkflowServices({
      context,
      gateway,
      // The native dialog is replaced by a scripted human who confirms (and is recorded).
      confirmation: {
        confirm: async (request) => {
          confirmations.push(request.kind)
          return true
        },
      },
      plannerModelId: MODEL,
      planningTimeoutMs: 300_000,
    })
    await runtime.ensureStarted()
  }, 120_000)

  afterAll(async () => {
    await services?.dispose()
    await adapter?.dispose()
    if (context) disposeForgeContext(context)
    if (base) fs.rmSync(base, { recursive: true, force: true })
  })

  it('plans a real goal under the deny-all planner profile and stops at awaiting_approval', async () => {
    const project = await services.projects.registerPath(repo)
    let result: CreatePlanCommandResult | null = null
    let failure: unknown = null
    const started = Date.now()
    try {
      result = await services.createPlan.execute({ projectId: project.id, goal: GOAL })
    } catch (error) {
      failure = error
    }
    const elapsed = Date.now() - started
    // Test-only diagnostics, printed locally: the shape of what the model streamed.
    const streamed = agentEvents.flatMap((event) => (event.type === 'text_delta' ? [event] : []))
    const text = streamed.map((event) => event.delta).join('')
    console.info(
      'REAL streamed text shape:',
      JSON.stringify({
        deltas: streamed.length,
        messageIds: [...new Set(streamed.map((event) => event.messageId))].length,
        length: text.length,
        head: text.slice(0, 240),
        tail: text.slice(-160),
        providerErrors: agentEvents.flatMap((event) => (event.type === 'error' ? [event.error.slice(0, 300)] : [])),
        statuses: agentEvents.flatMap((event) => (event.type === 'status' ? [event.status] : [])),
      })
    )
    const [workflow] = context.repositories.workflows.listByProject(project.id)
    const sessions = context.repositories.modelSessions.listByWorkflow(workflow.id)
    console.info(
      'REAL create-plan outcome:',
      JSON.stringify(
        {
          model: MODEL,
          elapsedMs: elapsed,
          status: workflow.status,
          failureReason: workflow.failureReason,
          error: failure instanceof Error ? { message: failure.message, code: (failure as { code?: string }).code } : null,
          baseCommitMatchesHead: workflow.baseCommit === head,
          baseBranch: workflow.baseBranch,
          sessionProfiles: createdProfiles,
          sessionStatuses: sessions.map((session) => session.status),
          securityRecords: records.map((record) => `${record.kind}:${record.permission}`),
          toolActivity: agentEvents.filter((event) => event.type === 'tool_activity').length,
        },
        null,
        2
      )
    )

    // Always: only the planner profile, base recorded, session closed, repository untouched.
    expect(createdProfiles).toEqual(['planner'])
    expect(workflow.baseCommit).toBe(head)
    expect(sessions.every((session) => session.status === 'closed')).toBe(true)
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(context.repositories.taskAssignments.listByWorkflow(workflow.id)).toEqual([])
    expect(context.repositories.dispatch.listByWorkflow(workflow.id)).toEqual([])

    expect(failure).toBeNull()
    expect(result!.status).toBe('awaiting_approval')
    const plan: PlanReadModel = services.review.getPlan(workflow.id)
    console.info(
      'REAL plan:',
      JSON.stringify(
        {
          fingerprint: plan.planFingerprint,
          tasks: plan.tasks.map((task) => ({
            id: task.id,
            title: task.title,
            taskType: task.taskType,
            suggestedRole: task.suggestedRole,
            dependencies: task.dependencies,
            scope: task.scope,
            acceptanceCriteria: task.acceptanceCriteria,
          })),
          edges: plan.dependencyEdges.length,
        },
        null,
        2
      )
    )
    expect(plan.tasks.length).toBeGreaterThan(0)
    expect(plan.tasks.every((task) => task.suggestedRole.length > 0 && task.proposedOwnership === null)).toBe(true)
    expect(records.filter((record) => record.kind === 'profile_violation')).toEqual([])

    // Approval is bound to the fingerprint and does not start anything.
    const approval = await services.review.approve(workflow.id, plan.planFingerprint)
    expect(approval).toMatchObject({ approved: true, executionStarted: false })
    expect(confirmations).toEqual(['approve_plan'])
    expect(context.repositories.workflows.getById(workflow.id)!.status).toBe('awaiting_approval')
    expect(services.review.isApproved(workflow.id)).toBe(true)
  }, 360_000)
})
