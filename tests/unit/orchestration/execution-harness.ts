import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import type {
  ActiveAssignment,
  AssignmentLookup,
  PlanApprovalGate,
  ProvisionedWorktree,
  TaskExecutionInput,
  TaskExecutionResult,
  TaskExecutor,
  WorktreeProvisioner,
} from '../../../electron/orchestration/ports'
import { ExecutionScheduler, type ExecutionSchedulerOptions } from '../../../electron/orchestration/scheduler'
import { WorkflowStateMachine } from '../../../electron/orchestration/workflow-state-machine'
import type { CreateTaskInput, Task } from '../../../src/shared/domain'

export class FakeClock {
  constructor(public t = 1_700_000_000_000) {}
  now(): number {
    return this.t
  }
  advance(ms: number): void {
    this.t += ms
  }
}

export class FakeApprovalGate implements PlanApprovalGate {
  approved = false
  calls = 0
  isApproved(): boolean {
    this.calls += 1
    return this.approved
  }
}

export function assignment(overrides: Partial<ActiveAssignment> & { budgets?: Partial<ActiveAssignment['budgets']> } = {}): ActiveAssignment {
  return {
    assignmentId: overrides.assignmentId ?? 'asg-1',
    profileId: overrides.profileId ?? 'coder',
    profileVersion: overrides.profileVersion ?? 1,
    maxConcurrentInstances: overrides.maxConcurrentInstances ?? 10,
    budgets: {
      tokenBudget: overrides.budgets?.tokenBudget ?? 1000,
      timeoutMs: overrides.budgets?.timeoutMs ?? 5_000,
      maxRetries: overrides.budgets?.maxRetries ?? 2,
    },
  }
}

export class FakeAssignments implements AssignmentLookup {
  readonly map = new Map<string, ActiveAssignment>()
  set(taskId: string, value: ActiveAssignment = assignment({ assignmentId: `asg-${taskId}` })): this {
    this.map.set(taskId, value)
    return this
  }
  getActiveAssignment(taskId: string): ActiveAssignment | null {
    return this.map.get(taskId) ?? null
  }
}

interface Pending {
  input: TaskExecutionInput
  resolve(result: TaskExecutionResult): void
  reject(error: unknown): void
}

type Behaviour =
  | { kind: 'succeed'; summary?: string }
  | { kind: 'fail'; summary?: string; failureClass?: TaskExecutionResult['failureClass'] }
  | { kind: 'throw'; error: unknown }
  | { kind: 'manual' }
  | { kind: 'hang' }

/**
 * Fake executor for control-plane tests (no real agent execution).
 * Behaviour is configured per task; `manual` hands the promise to the test.
 */
export class FakeExecutor implements TaskExecutor {
  readonly calls: TaskExecutionInput[] = []
  readonly pending = new Map<string, Pending>()
  private readonly behaviours = new Map<string, Behaviour[]>()
  defaultBehaviour: Behaviour = { kind: 'succeed' }

  on(taskId: string, ...behaviours: Behaviour[]): this {
    this.behaviours.set(taskId, behaviours)
    return this
  }

  running(taskId: string): Pending | undefined {
    return this.pending.get(taskId)
  }

  start(input: TaskExecutionInput): Promise<TaskExecutionResult> {
    this.calls.push(input)
    const queue = this.behaviours.get(input.taskId)
    const behaviour = (queue && queue.length > 1 ? queue.shift() : queue?.[0]) ?? this.defaultBehaviour
    switch (behaviour.kind) {
      case 'succeed':
        return Promise.resolve({ outcome: 'succeeded', summary: behaviour.summary ?? `done ${input.taskId}` })
      case 'fail':
        return Promise.resolve({
          outcome: 'failed',
          summary: behaviour.summary ?? `failed ${input.taskId}`,
          ...(behaviour.failureClass ? { failureClass: behaviour.failureClass } : {}),
        })
      case 'throw':
        return Promise.reject(behaviour.error)
      case 'hang':
        return new Promise<TaskExecutionResult>(() => undefined)
      case 'manual':
        return new Promise<TaskExecutionResult>((resolve, reject) => {
          this.pending.set(input.taskId, { input, resolve, reject })
        })
    }
  }
}

/** Registers real worktree rows (tasks.worktree_id is a FK) without touching git. */
export class FakeProvisioner implements WorktreeProvisioner {
  readonly provisioned: Array<{ workflowId: string; taskId: string; role: string; worktreeId: string }> = []
  readonly released: string[] = []
  failNext: Error | null = null
  /** Error thrown by release() (e.g. a CONFLICT for a dirty worktree). */
  releaseError: Error | null = null
  /** release() never settles (to test bounded shutdown). */
  releaseHangs = false
  /** Worktree id to return instead of a registered one (to provoke internal errors). */
  returnUnregistered: string | null = null

  constructor(private readonly context: ForgeContext, private readonly root: string) {}

  async provision(workflowId: string, taskId: string, role: string): Promise<ProvisionedWorktree> {
    if (this.failNext) {
      const error = this.failNext
      this.failNext = null
      throw error
    }
    if (this.returnUnregistered) return { worktreeId: this.returnUnregistered, path: path.join(this.root, 'ghost') }
    const id = globalThis.crypto.randomUUID()
    const worktreePath = path.join(this.root, 'worktrees', id)
    this.context.repositories.worktrees.create({
      id,
      workflowId,
      taskId,
      sourceRepository: this.root,
      path: worktreePath,
      branch: `forge/test/${id}`,
      baseCommit: 'a'.repeat(40),
    })
    this.provisioned.push({ workflowId, taskId, role, worktreeId: id })
    return { worktreeId: id, path: worktreePath }
  }

  async release(worktreeId: string): Promise<void> {
    if (this.releaseHangs) return new Promise<void>(() => undefined)
    if (this.releaseError) throw this.releaseError
    this.released.push(worktreeId)
  }
}

export interface Harness {
  dir: string
  context: ForgeContext
  clock: FakeClock
  gate: FakeApprovalGate
  assignments: FakeAssignments
  executor: FakeExecutor
  provisioner: FakeProvisioner
  workflowId: string
  projectId: string
  addTask(input: Partial<CreateTaskInput> & { id: string }): Task
  scheduler(overrides?: Partial<ExecutionSchedulerOptions>): ExecutionScheduler
  /** Moves the workflow to awaiting_approval (as plan materialisation would). */
  awaitApproval(): void
  /** Approves the plan and explicitly starts execution (no dispatch). */
  approveAndStart(): void
  task(id: string): Task
  dispose(): Promise<void>
}

const live: Harness[] = []

export function makeHarness(options: { dbDir?: string } = {}): Harness {
  const dir = options.dbDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e1-'))
  const context = createForgeContext(dir)
  const clock = new FakeClock()
  const gate = new FakeApprovalGate()
  const assignments = new FakeAssignments()
  const executor = new FakeExecutor()
  const provisioner = new FakeProvisioner(context, dir)
  const project = context.repositories.projects.upsert({ name: 'E1', path: path.join(dir, 'repo') })
  const workflow = context.repositories.workflows.create({ projectId: project.id, objective: 'execution core' })
  const schedulers: ExecutionScheduler[] = []
  let disposed = false

  const harness: Harness = {
    dir,
    context,
    clock,
    gate,
    assignments,
    executor,
    provisioner,
    workflowId: workflow.id,
    projectId: project.id,
    addTask(input) {
      return context.repositories.tasks.create({
        workflowId: workflow.id,
        objective: `objective ${input.id}`,
        taskType: 'coding',
        maxAttempts: 3,
        ...input,
      })
    },
    scheduler(overrides = {}) {
      const scheduler = new ExecutionScheduler({
        database: context.database,
        repositories: context.repositories,
        assignments,
        executor,
        provisioner,
        approvalGate: gate,
        events: context.events,
        clock,
        ownerId: 'owner-test',
        autoTick: false,
        backoff: { baseMs: 0, maxMs: 0, factor: 2 },
        abortGraceMs: 50,
        shutdownTimeoutMs: 2_000,
        ...overrides,
      })
      schedulers.push(scheduler)
      return scheduler
    },
    awaitApproval() {
      context.repositories.workflows.transitionStatus(workflow.id, 'planning', 'awaiting_approval')
    },
    approveAndStart() {
      harness.awaitApproval()
      gate.approved = true
      new WorkflowStateMachine({
        database: context.database,
        repositories: context.repositories,
        approvalGate: gate,
        clock,
      }).startExecution(workflow.id)
    },
    task(id) {
      return context.repositories.tasks.getById(id)!
    },
    async dispose() {
      if (disposed) return
      disposed = true
      for (const scheduler of schedulers) await scheduler.shutdown()
      disposeForgeContext(context)
      if (!options.dbDir) fs.rmSync(dir, { recursive: true, force: true })
    },
  }
  live.push(harness)
  return harness
}

export async function disposeAll(): Promise<void> {
  while (live.length > 0) await live.pop()!.dispose()
}

/** Lets pending microtasks / promise chains run. */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
