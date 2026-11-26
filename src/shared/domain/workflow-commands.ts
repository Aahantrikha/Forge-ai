import { z } from 'zod'
import { AgentProfileDefinitionSchema, AgentProfileIdSchema, AgentProfilePatchSchema, PROFILE_LIMITS } from './agent-profile'
import type { ApprovalStatus } from './approval'
import { ASSIGNMENT_LIMITS, AssignmentPolicySchema, Sha256HexSchema, type AssignmentMode, type AssignmentSource } from './assignment'
import { IdSchema } from './ids'
import { CreatePlanRequestSchema } from './planning'
import type { ExecutionLimits, Task, TaskStatus, TaskType } from './task'
import type { Project, Workflow, WorkflowStatus } from './workflow'

/**
 * Renderer-facing request contracts for the workflow / plan / profile /
 * assignment / project IPC surface (M5.2-H). Every schema is `.strict()`: the
 * renderer supplies intent only. Paths, execution profiles, models, limits,
 * actors and policies other than the user's own are decided in main.
 */

const MAX_ID_LENGTH = 512
export const MAX_DECISION_REASON_LENGTH = 500

export const BoundedIdSchema = IdSchema.max(MAX_ID_LENGTH)

const ReasonSchema = z.string().trim().min(1).max(MAX_DECISION_REASON_LENGTH)

/** workflow:create-plan — ONLY projectId and goal. */
export const CreatePlanCommandRequestSchema = z
  .object({
    projectId: BoundedIdSchema,
    goal: CreatePlanRequestSchema.shape.goal,
  })
  .strict()
export type CreatePlanCommandRequest = z.infer<typeof CreatePlanCommandRequestSchema>

export const WorkflowRefSchema = z.object({ workflowId: BoundedIdSchema }).strict()
export type WorkflowRef = z.infer<typeof WorkflowRefSchema>

export const WorkflowListRequestSchema = z.object({ projectId: BoundedIdSchema.optional() }).strict()
export type WorkflowListRequest = z.infer<typeof WorkflowListRequestSchema>

export const ApprovePlanRequestSchema = z
  .object({ workflowId: BoundedIdSchema, planFingerprint: Sha256HexSchema })
  .strict()
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequestSchema>

export const RejectPlanRequestSchema = z.object({ workflowId: BoundedIdSchema, reason: ReasonSchema }).strict()
export type RejectPlanRequest = z.infer<typeof RejectPlanRequestSchema>

export const WorkflowDecisionRequestSchema = z
  .object({ workflowId: BoundedIdSchema, reason: ReasonSchema.optional() })
  .strict()
export type WorkflowDecisionRequest = z.infer<typeof WorkflowDecisionRequestSchema>

const ProfileVersionSchema = z.number().int().min(1).max(1_000_000)

export const ProfileListRequestSchema = z.object({ includeArchived: z.boolean().optional() }).strict()
export type ProfileListRequest = z.infer<typeof ProfileListRequestSchema>

export const ProfileRefSchema = z.object({ profileId: AgentProfileIdSchema }).strict()
export type ProfileRef = z.infer<typeof ProfileRefSchema>

export const ProfileGetRequestSchema = z
  .object({ profileId: AgentProfileIdSchema, version: ProfileVersionSchema.optional() })
  .strict()
export type ProfileGetRequest = z.infer<typeof ProfileGetRequestSchema>

export const ProfileCreateRequestSchema = z.object({ definition: AgentProfileDefinitionSchema }).strict()
export type ProfileCreateRequest = z.input<typeof ProfileCreateRequestSchema>

export const ProfileUpdateRequestSchema = z
  .object({ profileId: AgentProfileIdSchema, patch: AgentProfilePatchSchema })
  .strict()
export type ProfileUpdateRequest = z.input<typeof ProfileUpdateRequestSchema>

export const ProfileDuplicateRequestSchema = z
  .object({
    profileId: AgentProfileIdSchema,
    name: z.string().trim().min(1).max(PROFILE_LIMITS.nameMax).optional(),
    version: ProfileVersionSchema.optional(),
  })
  .strict()
export type ProfileDuplicateRequest = z.infer<typeof ProfileDuplicateRequestSchema>

export const AssignmentSuggestRequestSchema = z
  .object({ taskId: BoundedIdSchema, limit: z.number().int().min(1).max(50).optional() })
  .strict()
export type AssignmentSuggestRequest = z.infer<typeof AssignmentSuggestRequestSchema>

export const AssignManualRequestSchema = z
  .object({
    taskId: BoundedIdSchema,
    profileId: AgentProfileIdSchema,
    version: ProfileVersionSchema.optional(),
    rationale: z.string().max(ASSIGNMENT_LIMITS.userRationaleMax).optional(),
  })
  .strict()
export type AssignManualRequest = z.infer<typeof AssignManualRequestSchema>

export const AcceptSuggestionRequestSchema = z
  .object({ taskId: BoundedIdSchema, profileId: AgentProfileIdSchema, version: ProfileVersionSchema.optional() })
  .strict()
export type AcceptSuggestionRequest = z.infer<typeof AcceptSuggestionRequestSchema>

/** Narrowing can only restrict the STORED policy; it can never replace it. */
export const AutoAssignRequestSchema = z
  .object({ workflowId: BoundedIdSchema, narrowing: AssignmentPolicySchema.partial().strict().optional() })
  .strict()
export type AutoAssignRequest = z.infer<typeof AutoAssignRequestSchema>

export const SetAssignmentPolicyRequestSchema = z
  .object({ workflowId: BoundedIdSchema.nullable(), policy: AssignmentPolicySchema })
  .strict()
export type SetAssignmentPolicyRequest = z.infer<typeof SetAssignmentPolicyRequestSchema>

export const GetAssignmentPolicyRequestSchema = z.object({ workflowId: BoundedIdSchema.nullable() }).strict()
export type GetAssignmentPolicyRequest = z.infer<typeof GetAssignmentPolicyRequestSchema>

export const RevokeAssignmentRequestSchema = z
  .object({ taskId: BoundedIdSchema, reason: z.string().trim().min(1).max(ASSIGNMENT_LIMITS.reasonMax) })
  .strict()
export type RevokeAssignmentRequest = z.infer<typeof RevokeAssignmentRequestSchema>

export const AssignmentListRequestSchema = z
  .object({ workflowId: BoundedIdSchema, activeOnly: z.boolean().optional() })
  .strict()
export type AssignmentListRequest = z.infer<typeof AssignmentListRequestSchema>

// ---------------------------------------------------------------------------
// Read models (main -> renderer). Never carry paths, prompts or raw model output.
// ---------------------------------------------------------------------------

/** Proposed task ownership = the task's ACTIVE assignment (never the suggested role). */
export interface PlanTaskOwnership {
  taskId: string
  assignmentId: string
  profileId: string
  profileName: string
  profileRole: string
  profileVersion: number
  mode: AssignmentMode
  source: AssignmentSource
  createdAt: number
}

export interface PlanTaskView {
  id: string
  title: string
  objective: string
  description: string
  taskType: TaskType
  dependencies: string[]
  /** Advisory planner role from the persisted plan artifact. Never an assignment. */
  suggestedRole: string
  acceptanceCriteria: string[]
  /** The task's file-ownership scope (globs). `scope` and `fileOwnership` are identical. */
  fileOwnership: string[]
  scope: string[]
  expectedOutput: string
  priority: number
  /** Limits proposed by the planner (partial) and the resolved limits persisted on the task. */
  proposedExecutionLimits: Partial<ExecutionLimits> | null
  executionLimits: ExecutionLimits
  status: TaskStatus | null
  proposedOwnership: PlanTaskOwnership | null
}

export interface PlanDependencyEdge {
  /** Prerequisite task id. */
  from: string
  /** Dependent task id. */
  to: string
}

export interface PlanApprovalView {
  approvalId: string
  status: ApprovalStatus
  planFingerprint: string
  decidedBy: string | null
  decidedAt: number | null
  expiresAt: number | null
  /** True only if this approval is usable for the CURRENT plan fingerprint. */
  current: boolean
}

export interface PlanReadModel {
  workflow: Workflow
  planArtifactId: string
  planFingerprint: string
  version: number
  goal: string
  createdAt: number
  tasks: PlanTaskView[]
  dependencyEdges: PlanDependencyEdge[]
  assignments: PlanTaskOwnership[]
  unassignedTaskIds: string[]
  approval: PlanApprovalView | null
  approved: boolean
  /** ExecutionStartGate: the current plan + active assignment set was confirmed by the human. */
  executionApproved: boolean
  /** Agent dispatch is not wired yet (a later task). */
  dispatchEnabled: false
}

export interface WorkflowTaskView extends Task {
  title: string | null
  suggestedRole: string | null
}

export interface WorkflowDetail {
  workflow: Workflow
  tasks: WorkflowTaskView[]
  planFingerprint: string | null
  planningActive: boolean
}

export interface CreatePlanCommandResult {
  workflowId: string
  planArtifactId: string
  taskIds: string[]
  status: 'awaiting_approval'
  planFingerprint: string
}

export interface CancelPlanningResult {
  workflowId: string
  status: WorkflowStatus
  cancelled: boolean
}

/**
 * Approval is recorded only after an explicit confirmation in a native dialog
 * shown by main. A declined dialog records nothing.
 */
export type ApprovePlanResult =
  | {
      approved: true
      approvalId: string
      workflowId: string
      planFingerprint: string
      workflowStatus: WorkflowStatus
      /** Approval never starts execution. */
      executionStarted: false
    }
  | {
      approved: false
      reason: 'user_declined'
      workflowId: string
      planFingerprint: string
      workflowStatus: WorkflowStatus
      executionStarted: false
    }

export interface RenewExecutionApprovalResult {
  workflowId: string
  /** True when the current plan + assignment set is confirmed (ExecutionStartGate). */
  executionApproved: boolean
  reason?: 'user_declined' | 'already_approved'
}

/** Project as seen by the renderer: no filesystem path. */
export interface ProjectView {
  id: string
  name: string
  defaultBranch: string | null
  repoRemote: string | null
  lastOpenedAt: number
}

export function toProjectView(project: Project): ProjectView {
  return {
    id: project.id,
    name: project.name,
    defaultBranch: project.defaultBranch,
    repoRemote: project.repoRemote,
    lastOpenedAt: project.lastOpenedAt,
  }
}

export interface WorkflowControlResult {
  workflow: Workflow
  dispatchEnabled: false
}

export type WorkflowStartExecutionResult =
  | {
      started: true
      workflow: Workflow
      readyTaskIds: string[]
      blockedTaskIds: string[]
      dispatchedCount: 0
      dispatchEnabled: false
      note: string
    }
  | {
      started: false
      reason: 'unassigned_tasks'
      unassignedTasks: Array<{ taskId: string; title: string | null }>
      dispatchEnabled: false
    }
  | {
      started: false
      reason: 'user_declined'
      dispatchEnabled: false
    }
