import { createAssignmentLookup } from '../agents/profiles/assignment-service'
import type { ForgeContext } from '../context'
import type { AgentToolNarrowingRegistry } from '../opencode/forge-tools'
import {
  AgentTaskExecutor,
  type AgentTaskExecutorOptions,
  type ModelCatalog,
  type ModelRef,
  type ModelSessionLookup,
  type SessionSecurityMonitor,
  type TaskAgentRuntime,
} from './agent-task-executor'
import {
  WorktreeManagerProvisioner,
  type AssignmentLookup,
  type EventPublisher,
  type PlanApprovalGate,
  type TaskExecutor,
  type WorktreeManagerLike,
  type WorktreeProvisioner,
} from './ports'
import { RecoveryManager, type RecoveryReport } from './recovery-manager'
import { ExecutionScheduler, type ExecutionSchedulerOptions } from './scheduler'

export interface ExecutionWiringDeps {
  runtime: TaskAgentRuntime
  /** ModelGateway: model catalog (availability) and session lookup. */
  models: ModelCatalog & ModelSessionLookup
  worktreeManager: WorktreeManagerLike
  /**
   * Fingerprint-bound plan approval gate (built by the plan-approval
   * workstream). Required: there is no default, so execution can never start
   * without an explicit gate.
   */
  planApprovalGate: PlanApprovalGate
  defaultModel?: ModelRef
  /** OpencodeRuntime.mediator: lets the executor classify a poisoned session as a security violation. */
  securityMonitor?: SessionSecurityMonitor
  narrowing?: AgentToolNarrowingRegistry
  /** Scheduler tuning (caps, lease, backoff, clock, error sink). */
  scheduler?: Partial<Omit<ExecutionSchedulerOptions, 'database' | 'repositories' | 'assignments' | 'executor' | 'provisioner' | 'approvalGate'>>
  executor?: Partial<Pick<AgentTaskExecutorOptions, 'approvalPollMs' | 'maxApprovalRounds' | 'gitTimeoutMs' | 'clock'>>
  /** Override the executor (tests); defaults to AgentTaskExecutor. */
  executorOverride?: TaskExecutor
  /** Override the provisioner (tests); defaults to WorktreeManagerProvisioner over `worktreeManager`. */
  provisionerOverride?: WorktreeProvisioner
}

export interface ExecutionServices {
  scheduler: ExecutionScheduler
  recovery: RecoveryManager
  /** Result of the startup recovery pass, which ran BEFORE the scheduler existed. */
  recoveryReport: RecoveryReport
  executor: TaskExecutor
  assignmentLookup: AssignmentLookup
  provisioner: WorktreeProvisioner
  planApprovalGate: PlanApprovalGate
}

/**
 * Composes the execution core (E1) with agent task execution (E2) from a
 * ForgeContext. Not the app's composition root: main.ts decides when to call
 * it. Order matters and is fixed here:
 *  1. startup recovery runs first (abandons attempts of a previous process),
 *  2. only then is the scheduler constructed, so recovery always precedes
 *     the first scheduler tick (a tick also needs an explicit start).
 */
export function createExecutionServices(context: ForgeContext, deps: ExecutionWiringDeps): ExecutionServices {
  if (!deps.planApprovalGate || typeof deps.planApprovalGate.isApproved !== 'function') {
    throw new TypeError('createExecutionServices requires a plan approval gate.')
  }
  const events: EventPublisher = context.events
  const recovery = new RecoveryManager({
    database: context.database,
    repositories: context.repositories,
    events,
    ...(deps.scheduler?.clock ? { clock: deps.scheduler.clock } : {}),
    ...(deps.scheduler?.backoff ? { backoff: deps.scheduler.backoff } : {}),
  })
  const recoveryReport = recovery.recover()

  const assignmentLookup = createAssignmentLookup(context.repositories.taskAssignments)
  const provisioner =
    deps.provisionerOverride ?? WorktreeManagerProvisioner.fromRepositories(deps.worktreeManager, context.repositories)
  const executor =
    deps.executorOverride ??
    new AgentTaskExecutor({
      database: context.database,
      repositories: context.repositories,
      runtime: deps.runtime,
      models: deps.models,
      sessions: deps.models,
      events,
      logger: context.logger,
      ...(deps.defaultModel ? { defaultModel: deps.defaultModel } : {}),
      ...(deps.securityMonitor ? { securityMonitor: deps.securityMonitor } : {}),
      ...(deps.narrowing ? { narrowing: deps.narrowing } : {}),
      ...deps.executor,
    })

  const scheduler = new ExecutionScheduler({
    ...deps.scheduler,
    database: context.database,
    repositories: context.repositories,
    assignments: assignmentLookup,
    executor,
    provisioner,
    approvalGate: deps.planApprovalGate,
    events,
  })

  return {
    scheduler,
    recovery,
    recoveryReport,
    executor,
    assignmentLookup,
    provisioner,
    planApprovalGate: deps.planApprovalGate,
  }
}
