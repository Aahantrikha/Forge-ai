import { AgentProfileService } from '../agents/profiles/agent-profile-service'
import { AssignmentService, createPlanSuggestedRoleResolver } from '../agents/profiles/assignment-service'
import type { ForgeContext } from '../context'
import type { LocalExecutionService } from '../execution/local-execution-service'
import { DeliveryReportService } from '../integration/delivery-report'
import { IntegrationService } from '../integration/integration-service'
import { MergeApprovalService } from '../integration/merge-approval-service'
import { ProjectContextBuilder } from '../planning/project-context-builder'
import type { PlanningConfig } from '../planning/planning-config'
import type { ApprovalService } from '../security/approval-service'
import type { CommandPolicy } from '../security/command-policy'
import { VerificationArtifactStore } from '../verification/artifact-store'
import { VerificationCommandRunner } from '../verification/command-runner'
import type { AttemptResultSource, ReviewerPort } from '../verification/ports'
import { VerificationProfileService } from '../verification/verification-profile-service'
import { VerificationService } from '../verification/verification-service'
import type { ModelCatalog, ModelRef, ModelSessionLookup, SessionSecurityMonitor, TaskAgentRuntime } from './agent-task-executor'
import { createAssignmentEventPublisher } from './assignment-event-bridge'
import { CreatePlanCommand, type CreatePlanCommandOptions, type PlannerGateway } from './create-plan-command'
import { createExecutionServices, type ExecutionServices, type ExecutionWiringDeps } from './execution-wiring'
import type { HumanConfirmation } from './human-confirmation'
import { attemptResultSource, PipelineCoordinator } from './pipeline-coordinator'
import { PlanReviewService } from './plan-review-service'
import type { WorktreeManagerLike } from './ports'
import { ProjectRegistry } from './project-registry'
import { WorkflowControlService, type SchedulerGates } from './workflow-control-service'
import type { ExecutionScheduler } from './scheduler'

export interface WorkflowServicesOptions {
  context: Pick<ForgeContext, 'database' | 'repositories' | 'events' | 'planArtifacts' | 'planMaterializer' | 'logger'>
  gateway: PlannerGateway
  /** Main-owned native confirmation (production: Electron dialog on the main window). */
  confirmation: HumanConfirmation
  plannerModelId?: CreatePlanCommandOptions['plannerModelId']
  planningTimeoutMs?: number
  planningConfig?: PlanningConfig
  approvalTtlMs?: number
  /** Task W: builds the real scheduler (see createPipelineServices). Absent => dispatch disabled. */
  createScheduler?: (gates: SchedulerGates) => ExecutionScheduler
}

export interface WorkflowServices {
  projects: ProjectRegistry
  createPlan: CreatePlanCommand
  review: PlanReviewService
  control: WorkflowControlService
  profiles: AgentProfileService
  assignments: AssignmentService
  dispose(): Promise<void>
}

/**
 * Composition of the M5.2-H workflow surface. Idempotent startup work:
 * built-in Agent Profiles are seeded and planning runs orphaned by a previous
 * process are failed. All AssignmentEvents are published as typed ForgeEvents.
 */
export function createWorkflowServices(options: WorkflowServicesOptions): WorkflowServices {
  const { database, repositories, events, planArtifacts, planMaterializer, logger } = options.context
  const publishAssignmentEvent = createAssignmentEventPublisher(events, (error, event) => {
    logger.warn('events:assignment-publish-failed', {
      type: event.type,
      message: error instanceof Error ? error.message : String(error),
    })
  })

  const profiles = new AgentProfileService({ database, repositories, onEvent: publishAssignmentEvent })
  profiles.seedBuiltIns()
  const assignments = new AssignmentService({
    database,
    repositories,
    suggestedRoles: createPlanSuggestedRoleResolver(repositories, planArtifacts),
    onEvent: publishAssignmentEvent,
  })

  const projects = new ProjectRegistry(repositories)
  const review = new PlanReviewService({
    database,
    repositories,
    events,
    confirmation: options.confirmation,
    ...(options.approvalTtlMs !== undefined ? { approvalTtlMs: options.approvalTtlMs } : {}),
  })
  const createPlan = new CreatePlanCommand({
    database,
    repositories,
    events,
    projects,
    gateway: options.gateway,
    contextBuilder: new ProjectContextBuilder(repositories, options.planningConfig),
    materializer: planMaterializer,
    logger,
    ...(options.planningConfig ? { planningConfig: options.planningConfig } : {}),
    ...(options.plannerModelId ? { plannerModelId: options.plannerModelId } : {}),
    ...(options.planningTimeoutMs ? { timeoutMs: options.planningTimeoutMs } : {}),
  })
  const recovered = createPlan.recoverInterrupted()
  if (recovered.length > 0) logger.warn('planning:recovered-interrupted', { workflows: recovered.length })

  const control = new WorkflowControlService({
    database,
    repositories,
    events,
    review,
    createPlan,
    confirmation: options.confirmation,
    onError: (error, context) =>
      logger.warn('workflow:scheduler-error', { context, message: error instanceof Error ? error.message : String(error) }),
    ...(options.createScheduler ? { createScheduler: options.createScheduler } : {}),
  })

  review.setExecutionGate(control.executionApprovals)

  return {
    projects,
    createPlan,
    review,
    control,
    profiles,
    assignments,
    // Quit: abort in-flight planner runs (each closes its planner session), then stop the scheduler.
    dispose: async () => {
      await createPlan.abortAll()
      await control.dispose()
    },
  }
}

// ---------------------------------------------------------------------------
// Task W: the complete pipeline (plan -> dispatch -> verify -> integrate -> merge)
// ---------------------------------------------------------------------------

export const DEFAULT_PIPELINE_CONCURRENCY = 4

export interface PipelineServicesOptions extends Omit<WorkflowServicesOptions, 'context' | 'createScheduler'> {
  context: ForgeContext
  /** AgentRuntime: task agents are spawned through it (scope, heartbeat, lifecycle). */
  runtime: TaskAgentRuntime
  /** ModelGateway: live model catalog + session lookup. */
  models: ModelCatalog & ModelSessionLookup
  /** WorktreeManager (task worktrees AND the integration worktree). */
  worktreeManager: WorktreeManagerLike
  /** Runs verification commands (CommandPolicy-authorized, no shells). */
  execution: Pick<LocalExecutionService, 'execute'>
  commandPolicy: Pick<CommandPolicy, 'resolveExecutable'>
  approvals: ApprovalService
  reviewer: ReviewerPort
  /** Model for profiles whose snapshot names none (DefaultModelSettings.liveRef()). */
  defaultModel: ModelRef
  securityMonitor?: SessionSecurityMonitor
  /** Directory for verification / integration / report artifacts. */
  artifactDirectory: string
  globalConcurrency?: number
  monitorIntervalMs?: number
  /** Tuning (tests). */
  scheduler?: ExecutionWiringDeps['scheduler']
  executor?: ExecutionWiringDeps['executor']
  processStartedAt?: number
  maxAutoVerificationRuns?: number
}

export interface PipelineServices extends WorkflowServices {
  /** Real execution core (recovery report, scheduler, executor). */
  execution: ExecutionServices
  verificationProfiles: VerificationProfileService
  verification: VerificationService
  integration: IntegrationService
  merges: MergeApprovalService
  reports: DeliveryReportService
  coordinator: PipelineCoordinator
  attemptResults: AttemptResultSource
  /**
   * Starts the stuck-attempt monitor and the pipeline coordinator (which
   * re-drives persisted verification / integration work), then ticks every
   * running workflow so recovered tasks are dispatched again. Call once.
   */
  start(): Promise<void>
}

/**
 * Composition root of the task-W pipeline (main.ts and the end-to-end tests
 * both use it, so the tests exercise exactly the production wiring).
 *
 * Order (fixed here):
 *  1. B+C workflow services; their WorkflowControlService builds the REAL
 *     scheduler through createExecutionServices, which runs startup recovery
 *     and orphan reaping BEFORE the scheduler exists (no tick can precede it);
 *  2. the scheduler gets the plan approval gate AND the ExecutionStartGate as
 *     a pre-claim gate (checked before every claim, fail closed);
 *  3. verification, integration, merge approval and the delivery report;
 *  4. the PipelineCoordinator (started by start(), after construction).
 */
export function createPipelineServices(options: PipelineServicesOptions): PipelineServices {
  const { context } = options
  const { database, repositories, events, logger } = context
  const onError = (error: unknown, where: string) =>
    logger.warn('pipeline:error', { context: where, message: error instanceof Error ? error.message : String(error) })

  const holder: { execution: ExecutionServices | null } = { execution: null }
  const workflow = createWorkflowServices({
    ...options,
    createScheduler: (gates) => {
      const execution = createExecutionServices(context, {
        runtime: options.runtime,
        models: options.models,
        worktreeManager: options.worktreeManager,
        planApprovalGate: gates.planApprovalGate,
        approvals: options.approvals,
        defaultModel: options.defaultModel,
        ...(options.securityMonitor ? { securityMonitor: options.securityMonitor } : {}),
        ...(options.processStartedAt !== undefined ? { processStartedAt: options.processStartedAt } : {}),
        ...(options.executor ? { executor: options.executor } : {}),
        scheduler: {
          globalConcurrency: options.globalConcurrency ?? DEFAULT_PIPELINE_CONCURRENCY,
          ownerId: `forge-main:${globalThis.crypto.randomUUID()}`,
          onError,
          ...options.scheduler,
          claimGate: gates.claimGate,
          onAttempt: (phase, attempt) => {
            events.emit({
              workflowId: attempt.workflowId,
              taskId: attempt.taskId,
              type: phase === 'started' ? 'task:attempt_started' : 'task:attempt_finished',
              correlationId: attempt.id,
              payload: {
                attemptId: attempt.id,
                attempt: attempt.attempt,
                state: attempt.state,
                profileId: attempt.profileId,
                profileVersion: attempt.profileVersion,
                failureClass: attempt.failureClass,
                ...(attempt.failureReason ? { reason: attempt.failureReason.slice(0, 500) } : {}),
              },
            })
          },
        },
      })
      if (execution.recoveryReport.abandonedAttempts.length > 0 || execution.orphanedAgents.length > 0) {
        logger.warn('pipeline:startup-recovery', {
          abandonedAttempts: execution.recoveryReport.abandonedAttempts.length,
          retriedTasks: execution.recoveryReport.retriedTasks.length,
          failedTasks: execution.recoveryReport.failedTasks.length,
          orphanedAgents: execution.orphanedAgents.length,
        })
      }
      holder.execution = execution
      return execution.scheduler
    },
  })
  if (!holder.execution) throw new Error('createPipelineServices: the execution core was not created.')
  const core: ExecutionServices = holder.execution
  const scheduler = workflow.control.scheduler

  const artifacts = new VerificationArtifactStore(repositories, options.artifactDirectory)
  const verificationProfiles = new VerificationProfileService({ database, repositories, approvals: options.approvals, commandPolicy: options.commandPolicy })
  const runner = new VerificationCommandRunner({ repositories, approvals: options.approvals, execution: options.execution })
  const attemptResults = attemptResultSource(repositories)
  const verification = new VerificationService({
    database,
    repositories,
    profiles: verificationProfiles,
    runner,
    reviewer: options.reviewer,
    attemptResults,
    artifacts,
    waitForEarlierAttempts: (taskId, attemptNumber) => scheduler.waitForEarlierAttempts(taskId, attemptNumber),
    ticker: { tick: (workflowId) => scheduler.tick(workflowId) },
    events,
  })
  const integration = new IntegrationService({
    database,
    repositories,
    worktrees: options.worktreeManager,
    profiles: verificationProfiles,
    runner,
    artifacts,
    events,
  })
  const merges = new MergeApprovalService({ database, repositories, approvals: options.approvals, events })
  const reports = new DeliveryReportService(repositories, artifacts, attemptResults)
  const coordinator = new PipelineCoordinator({
    repositories,
    events,
    verification,
    integration,
    profiles: verificationProfiles,
    onError,
    ...(options.maxAutoVerificationRuns ? { maxAutoVerificationRuns: options.maxAutoVerificationRuns } : {}),
  })

  let started = false
  let disposing = false
  return {
    ...workflow,
    execution: core,
    verificationProfiles,
    verification,
    integration,
    merges,
    reports,
    coordinator,
    attemptResults,
    async start() {
      if (started || disposing) return
      started = true
      await core.provisioner.initialize?.()
      await merges.recoverInterrupted((error) => onError(error, 'merge-recovery'))
      if (disposing) return
      const interruptedVerification = verification.recoverInterrupted()
      if (interruptedVerification.length > 0) {
        logger.warn('pipeline:verification-recovery', { runs: interruptedVerification.length })
      }
      scheduler.startMonitor(options.monitorIntervalMs)
      coordinator.start()
      // A paused workflow with attempts abandoned by startup recovery must not
      // be re-driven implicitly. Surface it so the UI can ask for an explicit
      // resume (the plan/assignment gate is re-checked there).
      for (const workflowId of core.recoveryReport.workflowsRecomputed) {
        const workflow = repositories.workflows.getById(workflowId)
        if (workflow?.status !== 'paused') continue
        const recovered = core.recoveryReport.abandonedAttempts.filter((attemptId) => repositories.dispatch.getById(attemptId)?.workflowId === workflowId).length
        logger.warn('pipeline:resume-required', { workflowId, recoveredAttempts: recovered })
        events.emit({
          workflowId,
          type: 'workflow:updated',
          payload: { status: 'paused', resumeRequired: true, recoveredAttempts: recovered },
        })
      }
      for (const running of repositories.workflows.list()) {
        if (running.status !== 'executing' && running.status !== 'blocked') continue
        try {
          await scheduler.tick(running.id)
        } catch (error) {
          onError(error, 'startup-tick')
        }
      }
    },
    // Quit (bounded): stop new pipeline work, abort planners, shut the scheduler
    // down (running attempts stay active for the next start's recovery), then
    // release executor resources.
    dispose: async () => {
      disposing = true
      await Promise.all([coordinator.dispose(), workflow.createPlan.abortAll(), core.dispose()])
      // Each component's stop is bounded. A database owner must still wait
      // for any work that continued past that bound before closing SQLite.
      await Promise.all([coordinator.whenIdle(), scheduler.whenIdle()])
    },
  }
}
