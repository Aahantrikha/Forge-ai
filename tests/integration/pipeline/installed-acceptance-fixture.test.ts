/**
 * Opt-in generator for a disposable, populated user profile that Client
 * Acceptance can open with the installed app. It uses only scripted providers
 * and preserves its temp repository/user-data directory on success.
 *
 * Run with FORGE_CREATE_INSTALLED_ACCEPTANCE_FIXTURE=1 and the usual isolated
 * TEMP/TMP settings; the test prints a JSON manifest containing exact paths.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { IpcChannels } from '../../../src/shared/ipc'
import type {
  AgentProfile,
  ApproveVerificationProfileResult,
  CreatePlanCommandResult,
  PlanReadModel,
  ProjectView,
  VerificationProfileView,
  WorkflowStartExecutionResult,
} from '../../../src/shared/domain'
import { PipelineHarness, plannerOutput, waitFor, WORKER_MODEL, type PlannerTask } from './pipeline-harness'

const GOAL = 'Prepare a populated installed acceptance fixture'
const TASKS: PlannerTask[] = [
  { id: 'backend', title: 'Backend API contract', fileOwnership: ['src/backend/**'] },
  { id: 'frontend', title: 'Frontend integration', fileOwnership: ['src/frontend/**'] },
  { id: 'acceptance', title: 'Integration test suite', fileOwnership: ['tests/**'], dependencies: ['backend', 'frontend'] },
]

export interface InstalledAcceptanceFixtureManifest {
  basePath: string
  profilePath: string
  projectPath: string
  manifestPath: string
  workflowId: string
  workflowObjective: string
  workflowState: string
  tasks: Array<{ id: string; label: string; state: string }>
  mergeState: string | null
}

/** Creates a realistic, populated, stopped fixture without touching live profiles or providers. */
export async function createInstalledAcceptanceFixture(): Promise<InstalledAcceptanceFixtureManifest> {
  const harness = await PipelineHarness.create({
    files: {
      'src/backend/README.md': 'Backend fixture entry point.\n',
      'src/frontend/README.md': 'Frontend fixture entry point.\n',
      'tests/README.md': 'Acceptance fixture entry point.\n',
    },
  })
  let preserved = false
  try {
    const project = await harness.invoke<ProjectView>(IpcChannels.projectRegister)
    harness.plannerText = plannerOutput(GOAL, TASKS)
    const created = await harness.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, {
      projectId: project.id,
      goal: GOAL,
    })
    const plan = await harness.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: created.workflowId })
    const taskIds = new Map(TASKS.map((task) => [task.id, plan.tasks.find((candidate) => candidate.title === task.title)!.id]))

    const profile = await harness.invoke<AgentProfile>(IpcChannels.profileCreate, {
      definition: {
        name: 'Installed Acceptance Fixture Engineer',
        role: 'backend',
        specialization: 'Produces deterministic installed-app acceptance data',
        systemInstructions: 'Implement the scripted fixture task using only its assigned files.',
        skills: ['typescript', 'testing'],
        model: null,
        toolPermissions: ['read_file', 'list_directory', 'write_file', 'edit_file', 'run_command'],
        filesystem: { writableGlobs: [], readOnly: false },
        budgets: { tokenBudget: 40_000, timeoutMs: 120_000, maxRetries: 1 },
        maxConcurrentInstances: 4,
      },
    })
    for (const taskId of taskIds.values()) {
      await harness.invoke(IpcChannels.assignmentAssignManual, { taskId, profileId: profile.id })
    }

    const verification = await harness.invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, {
      projectId: project.id,
      commands: [{ command: 'node', args: ['check.js'], timeoutMs: 30_000 }],
    })
    const verified = await harness.invoke<ApproveVerificationProfileResult>(IpcChannels.verificationApproveProfile, {
      projectId: project.id,
      version: verification.version,
    })
    if (!verified.approved) throw new Error('Fixture verification profile was not approved.')

    await harness.invoke(IpcChannels.settingsSetDefaultModel, WORKER_MODEL)
    const approved = await harness.invoke<{ approved: boolean }>(IpcChannels.workflowApprovePlan, {
      workflowId: created.workflowId,
      planFingerprint: plan.planFingerprint,
    })
    if (!approved.approved) throw new Error('Fixture plan was not approved.')

    let releaseConcurrentWork!: () => void
    let firstPairStarted = 0
    const concurrentWork = new Promise<void>((resolve) => { releaseConcurrentWork = resolve })
    for (const [taskKey, directory] of [['backend', 'backend'], ['frontend', 'frontend']] as const) {
      const taskId = taskIds.get(taskKey)!
      harness.script(taskId, async (ctx) => {
        const first = await ctx.tool('write_file', {
          path: `src/${directory}/implementation.ts`,
          content: `export const ${directory}Ready = true\n`,
        })
        if (first.isError) throw new Error(first.text)
        firstPairStarted += 1
        if (firstPairStarted === 2) releaseConcurrentWork()
        await concurrentWork
        const second = await ctx.tool('write_file', {
          path: `src/${directory}/handoff.md`,
          content: `${directory} handoff is ready for acceptance.\n`,
        })
        if (second.isError) throw new Error(second.text)
        return `${directory} fixture work completed`
      })
    }
    harness.script(taskIds.get('acceptance')!, async (ctx) => {
      const result = await ctx.tool('write_file', {
        path: 'tests/acceptance-summary.md',
        content: 'Backend API contract and Frontend integration completed; acceptance checks passed.\n',
      })
      if (result.isError) throw new Error(result.text)
      return 'Acceptance fixture checks passed'
    })

    const started = await harness.invoke<WorkflowStartExecutionResult>(IpcChannels.workflowStartExecution, {
      workflowId: created.workflowId,
    })
    if (!started.started) throw new Error(`Fixture execution did not start: ${started.reason}`)
    await waitFor(() => harness.workflowStatus(created.workflowId) === 'awaiting_merge_approval', 120_000, 'fixture merge approval')
    await harness.stack.services.coordinator.whenIdle()

    const tasks = plan.tasks.map((task) => ({
      id: task.id,
      label: task.title,
      state: harness.repos.tasks.getById(task.id)?.status ?? 'missing',
    }))
    const state = harness.workflowStatus(created.workflowId) ?? 'missing'
    if (tasks.some((task) => task.state !== 'completed')) throw new Error(`Fixture tasks not all completed: ${JSON.stringify(tasks)}`)
    if (state !== 'awaiting_merge_approval') throw new Error(`Fixture workflow reached unexpected state ${state}.`)

    const manifest: InstalledAcceptanceFixtureManifest = {
      basePath: harness.base,
      profilePath: harness.userData,
      projectPath: harness.repo,
      manifestPath: path.join(harness.base, 'installed-acceptance-fixture.json'),
      workflowId: created.workflowId,
      workflowObjective: GOAL,
      workflowState: state,
      tasks,
      mergeState: harness.repos.integration.latestRun(created.workflowId)?.status ?? null,
    }
    fs.writeFileSync(manifest.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await harness.stack.dispose()
    preserved = true
    return manifest
  } finally {
    if (!preserved) await harness.dispose()
  }
}

const generationEnabled = process.env.FORGE_CREATE_INSTALLED_ACCEPTANCE_FIXTURE === '1'
describe('installed acceptance fixture generator', () => {
  it.skipIf(!generationEnabled)('creates and preserves a populated isolated profile', async () => {
    const manifest = await createInstalledAcceptanceFixture()
    expect(manifest.workflowState).toBe('awaiting_merge_approval')
    expect(manifest.tasks.every((task) => task.state === 'completed')).toBe(true)
    console.log(`INSTALLED_ACCEPTANCE_FIXTURE=${JSON.stringify(manifest)}`)
  }, 240_000)
})
