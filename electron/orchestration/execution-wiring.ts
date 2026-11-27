import { isActiveDispatchState } from '../../src/shared/domain'
import { createAssignmentLookup } from '../agents/profiles/assignment-service'
import type { ForgeContext } from '../context'
import { ApprovalService } from '../security/approval-service'
import {
  AgentTaskExecutor,
  type AgentTaskExecutorOptions,
  type ApprovalCanceller,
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
  /** Defaults to an ApprovalService over the context (it is stateless). */
  approvals?: ApprovalCanceller
  /** Override of the process start time used by orphan reaping (tests). */
  processStartedAt?: number
  // NOTE (review M-2): there is deliberately no `narrowing` parameter. The
  // executor always uses the process-wide registry that the OpencodeRuntime's
  // ForgeToolExecutor reads, so the two can never silently diverge.
  /** Scheduler tuning (caps, lease, backoff, clock, error sink). */
  scheduler?: Partial<Omit<ExecutionSchedulerOptions, 'database' | 'repositories' | 'assignments' | 'executor' | 'provisioner' | 'approvalGate'>>
  executor?: Partial<Pick<AgentTaskExecutorOptions, 'approvalPollMs' | 'maxApprovalRounds' | 'gitTimeoutMs' | 'clock' | 'maxToolRefusals'>>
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
  /** Task agents failed at startup as crash-orphaned (M-1), before the scheduler existed. */
  orphanedAgents: string[]
  executor: TaskExecutor
  assignmentLookup: AssignmentLookup
  provisioner: WorktreeProvisioner
  planApprovalGate: PlanApprovalGate
  /** Shuts the scheduler down and releases executor resources. */
  dispose(): Promise<void>
}

export const ORPHANED_AT_STARTUP = 'orphaned at startup'

/** Wall-clock time this process started (ms). */
export function processStartedAt(): number {
  return Math.floor(Date.now() - process.uptime() * 1000)
}

export interface ReapOptions {
  /**
   * Unlinked agents (no dispatch attempt, e.g. spawned through the legacy
   * agent:spawn IPC path) created at or after this time belong to the live
   * process and are never reaped (review R-2). Default: process start.
   */
  processStartedAt?: number
}

/**
 * M-1: after startup recovery, fails every non-terminal task-bound agent that
 * can no longer act:
 *  - its linked dispatch attempt is not active (always a task agent), or
 *  - it has no linked attempt, its task has no active attempt, AND it was
 *    created before this process started (a crash leftover; a live legacy
 *    agent of this process is skipped — review R-2).
 * Their still-pending command approvals are withdrawn. Agents of active
 * attempts are untouched. Writes the DB directly: at startup no AgentRuntime
 * holds a cached copy (see createExecutionServices' contract).
 */
export function reapOrphanedTaskAgents(
  context: Pick<ForgeContext, 'repositories' | 'events' | 'logger'>,
  approvals: ApprovalCanceller,
  options: ReapOptions = {}
): string[] {
  const repos = context.repositories
  const startedAt = options.processStartedAt ?? processStartedAt()
  const reaped: string[] = []
  for (const agent of repos.agents.listAll()) {
    if (agent.assignedTaskId === null || ['completed', 'failed', 'terminated'].includes(agent.status)) continue
    const linked = repos.dispatch.getByAgentId(agent.id)
    const orphaned = linked
      ? !isActiveDispatchState(linked.state)
      : agent.createdAt < startedAt && repos.dispatch.activeForTask(agent.assignedTaskId) === null
    if (!orphaned) continue
    const updated = repos.agents.update(agent.id, { status: 'failed', failureReason: ORPHANED_AT_STARTUP, completedAt: Date.now() })
    if (!updated) continue
    reaped.push(agent.id)
    context.events.emit({
      workflowId: agent.workflowId,
      agentId: agent.id,
      taskId: agent.assignedTaskId,
      type: 'agent:failed',
      payload: { from: agent.status, to: 'failed', reason: ORPHANED_AT_STARTUP },
    })
    for (const approval of repos.approvals.listPending()) {
      if (approval.agentId !== agent.id) continue
      approvals.cancelPending(approval.id, `The requesting agent was ${ORPHANED_AT_STARTUP}.`)
    }
  }
  if (reaped.length > 0) context.logger.warn('execution:orphaned-agents-failed', { agentIds: reaped })
  return reaped
}

/**
 * Composes the execution core (E1) with agent task execution (E2) from a
 * ForgeContext. Not the app's composition root: main.ts decides when to call
 * it.
 *
 * CONTRACT (review R-2): call it EXACTLY ONCE per process, at startup, BEFORE
 * any agent is spawned (by the scheduler or the legacy agent:spawn IPC path).
 * Its startup recovery and orphan reaping write agent/attempt rows directly
 * and assume no live owner in this process holds them. (Unlinked agents
 * created after process start are skipped as a second line of defence.)
 *
 * Order matters and is fixed here:
 *  1. startup recovery runs first (abandons attempts of a previous process),
 *  2. crash-orphaned task agents are failed (they would block every retry),
 *  3. only then is the scheduler constructed, so recovery always precedes
 *     the first scheduler tick (a tick also needs an explicit start).
 */
export function createExecutionServices(context: ForgeContext, deps: ExecutionWiringDeps): ExecutionServices {
  if (!deps.planApprovalGate || typeof deps.planApprovalGate.isApproved !== 'function') {
    throw new TypeError('createExecutionServices requires a plan approval gate.')
  }
  if ('narrowing' in (deps as object)) {
    throw new TypeError('createExecutionServices does not accept a narrowing registry; the process-wide one is used.')
  }
  const events: EventPublisher = context.events
  const approvals = deps.approvals ?? new ApprovalService(context.repositories, context.events)
  const recovery = new RecoveryManager({
    database: context.database,
    repositories: context.repositories,
    events,
    ...(deps.scheduler?.clock ? { clock: deps.scheduler.clock } : {}),
    ...(deps.scheduler?.backoff ? { backoff: deps.scheduler.backoff } : {}),
  })
  const recoveryReport = recovery.recover()
  const orphanedAgents = reapOrphanedTaskAgents(
    context,
    approvals,
    deps.processStartedAt !== undefined ? { processStartedAt: deps.processStartedAt } : {}
  )

  const assignmentLookup = createAssignmentLookup(context.repositories.taskAssignments)
  const provisioner =
    deps.provisionerOverride ?? WorktreeManagerProvisioner.fromRepositories(deps.worktreeManager, context.repositories)
  const agentExecutor = deps.executorOverride
    ? null
    : new AgentTaskExecutor({
        database: context.database,
        repositories: context.repositories,
        runtime: deps.runtime,
        models: deps.models,
        sessions: deps.models,
        approvals,
        events,
        logger: context.logger,
        ...(deps.defaultModel ? { defaultModel: deps.defaultModel } : {}),
        ...(deps.securityMonitor ? { securityMonitor: deps.securityMonitor } : {}),
        ...deps.executor,
      })
  const executor: TaskExecutor = deps.executorOverride ?? agentExecutor!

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
    orphanedAgents,
    executor,
    assignmentLookup,
    provisioner,
    planApprovalGate: deps.planApprovalGate,
    async dispose() {
      await scheduler.shutdown()
      agentExecutor?.dispose()
    },
  }
}
