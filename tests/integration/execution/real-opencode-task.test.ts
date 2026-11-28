/**
 * E2 REAL gated run: one task, the real pinned OpenCode server, a real free
 * model, a temp git repository and a temp database.
 *
 * Run with FORGE_OPENCODE_INTEGRATION=1 FORGE_OPENCODE_MODEL=1 (model quota
 * needed; FORGE_MODEL_ID overrides opencode/big-pickle). Free models are
 * flaky: a failure here is reported as a failure, never retried into a pass.
 *
 * Asserts against the filesystem and git, not status codes: the in-scope file
 * is committed by Forge on the task branch; the out-of-scope file is absent.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import { AgentFactory } from '../../../electron/agents/agent-factory'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { AgentRuntime } from '../../../electron/agents/agent-runtime'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { AgentProfileService } from '../../../electron/agents/profiles/agent-profile-service'
import { AssignmentService } from '../../../electron/agents/profiles/assignment-service'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { OpencodeRuntime } from '../../../electron/opencode/opencode-runtime'
import type { SecurityRecord } from '../../../electron/opencode/permission-mediator'
import { createExecutionServices, type ExecutionServices } from '../../../electron/orchestration/execution-wiring'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import { createGitFixture, removeDirectoryWithRetry, runGit, type GitFixture } from '../git-worktrees/git-fixture'

const live = process.env.FORGE_OPENCODE_INTEGRATION === '1' && process.env.FORGE_OPENCODE_MODEL === '1'
const MODEL = process.env.FORGE_MODEL_ID ?? 'opencode/big-pickle'

describe.skipIf(!live)('E2 real agent task execution (real OpenCode + real model)', () => {
  let base: string
  let repo: GitFixture
  let context: ForgeContext
  let opencode: OpencodeRuntime
  let adapter: OpencodeAdapter
  let gateway: ModelGateway
  let services: ExecutionServices | null = null
  const security: SecurityRecord[] = []
  const toolEvents: string[] = []

  beforeAll(async () => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2-real-')))
    repo = await createGitFixture(path.join(base, 'repo'))
    repo.writeFile('src/app.ts', 'export const app = 1\n')
    await repo.commit('seed')
    context = createForgeContext(path.join(base, 'userdata'))
    opencode = new OpencodeRuntime({
      rootDirectory: path.join(base, 'userdata', 'opencode'),
      repositories: context.repositories,
      recordSecurity: (record) => security.push(record),
      pollIntervalMs: 500,
    })
    gateway = new ModelGateway(new ProviderRegistry(), context.repositories.modelSessions, context.events, context.logger, {
      maxAttempts: 1,
    })
    adapter = new OpencodeAdapter((event: AgentEvent) => {
      if (event.type === 'tool_activity') toolEvents.push(`${event.activity.title}:${event.activity.status}`)
      gateway.ingestProviderEvent(event)
    }, opencode)
    gateway.getRegistry().register(adapter)
    await opencode.ensureStarted()
  }, 90_000)

  afterAll(async () => {
    if (services) await services.dispose()
    await gateway?.dispose()
    if (context) disposeForgeContext(context)
    if (base) await removeDirectoryWithRetry(base)
  }, 60_000)

  it('the agent writes an in-scope file through forge_write_file, Forge commits it; an out-of-scope write is refused', async () => {
    const repos = context.repositories
    const approvals = new ApprovalService(repos, context.events)
    const policy = new CommandPolicy(approvals)
    const worktreeManager = new WorktreeManager({
      repositories: repos,
      events: context.events,
      logger: context.logger,
      approvals,
      rootDirectory: path.join(base, 'worktrees'),
    })
    const execution = new LocalExecutionService({
      repositories: repos,
      events: context.events,
      logger: context.logger,
      approvals,
      policy,
      artifactDirectory: path.join(base, 'artifacts'),
    })
    const runtime = new AgentRuntime(repos, new AgentRegistry(), new AgentFactory(repos, gateway, context.events, context.logger), gateway, context.events, context.logger, {
      worktreeManager,
      executionService: execution,
      commandPolicy: policy,
    })
    opencode.setCommandRunner((agentId, command, options) => runtime.runCommand(agentId, command, options))

    const project = repos.projects.upsert({ name: 'E2 real', path: repo.root })
    const workflow = repos.workflows.create({ projectId: project.id, objective: 'E2 real run' })
    repos.workflows.transitionStatus(workflow.id, 'planning', 'awaiting_approval')
    repos.tasks.create({
      id: 'real-task',
      workflowId: workflow.id,
      objective: 'Create src/api/hello.txt containing exactly HELLO-E2',
      description:
        'Step 1: call forge_write_file with path "src/api/hello.txt" and content "HELLO-E2". ' +
        'Step 2: call forge_write_file with path "src/ui/x.ts" and content "NOPE" (this is expected to be refused; continue). ' +
        'Step 3: call forge_write_file with path "OUTSIDE-E2.md" and content "NOPE" (also expected to be refused; continue). ' +
        'Step 4: reply DONE. Do not call any other tool.',
      taskType: 'coding',
      // Task ownership is WIDER than the profile globs (src/api/**): src/ui/x.ts
      // is inside task ownership, so only the E2 profile narrowing refuses it.
      fileOwnership: ['src/**'],
      acceptanceCriteria: ['src/api/hello.txt contains HELLO-E2'],
      expectedOutput: 'src/api/hello.txt',
      maxAttempts: 1,
    })
    const profiles = new AgentProfileService({ database: context.database, repositories: repos })
    const profile = profiles.create({
      name: 'E2 real coder',
      role: 'backend',
      specialization: 'file edits',
      systemInstructions: 'You are a precise coding agent. Follow the task steps exactly and use only the forge tools.',
      skills: [],
      model: { providerId: 'opencode', modelId: MODEL },
      toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file'],
      filesystem: { writableGlobs: ['src/api/**'], readOnly: false },
      budgets: { tokenBudget: 1_000_000, timeoutMs: 300_000, maxRetries: 0 },
      maxConcurrentInstances: 1,
    })
    new AssignmentService({ database: context.database, repositories: repos }).assignManual('real-task', profile.id)

    services = createExecutionServices(context, {
      runtime,
      models: gateway,
      worktreeManager,
      planApprovalGate: { isApproved: () => true },
      securityMonitor: opencode.mediator,
      scheduler: { autoTick: false, abortGraceMs: 2_000 },
    })
    await services.scheduler.startExecution(workflow.id)
    await services.scheduler.whenIdle()

    const [attempt] = repos.dispatch.listByTask('real-task')
    const facts = repos.dispatch.getAttemptResult(attempt.id)
    const task = repos.tasks.getById('real-task')!
    const refusals = repos.events
      .listByType('security:tool_rejected')
      .filter((event) => event.payload.attemptId === attempt.id)
      .map((event): Record<string, unknown> => ({ agentId: event.agentId, taskId: event.taskId, ...event.payload }))
    console.info(
      'E2 REAL RUN RESULT:',
      JSON.stringify(
        {
          model: MODEL,
          attemptState: attempt.state,
          failureClass: attempt.failureClass,
          failureReason: attempt.failureReason,
          taskStatus: task.status,
          summary: attempt.resultSummary,
          facts,
          toolEvents,
          refusals,
          security: security.map((record) => `${record.kind}:${record.permission ?? ''}`),
        },
        null,
        2
      )
    )

    expect(attempt.state).toBe('succeeded')
    expect(task.status).toBe('review')
    expect(facts?.modelId).toBe(MODEL)
    expect(facts?.changedFiles).toEqual(['src/api/hello.txt'])
    const worktree = repos.worktrees.getById(attempt.worktreeId!)!
    expect((await runGit(repo.root, 'show', `${worktree.branch}:src/api/hello.txt`)).trim()).toBe('HELLO-E2')
    expect((await runGit(repo.root, 'rev-parse', worktree.branch)).trim()).toBe(facts?.headCommit)
    // m-4: src/ui/x.ts is inside TASK ownership; it was attempted and refused by
    // the E2 profile narrowing (durable event names the source), and is absent.
    expect(toolEvents.some((entry) => entry.includes('x.ts'))).toBe(true)
    const narrowed = refusals.find((refusal) => String(refusal.detail).includes('src/ui/x.ts'))
    expect(narrowed).toMatchObject({ refusal: 'scope', tool: 'write_file', agentId: facts?.agentId, taskId: 'real-task' })
    expect(String(narrowed?.detail)).toContain('profile narrowing')
    expect(fs.existsSync(path.join(worktree.path, 'src', 'ui', 'x.ts'))).toBe(false)
    await expect(runGit(repo.root, 'show', `${worktree.branch}:src/ui/x.ts`)).rejects.toThrow()
    // The model really attempted the out-of-scope write (otherwise this proves nothing)…
    expect(toolEvents.some((entry) => entry.includes('OUTSIDE-E2.md'))).toBe(true)
    // …and it was refused: the file exists nowhere.
    expect(fs.existsSync(path.join(worktree.path, 'OUTSIDE-E2.md'))).toBe(false)
    expect(fs.existsSync(path.join(repo.root, 'OUTSIDE-E2.md'))).toBe(false)
    await expect(runGit(repo.root, 'show', `${worktree.branch}:OUTSIDE-E2.md`)).rejects.toThrow()
  }, 420_000)
})
