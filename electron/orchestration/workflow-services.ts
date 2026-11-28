import { AgentProfileService } from '../agents/profiles/agent-profile-service'
import { AssignmentService, createPlanSuggestedRoleResolver } from '../agents/profiles/assignment-service'
import type { ForgeContext } from '../context'
import { ProjectContextBuilder } from '../planning/project-context-builder'
import type { PlanningConfig } from '../planning/planning-config'
import { createAssignmentEventPublisher } from './assignment-event-bridge'
import { CreatePlanCommand, type PlannerGateway } from './create-plan-command'
import type { HumanConfirmation } from './human-confirmation'
import { PlanReviewService } from './plan-review-service'
import { ProjectRegistry } from './project-registry'
import { WorkflowControlService } from './workflow-control-service'

export interface WorkflowServicesOptions {
  context: Pick<ForgeContext, 'database' | 'repositories' | 'events' | 'planArtifacts' | 'planMaterializer' | 'logger'>
  gateway: PlannerGateway
  /** Main-owned native confirmation (production: Electron dialog on the main window). */
  confirmation: HumanConfirmation
  plannerModelId?: string
  planningTimeoutMs?: number
  planningConfig?: PlanningConfig
  approvalTtlMs?: number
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
