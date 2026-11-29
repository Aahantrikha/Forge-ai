import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import type { StructuredLogger } from '../../../electron/observability/logger'
import type { Repositories } from '../../../electron/persistence/repositories'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import type { TypedEventBus } from '../../../electron/coordination/event-bus'
import type { Agent, ForgeEvent, StructuredCommand, Task, Workflow, Worktree } from '../../../src/shared/domain'

export interface ExecutionFixture {
  base: string
  root: string
  worktreePath: string
  outsideFile: string
  artifactDirectory: string
  workflow: Workflow
  task: Task
  agent: Agent
  worktree: Worktree
  repositories: Repositories
  events: TypedEventBus
  logger: StructuredLogger
  approvals: ApprovalService
  policy: CommandPolicy
  service: LocalExecutionService
  approve: (command: StructuredCommand, tool?: 'execute_command' | 'run_tests') => string
  approvalHash: (command: StructuredCommand, tool?: 'execute_command' | 'run_tests') => string
  eventsOf: (type: ForgeEvent['type']) => ForgeEvent[]
  dispose: () => Promise<void>
}

/**
 * Async-safe fixture: the database and temp directory stay alive until the
 * test's promise settles. Every resource is disposed in `finally`.
 */
export async function withExecutionFixture<T>(fn: (fixture: ExecutionFixture) => Promise<T>): Promise<T> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-execution-'))
  const root = path.join(base, 'workspace')
  const worktreePath = path.join(root, 'wt')
  const outsideFile = path.join(base, 'outside.txt')
  const artifactDirectory = path.join(base, 'artifacts')
  fs.mkdirSync(worktreePath, { recursive: true })
  fs.writeFileSync(outsideFile, 'secret', 'utf8')

  const context: ForgeContext = createForgeContext(path.join(base, 'userData'))
  const { repositories, events, logger } = context
  const project = repositories.projects.upsert({ name: 'Demo', path: root })
  const workflow = repositories.workflows.create({ projectId: project.id, objective: 'Execution tests', baseBranch: 'main' })
  const task = repositories.tasks.create({
    workflowId: workflow.id,
    objective: 'Run verification commands',
    taskType: 'coding',
    acceptanceCriteria: ['Commands are contained'],
    fileOwnership: ['wt/**'],
  })
  const worktree = repositories.worktrees.create({
    workflowId: workflow.id,
    taskId: task.id,
    sourceRepository: root,
    path: worktreePath,
    branch: 'forge/execution-test',
    baseCommit: 'abc123',
  })
  const agent = repositories.agents.create({
    workflowId: workflow.id,
    role: 'qa',
    systemInstructions: 'Run verification commands',
    modelConfig: { providerId: 'opencode', modelId: 'test-model' },
    worktreeId: worktree.id,
    assignedTaskId: task.id,
    availableTools: ['read_file', 'execute_command', 'run_tests'],
    filesystemPermissions: { roots: [root], writableOwnership: ['wt/**'] },
    workingDirectory: root,
  })

  const approvals = new ApprovalService(repositories, events)
  const policy = new CommandPolicy(approvals)
  const service = new LocalExecutionService({
    repositories,
    events,
    logger,
    approvals,
    policy,
    artifactDirectory,
    maxConcurrentJobs: 2,
    maxOutputBytes: 4096,
    defaultTimeoutMs: 2000,
  })

  const authorizationFor = (
    target: StructuredCommand,
    tool: 'execute_command' | 'run_tests' = 'execute_command'
  ) => ({
    command: { ...target, cwd: fs.realpathSync.native(target.cwd) },
    scope: {
      workflowId: workflow.id,
      taskId: task.id,
      agentId: agent.id,
      worktreeId: agent.worktreeId ?? null,
      tool,
    },
  })

  const fixture: ExecutionFixture = {
    base,
    root,
    worktreePath,
    outsideFile,
    artifactDirectory,
    workflow,
    task,
    agent,
    worktree,
    repositories,
    events,
    logger,
    approvals,
    policy,
    service,
    approve: (command, tool = 'execute_command') => {
      const authorization = authorizationFor(command, tool)
      const approval = approvals.requestForCommand({
        workflowId: workflow.id,
        taskId: task.id,
        agentId: agent.id,
        command: authorization.command,
        scope: authorization.scope,
        requestedBy: 'user',
      })
      approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)
      return approval.id
    },
    approvalHash: (command, tool = 'execute_command') => {
      const authorization = authorizationFor(command, tool)
      return approvals.hashCommand(authorization.command, authorization.scope)
    },
    eventsOf: (type) => repositories.events.listByWorkflow(workflow.id).filter((event) => event.type === type),
    dispose: async () => {
      await service.dispose()
      disposeForgeContext(context)
      fs.rmSync(base, { recursive: true, force: true })
    },
  }

  try {
    return await fn(fixture)
  } finally {
    await fixture.dispose()
  }
}
