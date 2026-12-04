/**
 * Task W REAL gated end-to-end run (W-5): the production composition with the
 * real pinned OpenCode server and a real free model for the planner, the task
 * agents AND the independent reviewer, on a tiny temp repository.
 *
 * Run with FORGE_OPENCODE_INTEGRATION=1 FORGE_OPENCODE_MODEL=1
 * (FORGE_MODEL_ID overrides opencode/deepseek-v4.1-flash-free). Free models
 * Set FORGE_REAL_PIPELINE_TASK_COUNT to 1, 2 (default), or 3 to select the
 * number of independent workers. The outcome is printed verbatim and a failure is reported as a
 * failure, never retried into a pass.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import type { AgentProfile, CreatePlanCommandResult, ForgeEvent, PlanReadModel, ProjectView, VerificationProfileView } from '../../../src/shared/domain'
import { decodeIpcError } from '../../../src/shared/ipc-errors'
import { IpcChannels } from '../../../src/shared/ipc'
import { AgentFactory } from '../../../electron/agents/agent-factory'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { AgentRuntime } from '../../../electron/agents/agent-runtime'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { AgentActivityRouter } from '../../../electron/ipc/agent-activity'
import { registerApprovalPrompts } from '../../../electron/ipc/approval-routing'
import { DefaultModelSettings } from '../../../electron/ipc/default-model-settings'
import { registerPipelineIpc } from '../../../electron/ipc/pipeline-ipc'
import { resolveUserDataOverride } from '../../../electron/ipc/user-data'
import { registerWorkflowIpc } from '../../../electron/ipc/workflow-ipc'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { OpencodeRuntime } from '../../../electron/opencode/opencode-runtime'
import type { SecurityRecord } from '../../../electron/opencode/permission-mediator'
import { isPlannerProviderEvent } from '../../../electron/orchestration/create-plan-command'
import { createPipelineServices, type PipelineServices } from '../../../electron/orchestration/workflow-services'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import { OpencodeReviewer, type ReviewerAdapter } from '../../../electron/verification/opencode-reviewer'
import { removeDirectoryWithRetry } from '../git-worktrees/git-fixture'

const live = process.env.FORGE_OPENCODE_INTEGRATION === '1' && process.env.FORGE_OPENCODE_MODEL === '1'
const MODEL = process.env.FORGE_MODEL_ID ?? 'opencode/deepseek-v4.1-flash-free'
const workerCount = Number(process.env.FORGE_REAL_PIPELINE_TASK_COUNT ?? 2)
if (![1, 2, 3].includes(workerCount)) throw new Error('Expected one, two or three workers in the live test.')
const outputs = [
  { file: 'docs/hello.md', word: 'HELLO' },
  { file: 'docs/world.md', word: 'WORLD' },
  { file: 'docs/forge.md', word: 'FORGE' },
].slice(0, workerCount)
const GOAL = [
  'Create exactly ' + workerCount + ' independent implementation tasks. Do not add QA or coordination tasks.',
  ...outputs.map(({ file, word }) => 'Create ' + file + ' containing exactly ' + word + ' with no newline. Assign that task fileOwnership of only ' + file + '.'),
].join(' ')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=forge@test.invalid', '-c', 'user.name=Forge Test', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe.skipIf(!live)('W-5 REAL pipeline (real OpenCode + real model: planner, workers, reviewer)', () => {
  let base: string
  let repo: string
  let context: ForgeContext
  let opencode: OpencodeRuntime
  let gateway: ModelGateway
  let execution: LocalExecutionService
  let services: PipelineServices
  let router: AgentActivityRouter
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const security: SecurityRecord[] = []
  const activity: ForgeEvent[] = []
  const prompts: string[] = []

  async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    try {
      return (await handlers.get(channel)!({}, ...args)) as T
    } catch (error) {
      const decoded = decodeIpcError(error)
      throw decoded ? Object.assign(new Error(`${decoded.code}: ${decoded.message}`), decoded) : error
    }
  }

  beforeAll(async () => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-w-real-')))
    repo = path.join(base, 'repo')
    const userData = resolveUserDataOverride({ FORGE_USER_DATA_DIR: path.join(base, 'userdata') })!
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
    git(repo, 'init', '-q')
    git(repo, 'checkout', '-q', '-b', 'main')
    fs.writeFileSync(path.join(repo, 'README.md'), '# Tiny demo\n\nDocs live in docs/.\n')
    fs.writeFileSync(path.join(repo, 'docs', 'index.md'), '# Docs\n')
    fs.writeFileSync(path.join(repo, 'check.cjs'), [
      "const fs = require('node:fs')",
      "const assert = require('node:assert/strict')",
      'const outputs = ' + JSON.stringify(outputs),
      'const present = outputs.filter(({ file }) => fs.existsSync(file))',
      "assert.ok(present.length > 0, 'No requested file was created')",
      "for (const { file, word } of present) assert.equal(fs.readFileSync(file, 'utf8'), word, file)",
      '',
    ].join('\n'))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'init')

    context = createForgeContext(userData)
    const repos = context.repositories
    const approvals = new ApprovalService(repos, context.events)
    const policy = new CommandPolicy(approvals)
    const worktreeManager = new WorktreeManager({ repositories: repos, events: context.events, logger: context.logger, approvals, rootDirectory: path.join(userData, 'artifacts', 'worktrees') })
    execution = new LocalExecutionService({ repositories: repos, events: context.events, logger: context.logger, approvals, policy, artifactDirectory: path.join(userData, 'artifacts') })
    opencode = new OpencodeRuntime({ rootDirectory: path.join(userData, 'opencode'), repositories: repos, recordSecurity: (record) => security.push(record), pollIntervalMs: 500 })
    gateway = new ModelGateway(new ProviderRegistry(), repos.modelSessions, context.events, context.logger, { maxAttempts: 1 })
    const adapter = new OpencodeAdapter((event: AgentEvent) => gateway.ingestProviderEvent(event), opencode)
    gateway.getRegistry().register(adapter)
    const runtime = new AgentRuntime(repos, new AgentRegistry(), new AgentFactory(repos, gateway, context.events, context.logger), gateway, context.events, context.logger, {
      worktreeManager,
      executionService: execution,
      commandPolicy: policy,
    })
    opencode.setCommandRunner((agentId, command, options) => runtime.runCommand(agentId, command, options))
    await opencode.ensureStarted()

    const reviewerSessions = new Set<string>()
    const reviewerListeners = new Set<(event: AgentEvent) => void>()
    const reviewerAdapter: ReviewerAdapter = {
      createSession: async (options) => {
        const session = await adapter.createSession(options)
        reviewerSessions.add(session.id)
        return session
      },
      submitPrompt: (options) => adapter.submitPrompt(options),
      cancel: (sessionId) => adapter.cancel(sessionId),
    }
    router = new AgentActivityRouter({ sendActivity: (event) => activity.push(event), sendChat: () => undefined, isInternalSession: (id) => reviewerSessions.has(id) })
    gateway.setEventSink((event) => {
      for (const listener of reviewerListeners) listener(event)
      if (isPlannerProviderEvent(event)) return
      router.route(event)
    })
    const settings = new DefaultModelSettings(userData, gateway)
    const confirmation = { confirm: async () => true }
    services = createPipelineServices({
      context,
      gateway,
      confirmation,
      plannerModelId: () => settings.getOpenCodeModelId(),
      planningTimeoutMs: 240_000,
      runtime,
      models: gateway,
      worktreeManager,
      execution,
      commandPolicy: policy,
      approvals,
      reviewer: new OpencodeReviewer({
        adapter: reviewerAdapter,
        subscribe: (listener) => {
          reviewerListeners.add(listener)
          return () => reviewerListeners.delete(listener)
        },
        modelId: MODEL,
      }),
      defaultModel: settings.liveRef(),
      securityMonitor: opencode.mediator,
      artifactDirectory: path.join(userData, 'artifacts', 'verification'),
      processStartedAt: Date.now(),
    })
    registerApprovalPrompts({
      events: context.events,
      approvals: repos.approvals,
      // A human would see the native dialog; this run rejects every agent command (none is needed).
      prompt: async (approval) => {
        prompts.push(approval.requestedAction)
        return 'rejected'
      },
      decide: (approval, decision) => approvals.decide(approval.id, decision, 'user', null, approval.actionPayloadHash),
    })
    const ipc = { handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void handlers.set(channel, listener) }
    registerWorkflowIpc(ipc, { services, repositories: repos, pickProjectDirectory: async () => repo })
    registerPipelineIpc(ipc, { services, repositories: repos, confirmation, settings, events: context.events })
    await services.start()
  }, 120_000)

  afterAll(async () => {
    router?.dispose()
    if (services) await services.dispose()
    execution?.dispose()
    await gateway?.dispose()
    await opencode?.dispose()
    if (context) disposeForgeContext(context)
    if (base) await removeDirectoryWithRetry(base)
  }, 120_000)

  it('plans, dispatches, verifies, integrates and merges ' + workerCount + ' tasks with a real model', async () => {
    const started = Date.now()
    const repos = context.repositories
    const outcome: Record<string, unknown> = { model: MODEL }
    let workflowId = ''
    try {
      expect(await invoke(IpcChannels.settingsSetDefaultModel, { providerId: 'opencode', modelId: MODEL })).toEqual({ providerId: 'opencode', modelId: MODEL })
      const project = await invoke<ProjectView>(IpcChannels.projectRegister)
      const created = await invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId: project.id, goal: GOAL })
      workflowId = created.workflowId
      const planner = context.database.db.prepare('SELECT model_id FROM model_sessions WHERE workflow_id = ? AND agent_id IS NULL').get(workflowId)
      expect(planner).toMatchObject({ model_id: MODEL })
      const plan = await invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId })
      outcome.plan = plan.tasks.map((task) => ({ title: task.title, fileOwnership: task.fileOwnership, dependencies: task.dependencies }))
      expect(plan.tasks.map(task => task.fileOwnership).sort()).toEqual(outputs.map(({ file }) => [file]).sort())
      const profile = await invoke<AgentProfile>(IpcChannels.profileCreate, {
        definition: {
          name: 'Real docs writer',
          role: 'backend',
          specialization: 'Writes small files exactly as asked',
          systemInstructions: 'You are a precise coding agent. Use forge_write_file to create exactly the requested file with exactly the requested content, then reply DONE.',
          skills: [],
          model: null,
          toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file'],
          filesystem: { writableGlobs: [], readOnly: false },
          budgets: { tokenBudget: 1_000_000, timeoutMs: 300_000, maxRetries: 1 },
          maxConcurrentInstances: 4,
        },
      })
      await invoke(IpcChannels.assignmentSetPolicy, { workflowId, policy: { mode: 'automatic', allowedProfileIds: [profile.id], requireRoleMatch: false, maxAutoAssignmentsPerProfile: 10 } })
      await invoke(IpcChannels.assignmentAutoAssign, { workflowId })
      const saved = await invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, { projectId: project.id, commands: [{ command: 'node', args: ['check.cjs'], timeoutMs: 60_000 }] })
      await invoke(IpcChannels.verificationApproveProfile, { projectId: project.id, version: saved.version })
      await invoke(IpcChannels.workflowApprovePlan, { workflowId, planFingerprint: plan.planFingerprint })
      outcome.start = await invoke(IpcChannels.workflowStartExecution, { workflowId })

      const deadline = Date.now() + 15 * 60_000
      while (Date.now() < deadline) {
        const status = repos.workflows.getById(workflowId)!.status
        if (['awaiting_merge_approval', 'completed', 'failed', 'cancelled'].includes(status)) break
        if (status === 'blocked' && (await services.coordinator.whenIdle().then(() => repos.workflows.getById(workflowId)!.status)) === 'blocked') break
        await new Promise((resolve) => setTimeout(resolve, 2_000))
      }
      await services.coordinator.whenIdle()
      if (repos.workflows.getById(workflowId)!.status === 'awaiting_merge_approval') {
        git(repo, 'checkout', '-q', '-b', 'scratch')
        outcome.mergeApprove = await invoke(IpcChannels.mergeApprove, { workflowId })
        outcome.mergeExecute = await invoke(IpcChannels.mergeExecute, { workflowId })
      }
    } catch (error) {
      outcome.error = error instanceof Error ? error.message : String(error)
    } finally {
      if (workflowId) {
        outcome.workflow = repos.workflows.getById(workflowId)
        outcome.tasks = repos.tasks.listByWorkflow(workflowId).map((task) => ({
          objective: task.objective,
          status: task.status,
          failureReason: task.failureReason,
          attempts: repos.dispatch.listByTask(task.id).map((attempt) => ({
            state: attempt.state,
            failureClass: attempt.failureClass,
            failureReason: attempt.failureReason,
            result: repos.dispatch.getAttemptResult(attempt.id),
          })),
          verification: repos.verification.listRunsByTask(task.id).map((run) => ({
            status: run.status,
            failureClass: run.failureClass,
            failureReason: run.failureReason,
            reviews: repos.verification.listReviews(run.id).map((review) => ({ status: review.status, overall: review.overall, problem: review.problem })),
          })),
        }))
        outcome.integration = repos.integration.listRuns(workflowId).map((run) => ({ status: run.status, failureReason: run.failureReason, headCommit: run.headCommit }))
        outcome.mainHead = git(repo, 'rev-parse', 'main')
      }
      outcome.activityEvents = activity.length
      outcome.commandPrompts = prompts
      outcome.security = security.map((record) => `${record.kind}:${record.permission ?? ''}`)
      outcome.durationMs = Date.now() - started
      console.info('W REAL PIPELINE RESULT:', JSON.stringify(outcome, null, 2))
    }

    expect(outcome.error).toBeUndefined()
    expect(repos.workflows.getById(workflowId)?.status).toBe('completed')
    const workerIds = new Set<string>()
    for (const task of repos.tasks.listByWorkflow(workflowId)) {
      const attempt = repos.dispatch.listByTask(task.id).findLast(entry => entry.state === 'succeeded')
      const worker = attempt && repos.dispatch.getAttemptResult(attempt.id)?.agentId
      expect(worker).toBeTruthy()
      workerIds.add(worker!)
      const run = repos.verification.latestPassedTaskRun(task.id)
      expect(run).toBeTruthy()
      const reviews = repos.verification.listReviews(run!.id)
      expect(reviews.some(review => review.reviewerAgentId && review.reviewerAgentId !== worker && review.overall === 'pass')).toBe(true)
    }
    expect(workerIds.size).toBe(workerCount)
    for (const { file, word } of outputs) {
      expect(execFileSync('git', ['show', 'main:' + file], { cwd: repo })).toEqual(Buffer.from(word))
    }
  }, 20 * 60_000)
})
