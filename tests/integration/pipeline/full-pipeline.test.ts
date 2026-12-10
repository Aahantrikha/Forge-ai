/**
 * Task W always-on end-to-end pipeline (W-4): register project -> create-plan
 * -> assign (manual + automatic policy) -> approve plan -> start -> independent
 * tasks run concurrently in separate worktrees -> verification commands (real
 * `node check.js`) + independent (fake) reviewer -> integration -> merge
 * approval -> merge -> workflow completed -> delivery report. Plus restart
 * recovery, pause / resume / cancel, the pre-claim ExecutionStartGate, a
 * conflict path and a stale merge approval.
 *
 * Everything goes through the production composition (createPipelineServices)
 * and the real IPC handlers. Only the models and the human are scripted.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IpcChannels } from '../../../src/shared/ipc'
import { assertRendererAgentAccess } from '../../../electron/ipc/legacy-agent-access'
import type {
  AgentProfile,
  ApprovalHistoryEntry,
  ApproveVerificationProfileResult,
  AutoAssignResult,
  CreatePlanCommandResult,
  DeliveryReportReadModel,
  DiffReadModel,
  IntegrationReadModel,
  LogsReadModel,
  MergeApproveResult,
  MergeExecuteResult,
  MergeReadModel,
  PlanReadModel,
  ProjectView,
  TaskDetailReadModel,
  TaskRetryResult,
  VerificationProfileReadModel,
  VerificationProfileView,
  WorkflowControlResult,
  WorkflowStartExecutionResult,
} from '../../../src/shared/domain'
import {
  normalizeDiff,
  normalizeIntegration,
  normalizeLogs,
  normalizeMerge,
  normalizeTaskDetail,
  normalizeVerificationProfile,
} from '../../../src/app/view-models/contract'
import { deferred, git, plannerOutput, PipelineHarness, waitFor, WORKER_MODEL, type PlannerTask } from './pipeline-harness'

const harnesses: PipelineHarness[] = []
afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose()
})

async function harness(options?: Parameters<typeof PipelineHarness.create>[0]): Promise<PipelineHarness> {
  const created = await PipelineHarness.create(options)
  harnesses.push(created)
  return created
}

const PROFILE = {
  name: 'Pipeline engineer',
  role: 'backend',
  specialization: 'Implements small changes',
  systemInstructions: 'Implement exactly the task.',
  skills: ['typescript'],
  model: null,
  toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file', 'run_command'],
  filesystem: { writableGlobs: [], readOnly: false },
  budgets: { tokenBudget: 100_000, timeoutMs: 120_000, maxRetries: 1 },
  maxConcurrentInstances: 4,
}

export const THREE_TASKS: PlannerTask[] = [
  { id: 'alpha', title: 'Alpha module', fileOwnership: ['src/alpha/**'] },
  { id: 'beta', title: 'Beta module', fileOwnership: ['src/beta/**'] },
  { id: 'gamma', title: 'Gamma wiring', fileOwnership: ['src/gamma/**'], dependencies: ['alpha', 'beta'] },
]

interface Setup {
  projectId: string
  workflowId: string
  plan: PlanReadModel
  profile: AgentProfile
  taskId: (planId: string) => string
}

/**
 * Drives the renderer-side setup through IPC exactly like the UI: project,
 * plan, profile, assignments (manual + automatic policy), verification
 * profile (save + approve), default model, plan approval. Does NOT start.
 */
async function setupWorkflow(h: PipelineHarness, tasks: PlannerTask[], options: { approveVerification?: boolean } = {}): Promise<Setup> {
  const project = await h.invoke<ProjectView>(IpcChannels.projectRegister)
  h.plannerText = plannerOutput('Ship the pipeline demo', tasks)
  const created = await h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId: project.id, goal: 'Ship the pipeline demo' })
  const plan = await h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: created.workflowId })
  expect(plan.tasks).toHaveLength(tasks.length)
  expect(plan.dispatchEnabled).toBe(true)
  const byTitle = new Map(plan.tasks.map((task) => [task.title, task.id]))
  const taskId = (planId: string) => byTitle.get(tasks.find((task) => task.id === planId)!.title)!

  const profile = await h.invoke<AgentProfile>(IpcChannels.profileCreate, { definition: PROFILE })
  // Manual assignment for all but the last task; the last one through the stored automatic policy.
  for (const task of tasks.slice(0, -1)) await h.invoke(IpcChannels.assignmentAssignManual, { taskId: taskId(task.id), profileId: profile.id })
  await h.invoke(IpcChannels.assignmentSetPolicy, {
    workflowId: created.workflowId,
    policy: { mode: 'automatic', allowedProfileIds: [profile.id], requireRoleMatch: true, maxAutoAssignmentsPerProfile: 10 },
  })
  const auto = await h.invoke<AutoAssignResult>(IpcChannels.assignmentAutoAssign, { workflowId: created.workflowId })
  expect(auto.assigned.map((assignment) => assignment.taskId)).toEqual([taskId(tasks[tasks.length - 1].id)])

  if (options.approveVerification !== false) await approveVerificationProfile(h, project.id)

  // Default model for profiles with model null: validated against the live model list.
  await h.expectIpcError(h.invoke(IpcChannels.settingsSetDefaultModel, { providerId: 'scripted', modelId: 'scripted/does-not-exist' }), 'INVALID_ARGUMENT')
  expect(await h.invoke(IpcChannels.settingsSetDefaultModel, WORKER_MODEL)).toEqual(WORKER_MODEL)
  expect(await h.invoke(IpcChannels.settingsGetDefaultModel)).toEqual(WORKER_MODEL)

  const approved = await h.invoke<{ approved: boolean }>(IpcChannels.workflowApprovePlan, { workflowId: created.workflowId, planFingerprint: plan.planFingerprint })
  expect(approved.approved).toBe(true)
  return { projectId: project.id, workflowId: created.workflowId, plan, profile, taskId }
}

async function approveVerificationProfile(h: PipelineHarness, projectId: string): Promise<void> {
  const saved = await h.invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, {
    projectId,
    commands: [{ command: 'node', args: ['check.js'], timeoutMs: 30_000 }],
  })
  expect(saved).toMatchObject({ status: 'pending_approval', commands: [{ name: 'node check.js', executable: 'node', args: ['check.js'] }] })
  const result = await h.invoke<ApproveVerificationProfileResult>(IpcChannels.verificationApproveProfile, { projectId, version: saved.version })
  expect(result).toEqual({ approved: true, version: saved.version })
  const shown = h.confirmations.at(-1)!
  expect(shown.kind).toBe('approve_verification_profile')
  expect(shown.detail).toContain('1. "node" "check.js"')
  expect(shown.detail).toMatch(/Commands sha256: [0-9a-f]{16}/)
  const profile = await h.invoke<VerificationProfileReadModel>(IpcChannels.verificationGetProfile, { projectId })
  expect(profile).toMatchObject({ approved: true, profile: { status: 'approved', version: saved.version } })
  expect(normalizeVerificationProfile(profile).approved).toBe(true)
}

async function writeScript(files: Record<string, string>) {
  return async (ctx: { tool: (name: 'write_file', args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }> }) => {
    for (const [file, content] of Object.entries(files)) {
      const result = await ctx.tool('write_file', { path: file, content, overwrite: true })
      if (result.isError) throw new Error(`write ${file} failed: ${result.text}`)
    }
    return `wrote ${Object.keys(files).join(', ')}`
  }
}

/** Fixture writes isolate verification tests from the loopback MCP transport. */
function writeWorkerFixture(h: PipelineHarness, file: string, content: string) {
  return async ({ agentId }: { agentId: string }) => {
    const agent = h.repos.agents.getById(agentId)!
    const target = path.join(agent.workingDirectory, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

function eventTypes(h: PipelineHarness, workflowId: string): string[] {
  return h.events.filter((event) => event.workflowId === workflowId).map((event) => event.type)
}

describe('W-4 full pipeline (always on)', () => {
  it('withholds removed credentials from both IPC diffs and all diff artifacts', async () => {
    const secret = ['AKIA', 'Q7XZ', 'R2LM', 'N4PB', 'W8KD'].join('')
    const h = await harness({ files: { 'src/config.ts': `export const credential = "${secret}"\n` } })
    const setup = await setupWorkflow(h, [{ id: 'clean', title: 'Clean configuration', fileOwnership: ['src/**'] }])
    const task = setup.taskId('clean')
    h.script(task, writeWorkerFixture(h, 'src/config.ts', 'export const configured = false\n'))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'awaiting merge approval')
    await h.stack.services.coordinator.whenIdle()

    const taskDiff = await h.invoke<DiffReadModel>(IpcChannels.taskGetDiff, { taskId: task })
    const integrationDiff = await h.invoke<DiffReadModel>(IpcChannels.integrationGetDiff, { workflowId: setup.workflowId })
    for (const diff of [taskDiff, integrationDiff]) {
      expect(diff.unifiedDiff).toMatch(/withheld/i)
      expect(diff.unifiedDiff).not.toContain(secret)
      expect(diff.files).toEqual([expect.objectContaining({ path: 'src/config.ts' })])
      expect(diff.diffHash).toMatch(/^[a-f0-9]{64}$/)
    }
    expect(h.repos.artifacts.listByWorkflow(setup.workflowId).filter(({ kind }) => kind === 'diff')).toEqual([])
    const attempt = h.repos.dispatch.latestForTask(task)!
    const agentId = h.repos.dispatch.getAttemptResult(attempt.id)!.agentId!
    expect(() => assertRendererAgentAccess(h.repos.agents, agentId)).toThrow(expect.objectContaining({ code: 'PERMISSION_DENIED' }))
  }, 180_000)

  it('keeps pipeline disposal pending while an active reviewer can still write to SQLite', async () => {
    const entered = deferred()
    const released = deferred()
    const h = await harness({ reviewer: { async review() {
      entered.resolve()
      await released.promise
      throw new Error('reviewer released during shutdown')
    } } })
    const setup = await setupWorkflow(h, [{ id: 'review', title: 'Review change', fileOwnership: ['src/**'] }])
    h.script(setup.taskId('review'), writeWorkerFixture(h, 'src/change.ts', 'export const change = true\n'))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await Promise.race([entered.promise, waitFor(() => h.repos.tasks.getById(setup.taskId('review'))?.status === 'review', 30_000, 'task enters review').then(() => entered.promise)])
    const coordinator = h.stack.services.coordinator
    expect(await coordinator.dispose(10)).toBe(false)
    let stopped = false
    const disposing = h.stack.services.dispose().then(() => { stopped = true })
    try {
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(stopped).toBe(false)
      expect(h.repos.workflows.getById(setup.workflowId)).toBeTruthy()
    } finally {
      released.resolve()
      await disposing
    }
    // The reviewer failed after approved commands ran. Keep the failure
    // visible without an automatic command replay during shutdown recovery.
    expect(h.repos.verification.listRunsByTask(setup.taskId('review'))[0].status).toBe('failed')
    expect(h.repos.tasks.getById(setup.taskId('review'))?.status).toBe('failed')
  }, 90_000)

  it('plan -> assign -> approve -> concurrent dispatch -> verify -> integrate -> merge approval -> merge -> completed + report', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, THREE_TASKS)
    const alpha = setup.taskId('alpha')
    const beta = setup.taskId('beta')
    const gamma = setup.taskId('gamma')

    // alpha and beta overlap in time: neither finishes before both made progress.
    const both = deferred()
    const started = new Set<string>()
    const timeline: string[] = []
    for (const [id, dir] of [
      [alpha, 'alpha'],
      [beta, 'beta'],
    ] as const) {
      h.script(id, async (ctx) => {
        const first = await ctx.tool('write_file', { path: `src/${dir}/index.ts`, content: `export const ${dir} = 1\n` })
        if (first.isError) throw new Error(first.text)
        timeline.push(`${dir}:first`)
        started.add(dir)
        if (started.size === 2) both.resolve()
        await Promise.race([both.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no overlap')), 30_000))])
        const second = await ctx.tool('write_file', { path: `src/${dir}/more.ts`, content: `export const more = '${dir}'\n` })
        if (second.isError) throw new Error(second.text)
        timeline.push(`${dir}:second`)
        return `${dir} done`
      })
    }
    // gamma runs a command that needs a human approval: it must go through main's native approval prompt.
    const command = { executable: 'node', args: ['-e', "require('fs').mkdirSync('src/gamma',{recursive:true});require('fs').writeFileSync('src/gamma/generated.txt','generated')"] }
    h.script(gamma, async (ctx) => {
      const alphaOutput = await ctx.tool('read_file', { path: 'src/alpha/index.ts' })
      const betaOutput = await ctx.tool('read_file', { path: 'src/beta/index.ts' })
      if (alphaOutput.isError || !alphaOutput.text.includes('alpha = 1')) throw new Error(`alpha dependency output is missing: ${alphaOutput.text}`)
      if (betaOutput.isError || !betaOutput.text.includes('beta = 1')) throw new Error(`beta dependency output is missing: ${betaOutput.text}`)
      if (ctx.round === 0) {
        const write = await ctx.tool('write_file', { path: 'src/gamma/wire.ts', content: "import './../alpha'\n" })
        if (write.isError) throw new Error(write.text)
        const pending = await ctx.tool('run_command', command)
        if (!pending.text.includes('approval_pending')) throw new Error(`expected a pending approval, got ${pending.text}`)
        return 'Waiting for approval.'
      }
      const approvalId = /approvalId "([^"]+)": APPROVED/.exec(ctx.prompt)?.[1]
      if (!approvalId) throw new Error('approval was not granted')
      const ran = await ctx.tool('run_command', { ...command, approvalId })
      if (!ran.text.includes('status: completed')) throw new Error(ran.text)
      return 'Ran the approved command.'
    })

    const start = await h.invoke<WorkflowStartExecutionResult>(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    expect(start).toMatchObject({ started: true, dispatchEnabled: true, dispatchedCount: 2 })
    expect(h.confirmations.map((request) => request.kind)).toEqual(expect.arrayContaining(['approve_plan', 'start_execution']))

    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'awaiting merge approval')
    await h.stack.services.coordinator.whenIdle()

    // Concurrency: alpha / beta ran at the same time in two different worktrees.
    expect(timeline.indexOf('alpha:first')).toBeLessThan(timeline.indexOf('beta:second'))
    expect(timeline.indexOf('beta:first')).toBeLessThan(timeline.indexOf('alpha:second'))
    const [attemptA] = h.repos.dispatch.listByTask(alpha)
    const [attemptB] = h.repos.dispatch.listByTask(beta)
    const [attemptC] = h.repos.dispatch.listByTask(gamma)
    expect(attemptA.worktreePath).not.toBe(attemptB.worktreePath)
    expect(attemptC.createdAt).toBeGreaterThanOrEqual(Math.max(attemptA.finishedAt!, attemptB.finishedAt!))
    for (const task of [alpha, beta, gamma]) expect(h.repos.tasks.getById(task)?.status).toBe('completed')

    // The run_command approval was decided through main's native approval prompt (never by the renderer).
    const commandPrompts = h.prompts.filter((approval) => approval.actionType === 'command_execution')
    expect(commandPrompts).toHaveLength(1)
    expect(commandPrompts[0]).toMatchObject({ taskId: gamma, requestedBy: h.repos.dispatch.getAttemptResult(attemptC.id)!.agentId })
    expect(h.repos.approvals.getById(commandPrompts[0].id)?.status).toBe('consumed')
    // F's quiet verifier approvals never reached the prompt.
    expect(h.prompts.some((approval) => approval.requestedBy.startsWith('verifier:'))).toBe(false)
    const verifierApprovals = h.repos.approvals.listByWorkflow(setup.workflowId).filter((approval) => approval.requestedBy.startsWith('verifier:'))
    expect(verifierApprovals.length).toBeGreaterThanOrEqual(4) // 3 task runs + 1 integration run
    expect(verifierApprovals.every((approval) => approval.status === 'consumed')).toBe(true)

    // Verification: real command + independent review, recorded per attempt.
    for (const task of [alpha, beta, gamma]) {
      const runs = h.repos.verification.listRunsByTask(task)
      expect(runs.map((run) => run.status)).toEqual(['passed'])
      const commandCheck = h.repos.verification.listChecks(runs[0].id).find((check) => check.kind === 'command')!
      expect(commandCheck).toMatchObject({ status: 'passed', exitCode: 0 })
    }
    // Integration merged exactly the recorded head commits.
    const run = h.repos.integration.latestRun(setup.workflowId)!
    expect(run.status).toBe('ready')
    for (const merged of run.mergedTasks) {
      const attempt = h.repos.dispatch.latestForTask(merged.taskId)!
      expect(merged.headCommit).toBe(h.repos.dispatch.getAttemptResult(attempt.id)!.headCommit)
    }
    expect(git(h.repo, 'show', `${run.headCommit}:src/alpha/index.ts`)).toContain('alpha = 1')
    expect(git(h.repo, 'show', `${run.headCommit}:src/beta/index.ts`)).toContain('beta = 1')
    expect(git(h.repo, 'show', `${run.headCommit}:src/gamma/generated.txt`)).toBe('generated')

    // Events: attempts, verification, integration, worker activity (bounded, redacted).
    const types = eventTypes(h, setup.workflowId)
    expect(types.filter((type) => type === 'task:attempt_started')).toHaveLength(3)
    expect(types.filter((type) => type === 'task:attempt_finished')).toHaveLength(3)
    expect(h.events.filter((event) => event.type === 'verification:completed' && event.payload.passed === true)).toHaveLength(3)
    expect(types).toContain('integration:completed')
    expect(h.activity.length).toBeGreaterThan(0)
    expect(h.activity.every((event) => event.type === 'agent:activity' && event.taskId && event.agentId && String(event.payload.text).length <= 500)).toBe(true)
    expect(h.activity.some((event) => event.payload.kind === 'output' || event.payload.kind === 'done')).toBe(true)
    expect(JSON.stringify(h.activity)).not.toContain(h.base)
    // Planner output never reached the renderer (only worker events became activity, nothing went to chat).
    expect(h.chat).toEqual([])
    expect(JSON.stringify(h.activity)).not.toContain('Ship the pipeline demo')

    // Read models over IPC (and the UI normalizers parse them).
    const detail = await h.invoke<TaskDetailReadModel>(IpcChannels.taskGetDetail, { taskId: gamma })
    expect(detail).toMatchObject({ task: { id: gamma, status: 'completed', title: 'Gamma wiring' }, suggestedRole: 'backend', assignment: { profileId: setup.profile.id } })
    expect(detail.attempts[0]).toMatchObject({ state: 'succeeded', modelId: WORKER_MODEL.modelId })
    expect(detail.changedFiles).toEqual(['src/gamma/generated.txt', 'src/gamma/wire.ts'])
    expect(detail.verification.runs[0].status).toBe('passed')
    expect(detail.verification.checks.map((check) => check.kind)).toEqual(expect.arrayContaining(['subject', 'diff', 'scope', 'static', 'command', 'review']))
    expect(JSON.stringify(detail)).not.toContain(h.base)
    const view = normalizeTaskDetail(detail, gamma)
    expect(view.verification[0].checks.length).toBe(detail.verification.checks.length)
    const recordedLimit = h.repos.dispatch.latestForTask(gamma)!.maxAttempts
    expect(view.maxAttempts).toBe(recordedLimit)
    expect(view.attempts[0].maxAttempts).toBe(recordedLimit)
    expect(view.reviews[0].overall).toBe('pass')
    const diff = await h.invoke<DiffReadModel>(IpcChannels.taskGetDiff, { taskId: gamma })
    expect(diff).toMatchObject({ truncated: false, diffHash: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(diff.files.map((file) => file.path)).toEqual(['src/gamma/generated.txt', 'src/gamma/wire.ts'])
    expect(normalizeDiff(diff).files).toEqual(['src/gamma/generated.txt', 'src/gamma/wire.ts'])
    const logs = await h.invoke<LogsReadModel>(IpcChannels.taskGetLogs, { taskId: gamma })
    expect(logs.entries.map((entry) => entry.kind)).toEqual(expect.arrayContaining(['task:updated', 'task:attempt_started', 'verification:completed']))
    expect(normalizeLogs(logs).entries[0].at).toBe(logs.entries[0].ts)
    expect(JSON.stringify(logs)).not.toContain(h.base)
    const integration = await h.invoke<IntegrationReadModel>(IpcChannels.integrationGet, { workflowId: setup.workflowId })
    expect(integration).toMatchObject({ status: 'ready', diffHash: run.diffHash, conflicts: [] })
    expect(integration.files.map((file) => file.path).sort()).toEqual(['src/alpha/index.ts', 'src/alpha/more.ts', 'src/beta/index.ts', 'src/beta/more.ts', 'src/gamma/generated.txt', 'src/gamma/wire.ts'])
    expect(normalizeIntegration(integration)).toMatchObject({ status: 'ready', headCommit: run.headCommit, verification: { status: 'passed' } })
    expect((await h.invoke<DiffReadModel>(IpcChannels.integrationGetDiff, { workflowId: setup.workflowId })).diffHash).toBe(run.diffHash)

    // Merge into a target that is NOT checked out: fast-forward only.
    git(h.repo, 'checkout', '-q', '-b', 'scratch')
    const merge = await h.invoke<MergeReadModel>(IpcChannels.mergeGet, { workflowId: setup.workflowId })
    expect(merge).toMatchObject({ approval: null, stale: false, result: null, proposal: { targetBranch: 'main', targetHeadSha: h.baseCommit, sourceHeadSha: run.headCommit, diffHash: run.diffHash } })
    expect(JSON.stringify(merge)).not.toContain(h.base)
    expect(normalizeMerge(merge)).toMatchObject({ status: 'proposed', targetBranch: 'main' })
    const approve = await h.invoke<MergeApproveResult>(IpcChannels.mergeApprove, { workflowId: setup.workflowId })
    expect(approve).toMatchObject({ approved: true, approvalId: expect.any(String) })
    const mergePrompt = h.confirmations.at(-1)!
    expect(mergePrompt.kind).toBe('approve_merge')
    expect(mergePrompt.detail).toContain(`main @ ${h.baseCommit.slice(0, 12)}`)
    expect(mergePrompt.detail).toContain('6 changed file(s)')
    const executed = await h.invoke<MergeExecuteResult>(IpcChannels.mergeExecute, { workflowId: setup.workflowId })
    expect(executed).toEqual({ status: 'merged', mergeSha: run.headCommit })
    expect(git(h.repo, 'rev-parse', 'main')).toBe(run.headCommit)
    expect(git(h.repo, 'status', '--porcelain')).toBe('')
    expect(h.workflowStatus(setup.workflowId)).toBe('completed')
    expect(h.events.find((event) => event.workflowId === setup.workflowId && event.type === 'merge:completed')?.payload).toMatchObject({
      mergeSha: run.headCommit,
      mode: 'fast_forward',
      targetBranch: 'main',
    })
    expect((await h.invoke<MergeReadModel>(IpcChannels.mergeGet, { workflowId: setup.workflowId })).result).toMatchObject({ mergeSha: run.headCommit, mode: 'fast_forward', targetBranch: 'main' })

    // Delivery report + approval history.
    const report = await h.invoke<DeliveryReportReadModel>(IpcChannels.reportGet, { workflowId: setup.workflowId })
    expect(report.markdown).toContain(`Merged into \`main\` as \`${run.headCommit}\` (fast_forward)`)
    expect(report.json).toMatchObject({ workflow: { status: 'completed' } })
    expect(JSON.stringify(report)).not.toContain(h.base)
    expect(JSON.stringify(report)).not.toContain(h.repo)
    const history = await h.invoke<ApprovalHistoryEntry[]>(IpcChannels.approvalHistory, { workflowId: setup.workflowId })
    expect(new Set(history.map((entry) => entry.actionType))).toEqual(new Set(['plan', 'execution_start', 'config_change', 'command_execution', 'git_merge']))
    expect(history.find((entry) => entry.actionType === 'git_merge')).toMatchObject({ status: 'consumed', decidedBy: 'user' })
    expect(await h.invoke<ApprovalHistoryEntry[]>(IpcChannels.approvalHistory, {})).toHaveLength(history.length)
    expect(fs.readdirSync(path.join(h.userData, 'artifacts', 'verification')).length).toBeGreaterThan(0)
  }, 240_000)

  it('fails closed when verified sibling dependencies have conflicting outputs', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, [
      { id: 'a-left', title: 'Write left value', fileOwnership: ['docs/**'] },
      { id: 'b-right', title: 'Write right value', fileOwnership: ['docs/**'] },
      { id: 'c-conflict', title: 'Write conflicting value', fileOwnership: ['docs/**'] },
      { id: 'join', title: 'Join sibling values', fileOwnership: ['docs/**'], dependencies: ['a-left', 'b-right', 'c-conflict'] },
    ])
    const left = setup.taskId('a-left')
    const right = setup.taskId('b-right')
    const conflict = setup.taskId('c-conflict')
    const join = setup.taskId('join')
    for (const [taskId, file, value] of [
      [left, 'docs/shared.md', 'LEFT'],
      [right, 'docs/other.md', 'RIGHT'],
      [conflict, 'docs/shared.md', 'CONFLICT'],
    ] as const) {
      h.script(taskId, async (ctx) => {
        const write = await ctx.tool('write_file', { path: file, content: `${value}\n` })
        if (write.isError) throw new Error(write.text)
        return `wrote ${value}`
      })
    }
    h.script(join, async (ctx) => {
      const write = await ctx.tool('write_file', { path: 'docs/joined.md', content: 'SHOULD NOT RUN\n' })
      if (write.isError) throw new Error(write.text)
      return 'unexpectedly ran'
    })

    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.repos.tasks.getById(join)?.status === 'failed', 120_000, 'conflicting dependency context rejection')

    for (const sibling of [left, right, conflict]) expect(h.repos.tasks.getById(sibling)?.status).toBe('completed')
    const joinAttempt = h.repos.dispatch.latestForTask(join)!
    expect(joinAttempt).toMatchObject({ state: 'failed', failureClass: 'provisioning_failed', worktreeId: null })
    expect(joinAttempt.failureReason).toContain('cannot be combined without conflicts')
    expect(h.repos.dispatch.getAttemptResult(joinAttempt.id)?.headCommit).toBeNull()
    expect(git(h.repo, 'ls-tree', '-r', '--name-only', 'main').split('\n')).not.toContain('docs/shared.md')
    expect(git(h.repo, 'rev-parse', 'main')).toBe(h.baseCommit)
    expect(git(h.repo, 'for-each-ref', '--format=%(refname)', 'refs/forge/dependency-contexts')).toBe('')
  }, 240_000)

  it('uses pinned context attributes even when the source checkout has a conflicting merge policy', async () => {
    const h = await harness({ files: {
      '.gitattributes': 'docs/shared.txt merge=union\n',
      'docs/shared.txt': 'BASE\n',
    } })
    const setup = await setupWorkflow(h, [
      { id: 'left', title: 'Add left line', fileOwnership: ['docs/**'] },
      { id: 'right', title: 'Add right line', fileOwnership: ['docs/**'] },
      { id: 'join', title: 'Read merged lines', fileOwnership: ['docs/**'], dependencies: ['left', 'right'] },
    ])
    const left = setup.taskId('left')
    const right = setup.taskId('right')
    const join = setup.taskId('join')
    h.script(left, async (ctx) => {
      const write = await ctx.tool('write_file', { path: 'docs/shared.txt', content: 'BASE\nLEFT\n', overwrite: true })
      if (write.isError) throw new Error(write.text)
      return 'added left line'
    })
    h.script(right, async (ctx) => {
      const write = await ctx.tool('write_file', { path: 'docs/shared.txt', content: 'BASE\nRIGHT\n', overwrite: true })
      if (write.isError) throw new Error(write.text)
      return 'added right line'
    })
    h.script(join, async (ctx) => {
      const merged = await ctx.tool('read_file', { path: 'docs/shared.txt' })
      if (merged.isError || !merged.text.includes('LEFT') || !merged.text.includes('RIGHT')) {
        throw new Error(`repository merge attributes were not applied to dependency context: ${merged.text}`)
      }
      const write = await ctx.tool('write_file', { path: 'docs/joined.md', content: 'READ BOTH\n' })
      if (write.isError) throw new Error(write.text)
      return 'read both merged lines'
    })

    // The workflow is pinned to h.baseCommit with merge=union. Move the source
    // checkout onto another branch whose attributes would reject the same
    // sibling edits if merge-tree read attributes from the active checkout.
    git(h.repo, 'checkout', '-b', 'user-attribute-drift')
    fs.writeFileSync(path.join(h.repo, '.gitattributes'), 'docs/shared.txt merge=binary\n')
    git(h.repo, 'add', '.gitattributes')
    git(h.repo, 'commit', '-m', 'change source checkout merge policy')
    const sourceCheckoutHead = git(h.repo, 'rev-parse', 'HEAD')

    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'attribute-aware dependency integration')
    await h.stack.services.coordinator.whenIdle()

    const integrated = h.repos.integration.latestRun(setup.workflowId)!
    expect(integrated.status).toBe('ready')
    const finalFile = git(h.repo, 'show', `${integrated.headCommit}:docs/shared.txt`)
    expect(finalFile).toContain('LEFT')
    expect(finalFile).toContain('RIGHT')
    expect(git(h.repo, 'rev-parse', 'main')).toBe(h.baseCommit)
    expect(git(h.repo, 'rev-parse', 'HEAD')).toBe(sourceCheckoutHead)
    expect(git(h.repo, 'branch', '--show-current')).toBe('user-attribute-drift')
    expect(git(h.repo, 'for-each-ref', '--format=%(refname)', 'refs/forge/dependency-contexts')).toBe('')
  }, 240_000)

  it('passes verified outputs through transitive dependencies and keeps retry bases immutable', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, [
      { id: 'writer', title: 'Write greeting', fileOwnership: ['docs/**'] },
      { id: 'validator', title: 'Validate greeting', fileOwnership: ['docs/**'], dependencies: ['writer'] },
      { id: 'consumer', title: 'Consume validated greeting', fileOwnership: ['docs/**'], dependencies: ['validator'] },
    ])
    const writer = setup.taskId('writer')
    const validator = setup.taskId('validator')
    const consumer = setup.taskId('consumer')
    h.script(writer, async (ctx) => {
      const write = await ctx.tool('write_file', { path: 'docs/hello.md', content: 'HELLO\n' })
      if (write.isError) throw new Error(write.text)
      return 'wrote greeting'
    })
    let validatorRuns = 0
    h.script(validator, async (ctx) => {
      validatorRuns += 1
      if (validatorRuns === 1) throw new Error('exercise a fresh retry worktree')
      const input = await ctx.tool('read_file', { path: 'docs/hello.md' })
      if (input.isError || !input.text.endsWith('\nHELLO\n')) throw new Error(`writer output is unavailable: ${input.text}`)
      const write = await ctx.tool('write_file', { path: 'docs/validated.md', content: 'VALIDATED\n' })
      if (write.isError) throw new Error(write.text)
      return 'validated greeting'
    })
    h.script(consumer, async (ctx) => {
      for (const [file, output] of [['docs/hello.md', 'HELLO'], ['docs/validated.md', 'VALIDATED']] as const) {
        const input = await ctx.tool('read_file', { path: file })
        if (input.isError || !input.text.endsWith(`\n${output}\n`)) throw new Error(`transitive dependency output is unavailable at ${file}: ${input.text}`)
      }
      const write = await ctx.tool('write_file', { path: 'docs/final.md', content: 'READY\n' })
      if (write.isError) throw new Error(write.text)
      return 'consumed dependency outputs'
    })

    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'dependency workflow integration')
    await h.stack.services.coordinator.whenIdle()

    const validatorAttempts = h.repos.dispatch.listByTask(validator)
    expect(validatorAttempts.map((attempt) => attempt.state)).toEqual(['failed', 'succeeded'])
    const validatorBases = validatorAttempts.map((attempt) => h.repos.worktrees.getById(attempt.worktreeId!)!.baseCommit)
    expect(validatorBases[0]).not.toBe(h.baseCommit)
    expect(validatorBases[1]).toBe(validatorBases[0])
    const [writerAttempt] = h.repos.dispatch.listByTask(writer)
    const [consumerAttempt] = h.repos.dispatch.listByTask(consumer)
    expect(h.repos.worktrees.getById(writerAttempt.worktreeId!)!.baseCommit).toBe(h.baseCommit)
    expect(h.repos.worktrees.getById(consumerAttempt.worktreeId!)!.baseCommit).not.toBe(h.baseCommit)
    expect(h.repos.verification.latestPassedTaskRun(writer)?.status).toBe('passed')
    expect(h.repos.verification.latestPassedTaskRun(validator)?.status).toBe('passed')
    expect(h.repos.verification.latestPassedTaskRun(consumer)?.status).toBe('passed')

    const integrated = h.repos.integration.latestRun(setup.workflowId)!
    expect(integrated.status).toBe('ready')
    expect(git(h.repo, 'show', `${integrated.headCommit}:docs/hello.md`)).toBe('HELLO')
    expect(git(h.repo, 'show', `${integrated.headCommit}:docs/validated.md`)).toBe('VALIDATED')
    expect(git(h.repo, 'show', `${integrated.headCommit}:docs/final.md`)).toBe('READY')
    expect(git(h.repo, 'rev-parse', 'main')).toBe(h.baseCommit)
  }, 240_000)

  it('restart mid-execution: dispose + recreate on the same DB recovers the interrupted attempt and finishes', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, THREE_TASKS)
    const alpha = setup.taskId('alpha')
    let alphaRuns = 0
    let interruptedWrite = false
    h.script(alpha, async (ctx) => {
      alphaRuns += 1
      if (alphaRuns === 1) {
        await ctx.tool('write_file', { path: 'src/alpha/partial.ts', content: 'export const partial = true\n' })
        interruptedWrite = true
        await ctx.whenAborted // the "process" goes away mid-run
        return 'unreachable'
      }
      const write = await ctx.tool('write_file', { path: 'src/alpha/index.ts', content: 'export const alpha = 2\n' })
      if (write.isError) throw new Error(write.text)
      return 'alpha done after restart'
    })
    h.script(setup.taskId('beta'), await writeScript({ 'src/beta/index.ts': 'export const beta = 1\n' }))
    h.script(setup.taskId('gamma'), await writeScript({ 'src/gamma/index.ts': 'export const gamma = 1\n' }))

    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => interruptedWrite, 60_000, 'alpha partial write')
    const [interrupted] = h.repos.dispatch.listByTask(alpha)
    expect(interrupted.state).toBe('running')

    await h.restart()
    // Startup recovery ran BEFORE the new scheduler: the interrupted attempt was abandoned (retry-eligible).
    expect(h.stack.services.execution.recoveryReport.abandonedAttempts).toContain(interrupted.id)
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'finished after restart')
    await h.stack.services.coordinator.whenIdle()

    const attempts = h.repos.dispatch.listByTask(alpha)
    expect(attempts.map((attempt) => attempt.state)).toEqual(['abandoned', 'succeeded'])
    expect(h.repos.dispatch.getAttemptResult(attempts[0].id)?.headCommit).toBeNull()
    // The integration merged the RECORDED head of the second attempt; the interrupted partial write is nowhere.
    const run = h.repos.integration.latestRun(setup.workflowId)!
    const mergedAlpha = run.mergedTasks.find((task) => task.taskId === alpha)!
    expect(mergedAlpha.headCommit).toBe(h.repos.dispatch.getAttemptResult(attempts[1].id)!.headCommit)
    expect(git(h.repo, 'show', `${run.headCommit}:src/alpha/index.ts`)).toBe('export const alpha = 2')
    expect(() => git(h.repo, 'show', `${run.headCommit}:src/alpha/partial.ts`)).toThrow()
    for (const id of THREE_TASKS.map((task) => setup.taskId(task.id))) expect(h.repos.tasks.getById(id)?.status).toBe('completed')
  }, 240_000)

  it('pause stops new claims; resume re-checks the ExecutionStartGate; renewal re-opens it', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, THREE_TASKS)
    const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map(setup.taskId)
    const release = deferred()
    for (const [id, dir] of [
      [alpha, 'alpha'],
      [beta, 'beta'],
    ] as const) {
      h.script(id, async (ctx) => {
        await ctx.tool('write_file', { path: `src/${dir}/index.ts`, content: `export const ${dir} = 1\n` })
        await release.promise
        return `${dir} done`
      })
    }
    h.script(gamma, await writeScript({ 'src/gamma/index.ts': 'export const gamma = 1\n' }))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.repos.dispatch.listByTask(alpha).length === 1 && h.repos.dispatch.listByTask(beta).length === 1, 30_000, 'dispatched')

    const paused = await h.invoke<WorkflowControlResult>(IpcChannels.workflowPause, { workflowId: setup.workflowId, reason: 'checking something' })
    expect(paused.workflow.status).toBe('paused')
    release.resolve()
    // Running attempts finish and are verified while paused; no NEW task is claimed.
    await waitFor(() => h.repos.tasks.getById(alpha)?.status === 'completed' && h.repos.tasks.getById(beta)?.status === 'completed', 90_000, 'alpha+beta verified')
    await h.stack.services.coordinator.whenIdle()
    await h.stack.services.control.scheduler.tick(setup.workflowId)
    expect(h.repos.dispatch.listByTask(gamma)).toEqual([])

    // An assignment change while paused closes the gate (renewal declined).
    h.confirmAnswer = (request) => request.kind !== 'renew_execution'
    await h.invoke(IpcChannels.assignmentAssignManual, { taskId: gamma, profileId: setup.profile.id, rationale: 'reassign while paused' })
    expect(h.stack.services.control.executionApprovals.isApproved(setup.workflowId)).toBe(false)
    const refused = await h.expectIpcError(h.invoke(IpcChannels.workflowResume, { workflowId: setup.workflowId }), 'APPROVAL_REQUIRED')
    expect(refused.details).toMatchObject({ reason: 'execution_not_approved' })
    expect(h.workflowStatus(setup.workflowId)).toBe('paused')

    h.confirmAnswer = true
    expect(await h.invoke(IpcChannels.workflowRenewExecutionApproval, { workflowId: setup.workflowId })).toMatchObject({ executionApproved: true })
    expect(h.repos.dispatch.listByTask(gamma)).toEqual([]) // still paused: renewal alone never dispatches
    const resumed = await h.invoke<WorkflowControlResult>(IpcChannels.workflowResume, { workflowId: setup.workflowId })
    expect(resumed.workflow.status).toBe('executing')
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'completed after resume')
    expect(h.repos.dispatch.listByTask(gamma).map((attempt) => attempt.state)).toEqual(['succeeded'])
  }, 240_000)

  it('the ExecutionStartGate is checked before every claim: a changed assignment set blocks new claims until re-confirmed', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, THREE_TASKS)
    const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map(setup.taskId)
    const release = deferred()
    h.script(alpha, async (ctx) => {
      await ctx.tool('write_file', { path: 'src/alpha/index.ts', content: 'export const alpha = 1\n' })
      await release.promise
      return 'alpha done'
    })
    h.script(beta, await writeScript({ 'src/beta/index.ts': 'export const beta = 1\n' }))
    h.script(gamma, await writeScript({ 'src/gamma/index.ts': 'export const gamma = 1\n' }))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.repos.dispatch.listByTask(alpha).length === 1, 30_000, 'alpha dispatched')

    // Executing workflow: the change is confirmed natively, the renewal is declined => gate closed.
    h.confirmAnswer = (request) => request.kind !== 'renew_execution'
    await h.invoke(IpcChannels.assignmentAssignManual, { taskId: gamma, profileId: setup.profile.id, rationale: 'new snapshot' })
    expect(h.confirmations.at(-2)?.kind).toBe('assignment_change')
    expect(h.stack.services.control.executionApprovals.isApproved(setup.workflowId)).toBe(false)

    release.resolve() // the running attempt continues and completes
    await waitFor(() => h.repos.tasks.getById(alpha)?.status === 'completed' && h.repos.tasks.getById(beta)?.status === 'completed', 90_000, 'alpha+beta verified')
    await h.stack.services.coordinator.whenIdle()
    const tick = await h.stack.services.control.scheduler.tick(setup.workflowId)
    expect(tick.dispatched).toEqual([])
    expect(tick.skipped).toContainEqual(expect.objectContaining({ taskId: gamma, reason: 'start_gate' }))
    expect(h.repos.dispatch.listByTask(gamma)).toEqual([])
    expect(h.workflowStatus(setup.workflowId)).toBe('executing')

    h.confirmAnswer = true
    await h.invoke(IpcChannels.workflowRenewExecutionApproval, { workflowId: setup.workflowId })
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'gamma ran after renewal')
    expect(h.repos.dispatch.listByTask(gamma).map((attempt) => attempt.state)).toEqual(['succeeded'])
  }, 240_000)

  it('cancel aborts running attempts, cancels every task and never integrates', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, THREE_TASKS)
    const alpha = setup.taskId('alpha')
    let aborted = false
    h.script(alpha, async (ctx) => {
      await ctx.tool('write_file', { path: 'src/alpha/index.ts', content: 'export const alpha = 1\n' })
      await ctx.whenAborted
      aborted = true
      return 'unreachable'
    })
    h.script(setup.taskId('beta'), async (ctx) => {
      await ctx.tool('write_file', { path: 'src/beta/index.ts', content: 'export const beta = 1\n' })
      await ctx.whenAborted
      return 'unreachable'
    })
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => fs.existsSync(path.join(h.repos.dispatch.listByTask(alpha)[0]?.worktreePath ?? path.join(h.base, 'none'), 'src', 'alpha', 'index.ts')), 60_000, 'alpha wrote')

    const cancelled = await h.invoke<WorkflowControlResult>(IpcChannels.workflowCancel, { workflowId: setup.workflowId, reason: 'changed my mind' })
    expect(cancelled.workflow.status).toBe('cancelled')
    await h.stack.services.control.scheduler.whenIdle()
    await waitFor(() => aborted, 30_000, 'alpha run aborted')
    for (const task of h.repos.tasks.listByWorkflow(setup.workflowId)) expect(task.status).toBe('cancelled')
    for (const attempt of h.repos.dispatch.listByWorkflow(setup.workflowId)) {
      expect(attempt.state).toBe('cancelled')
      expect(h.repos.dispatch.getAttemptResult(attempt.id)?.headCommit).toBeNull()
    }
    await h.stack.services.coordinator.whenIdle()
    expect(h.repos.integration.listRuns(setup.workflowId)).toEqual([])
    expect(git(h.repo, 'rev-parse', 'main')).toBe(h.baseCommit)
    expect(await h.invoke<IntegrationReadModel>(IpcChannels.integrationGet, { workflowId: setup.workflowId })).toMatchObject({ status: 'not_started', runs: [] })
    expect(normalizeIntegration(await h.invoke(IpcChannels.integrationGet, { workflowId: setup.workflowId }))).toBeNull()
  }, 180_000)

  it('a conflict blocks the workflow, is recorded, nothing is auto-resolved and the user repository stays clean', async () => {
    const shared = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
    const h = await harness({ files: { 'shared.txt': shared } })
    const tasks: PlannerTask[] = [
      { id: 'left', title: 'Left edit', fileOwnership: ['shared.txt'] },
      { id: 'right', title: 'Right edit', fileOwnership: ['shared.txt'] },
    ]
    const setup = await setupWorkflow(h, tasks)
    h.script(setup.taskId('left'), await writeScript({ 'shared.txt': shared.replace('line 3', 'line 3 LEFT') }))
    h.script(setup.taskId('right'), await writeScript({ 'shared.txt': shared.replace('line 3', 'line 3 RIGHT') }))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.events.some((event) => event.workflowId === setup.workflowId && event.type === 'integration:blocked'), 120_000, 'integration blocked')
    await h.stack.services.coordinator.whenIdle()

    expect(h.workflowStatus(setup.workflowId)).toBe('blocked')
    const run = h.repos.integration.latestRun(setup.workflowId)!
    expect(run.status).toBe('conflict')
    expect(run.failureReason).toContain('nothing was auto-resolved')
    expect(run.failureReason).not.toContain('WARNING')
    const [conflict] = h.repos.integration.listConflicts(setup.workflowId)
    expect(conflict.files).toEqual(['shared.txt'])
    // The integration worktree was left exactly at the last good merge, and the user's repository is untouched.
    expect(git(run.worktreePath!, 'status', '--porcelain')).toBe('')
    expect(git(h.repo, 'status', '--porcelain')).toBe('')
    expect(git(h.repo, 'rev-parse', 'main')).toBe(h.baseCommit)
    expect(fs.readFileSync(path.join(h.repo, 'shared.txt'), 'utf8')).toBe(shared)
    const integration = await h.invoke<IntegrationReadModel>(IpcChannels.integrationGet, { workflowId: setup.workflowId })
    expect(integration).toMatchObject({ status: 'conflict', conflicts: [{ files: ['shared.txt'] }] })
    expect(normalizeIntegration(integration)?.conflicts).toEqual([{ taskIds: conflict.taskIds, files: ['shared.txt'] }])
    expect((await h.invoke<MergeReadModel>(IpcChannels.mergeGet, { workflowId: setup.workflowId })).proposal).toBeNull()
    expect(await h.invoke(IpcChannels.mergeExecute, { workflowId: setup.workflowId })).toMatchObject({ status: 'refused' })
    const blocked = h.events.find((event) => event.type === 'integration:blocked')!
    expect(blocked.payload).toMatchObject({ status: 'conflict', conflictFiles: ['shared.txt'] })
  }, 240_000)

  it('a stale merge approval is refused (target moved); re-integration + re-approval merges into the checked-out clean target', async () => {
    const h = await harness()
    const tasks: PlannerTask[] = [
      { id: 'alpha', title: 'Alpha module', fileOwnership: ['src/alpha/**'] },
      { id: 'beta', title: 'Beta module', fileOwnership: ['src/beta/**'] },
    ]
    const setup = await setupWorkflow(h, tasks)
    h.script(setup.taskId('alpha'), await writeScript({ 'src/alpha/index.ts': 'export const alpha = 1\n' }))
    h.script(setup.taskId('beta'), await writeScript({ 'src/beta/index.ts': 'export const beta = 1\n' }))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'integrated')
    await h.stack.services.coordinator.whenIdle()
    // A declined native confirmation records no approval (the request is rejected) and merges nothing.
    h.confirmAnswer = (request) => request.kind !== 'approve_merge'
    expect(await h.invoke<MergeApproveResult>(IpcChannels.mergeApprove, { workflowId: setup.workflowId })).toEqual({ approved: false, approvalId: null, reason: 'user_declined' })
    expect(h.repos.integration.listMergeApprovals(setup.workflowId).map((record) => record.status)).toEqual(['rejected'])
    expect(await h.invoke(IpcChannels.mergeExecute, { workflowId: setup.workflowId })).toMatchObject({ status: 'refused' })
    expect(git(h.repo, 'rev-parse', 'main')).toBe(h.baseCommit)
    h.confirmAnswer = true
    expect((await h.invoke<MergeApproveResult>(IpcChannels.mergeApprove, { workflowId: setup.workflowId })).approved).toBe(true)

    // The user commits on the (checked-out) target after approving: the approval is now stale.
    fs.writeFileSync(path.join(h.repo, 'NOTES.md'), 'user work\n')
    git(h.repo, 'add', 'NOTES.md')
    git(h.repo, 'commit', '-q', '-m', 'user commit on main')
    const moved = git(h.repo, 'rev-parse', 'main')
    expect((await h.invoke<MergeReadModel>(IpcChannels.mergeGet, { workflowId: setup.workflowId })).stale).toBe(true)
    const refused = await h.invoke<MergeExecuteResult>(IpcChannels.mergeExecute, { workflowId: setup.workflowId })
    expect(refused.status).toBe('refused')
    expect(refused.reason).toMatch(/moved since integration/)
    expect(git(h.repo, 'rev-parse', 'main')).toBe(moved)
    expect(h.workflowStatus(setup.workflowId)).toBe('awaiting_merge_approval')
    expect(normalizeMerge(await h.invoke(IpcChannels.mergeGet, { workflowId: setup.workflowId }))?.status).toBe('stale')

    // Declined re-integration changes nothing; confirmed re-integration integrates on the moved head.
    h.confirmAnswer = (request) => request.kind !== 'reintegrate'
    expect(await h.invoke(IpcChannels.integrationReintegrate, { workflowId: setup.workflowId })).toMatchObject({ started: false, reason: 'user_declined' })
    h.confirmAnswer = true
    expect(await h.invoke(IpcChannels.integrationReintegrate, { workflowId: setup.workflowId })).toEqual({ started: true, status: 'ready' })
    const run = h.repos.integration.latestRun(setup.workflowId)!
    expect(run.baseCommit).toBe(moved)
    expect((await h.invoke<MergeApproveResult>(IpcChannels.mergeApprove, { workflowId: setup.workflowId })).approved).toBe(true)
    const merged = await h.invoke<MergeExecuteResult>(IpcChannels.mergeExecute, { workflowId: setup.workflowId })
    expect(merged.status).toBe('merged')
    expect(git(h.repo, 'rev-parse', 'main')).toBe(merged.mergeSha)
    expect(git(h.repo, 'rev-list', '--parents', '-n', '1', 'main').split(' ').slice(1)).toEqual([moved, run.headCommit])
    expect(git(h.repo, 'status', '--porcelain')).toBe('')
    expect(fs.readFileSync(path.join(h.repo, 'src', 'alpha', 'index.ts'), 'utf8')).toBe('export const alpha = 1\n')
    expect(h.workflowStatus(setup.workflowId)).toBe('completed')
    expect(h.events.some((event) => event.workflowId === setup.workflowId && event.type === 'workflow:updated' && event.payload.status === 'completed')).toBe(true)
  }, 240_000)

  it('an unavailable default model fails the attempt as configuration (never substituted); a confirmed human retry then succeeds', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, [{ id: 'solo', title: 'Solo task', fileOwnership: ['src/solo/**'] }])
    const solo = setup.taskId('solo')
    h.script(solo, await writeScript({ 'src/solo/index.ts': 'export const solo = 1\n' }))
    h.stack.provider.availableModels = ['scripted/model-b']
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.repos.tasks.getById(solo)?.status === 'failed', 60_000, 'configuration failure')
    const [first] = h.repos.dispatch.listByTask(solo)
    expect(first).toMatchObject({ state: 'failed', failureClass: 'configuration' })
    expect(first.failureReason).toContain('scripted/model-a')
    expect(h.stack.provider.prompts).toEqual([]) // nothing ran on any other model

    h.stack.provider.availableModels = ['scripted/model-a', 'scripted/model-b']
    h.confirmAnswer = (request) => request.kind !== 'retry_task'
    expect(await h.invoke<TaskRetryResult>(IpcChannels.taskRetry, { taskId: solo })).toMatchObject({ retried: false, reason: 'user_declined', task: { status: 'failed' } })
    h.confirmAnswer = true
    const retried = await h.invoke<TaskRetryResult>(IpcChannels.taskRetry, { taskId: solo })
    expect(retried.retried).toBe(true)
    expect(h.confirmations.at(-1)).toMatchObject({ kind: 'retry_task' })
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'retried task integrated')
    expect(h.repos.dispatch.listByTask(solo).map((attempt) => attempt.state)).toEqual(['failed', 'succeeded'])
    // The budget allows two attempts: a further retry is refused.
    const exhausted = await h.expectIpcError(h.invoke(IpcChannels.taskRetry, { taskId: solo }), 'CONFLICT')
    expect(exhausted.details).toMatchObject({ reason: 'not_failed' })
  }, 240_000)

  it('keeps the worker commit through a missing profile and a refused command, then verifies it on corrected approval', async () => {
    const h = await harness()
    const setup = await setupWorkflow(h, [{ id: 'solo', title: 'Solo task', fileOwnership: ['src/solo/**'] }], { approveVerification: false })
    const solo = setup.taskId('solo')
    h.script(solo, await writeScript({ 'src/solo/index.ts': 'export const solo = 1\n' }))
    await h.invoke(IpcChannels.workflowStartExecution, { workflowId: setup.workflowId })
    await waitFor(() => h.repos.verification.listRunsByTask(solo).some((run) => run.failureClass === 'profile_not_approved'), 60_000, 'held')
    await h.stack.services.coordinator.whenIdle()
    expect(h.repos.tasks.getById(solo)?.status).toBe('review')
    const refused = await h.invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, {
      projectId: setup.projectId,
      commands: [{ command: 'node', args: [h.base], timeoutMs: 30_000 }],
    })
    await h.invoke(IpcChannels.verificationApproveProfile, { projectId: setup.projectId, version: refused.version })
    await waitFor(() => h.repos.verification.listRunsByTask(solo).some(run => run.status === 'blocked' && run.failureClass === 'command_failed'), 60_000, 'command refused')
    await h.stack.services.coordinator.whenIdle()
    expect(h.repos.tasks.getById(solo)?.status).toBe('review')
    await approveVerificationProfile(h, setup.projectId)
    await waitFor(() => h.workflowStatus(setup.workflowId) === 'awaiting_merge_approval', 120_000, 'verified after approval')
    expect(h.repos.verification.listRunsByTask(solo).map((run) => run.status).sort()).toEqual(['blocked', 'blocked', 'passed'])
    expect(h.repos.dispatch.listByTask(solo)).toHaveLength(1)
  }, 180_000)
})
