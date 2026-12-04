import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { WorktreeManager } from '../../../electron/execution/worktree-manager'
import { WorktreeManagerProvisioner } from '../../../electron/orchestration/ports'
import { ExecutionScheduler } from '../../../electron/orchestration/scheduler'
import { WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import { ApprovalService } from '../../../electron/security/approval-service'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { createGitFixture, removeDirectoryWithRetry, runGit as runFixtureGit } from '../git-worktrees/git-fixture'
import { FakeApprovalGate, FakeAssignments, FakeExecutor, assignment } from '../../unit/orchestration/execution-harness'

interface Env {
  base: string
  source: string
  context: ForgeContext
  manager: WorktreeManager
  provisioner: WorktreeManagerProvisioner
  workflowId: string
}

const envs: Env[] = []

afterEach(async () => {
  while (envs.length > 0) {
    const env = envs.pop()!
    disposeForgeContext(env.context)
    await removeDirectoryWithRetry(env.base)
  }
})

async function makeEnv(): Promise<Env> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e1-worktrees-'))
  const source = path.join(base, 'source')
  await createGitFixture(source)
  const context = createForgeContext(path.join(base, 'user-data'))
  const project = context.repositories.projects.upsert({ name: 'Fixture', path: source })
  const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'provisioner integration' })
  const manager = new WorktreeManager({
    repositories: context.repositories,
    events: context.events,
    logger: context.logger,
    approvals: new ApprovalService(context.repositories, context.events),
    rootDirectory: path.join(base, 'managed'),
    gitTimeoutMs: 10_000,
  })
  const provisioner = WorktreeManagerProvisioner.fromRepositories(manager, context.repositories)
  const env = { base, source, context, manager, provisioner, workflowId: workflow.id }
  envs.push(env)
  return env
}

describe('WorktreeManagerProvisioner over the existing WorktreeManager (temp git repo)', () => {
  it('provisions one real worktree per attempt and releases clean ones without force', async () => {
    const env = await makeEnv()
    env.context.repositories.tasks.create({ id: 'task-1', workflowId: env.workflowId, objective: 'x', taskType: 'coding' })

    const first = await env.provisioner.provision(env.workflowId, 'task-1', 'coding')
    const pinnedBase = env.context.repositories.worktrees.getById(first.worktreeId)!.baseCommit
    expect(env.context.repositories.workflows.getById(env.workflowId)?.baseCommit).toBe(pinnedBase)

    // Move repository HEAD after the initial legacy fallback. Later attempts
    // must keep the first base persisted on the workflow.
    fs.writeFileSync(path.join(env.source, 'README.md'), 'advanced project head\n')
    await runFixtureGit(env.source, 'add', 'README.md')
    await runFixtureGit(env.source, 'commit', '--quiet', '-m', 'advance main after workflow started')
    expect((await runFixtureGit(env.source, 'rev-parse', 'HEAD')).trim()).not.toBe(pinnedBase)

    const second = await env.provisioner.provision(env.workflowId, 'task-1', 'coding')
    expect(env.context.repositories.worktrees.getById(second.worktreeId)!.baseCommit).toBe(pinnedBase)
    expect(first.worktreeId).not.toBe(second.worktreeId)
    expect(first.path).not.toBe(second.path)
    for (const wt of [first, second]) {
      expect(fs.existsSync(path.join(wt.path, 'README.md'))).toBe(true)
      expect(env.context.repositories.worktrees.getById(wt.worktreeId)).toMatchObject({
        workflowId: env.workflowId,
        taskId: 'task-1',
        status: 'active',
      })
    }

    await env.provisioner.release(first.worktreeId)
    expect(env.context.repositories.worktrees.getById(first.worktreeId)!.status).toBe('removed')
    expect(fs.existsSync(first.path)).toBe(false)

    // A worktree with changes is never destroyed by release (no force, no approval).
    fs.writeFileSync(path.join(second.path, 'work.txt'), 'agent output\n')
    let code: string | null = null
    try {
      await env.provisioner.release(second.worktreeId)
    } catch (error) {
      code = error instanceof ForgeErrorImpl ? error.code : 'NON_FORGE'
    }
    expect(code).toBe('CONFLICT')
    expect(fs.existsSync(path.join(second.path, 'work.txt'))).toBe(true)
  })

  it('drives a scheduler attempt through a real worktree and records it on task and attempt', async () => {
    const env = await makeEnv()
    env.context.repositories.tasks.create({
      id: 'task-1',
      workflowId: env.workflowId,
      objective: 'write a file',
      taskType: 'coding',
      fileOwnership: ['out.txt'],
    })
    env.context.repositories.workflows.transitionStatus(env.workflowId, 'planning', 'awaiting_approval')
    const gate = new FakeApprovalGate()
    gate.approved = true
    new WorkflowStateMachine({ database: env.context.database, repositories: env.context.repositories, approvalGate: gate }).startExecution(
      env.workflowId
    )

    // Fake executor (control-plane test): writes into the provided worktree only.
    const executor = new FakeExecutor()
    const originalStart = executor.start.bind(executor)
    executor.start = async (input) => {
      fs.writeFileSync(path.join(input.worktreePath, 'out.txt'), 'hello\n')
      return originalStart(input)
    }
    const scheduler = new ExecutionScheduler({
      database: env.context.database,
      repositories: env.context.repositories,
      // The attempt deadline also covers real `git worktree add`; not a timeout test.
      assignments: new FakeAssignments().set('task-1', assignment({ budgets: { timeoutMs: 45_000 } })),
      executor,
      provisioner: env.provisioner,
      approvalGate: gate,
      autoTick: false,
    })
    try {
      await scheduler.tick(env.workflowId)
      await scheduler.whenIdle()
    } finally {
      await scheduler.shutdown()
    }

    const task = env.context.repositories.tasks.getById('task-1')!
    const [attempt] = env.context.repositories.dispatch.listByTask('task-1')
    expect(task.status).toBe('review')
    expect(attempt.state).toBe('succeeded')
    expect(task.worktreeId).toBe(attempt.worktreeId)
    const worktree = env.context.repositories.worktrees.getById(attempt.worktreeId!)!
    expect(worktree.path).toBe(attempt.worktreePath)
    expect(fs.realpathSync(executor.calls[0].worktreePath)).toBe(fs.realpathSync(worktree.path))
    const inspection = await env.manager.inspect(worktree.id)
    expect(inspection.untracked.map((change) => change.path)).toEqual(['out.txt'])
    expect(fs.existsSync(path.join(env.source, 'out.txt'))).toBe(false) // source repo untouched
  })
})
