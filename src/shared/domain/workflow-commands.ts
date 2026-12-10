import { z } from 'zod'
import { AgentProfileDefinitionSchema, AgentProfileIdSchema, AgentProfilePatchSchema, PROFILE_LIMITS } from './agent-profile'
import type { ApprovalStatus } from './approval'
import { ASSIGNMENT_LIMITS, AssignmentPolicySchema, Sha256HexSchema, type AssignmentMode, type AssignmentSource } from './assignment'
import { IdSchema } from './ids'
import { CreatePlanRequestSchema } from './planning'
import type { ExecutionLimits, Task, TaskStatus, TaskType } from './task'
import type { Project, Workflow, WorkflowStatus } from './workflow'
import {
  MAX_DISPLAYABLE_VERIFICATION_ARG_CHARS,
  MAX_DISPLAYABLE_VERIFICATION_ARGS,
  MAX_DISPLAYABLE_VERIFICATION_COMMANDS,
  MAX_DISPLAYABLE_VERIFICATION_LINE_CHARS,
  renderVerificationCommand,
} from './verification'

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
  /** True when main runs the real dispatch pipeline (task W); false for a zero-capacity scheduler. */
  dispatchEnabled: boolean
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
  dispatchEnabled: boolean
}

export type WorkflowStartExecutionResult =
  | {
      started: true
      workflow: Workflow
      readyTaskIds: string[]
      blockedTaskIds: string[]
      dispatchedCount: number
      dispatchEnabled: boolean
      note: string
    }
  | {
      started: false
      reason: 'unassigned_tasks'
      unassignedTasks: Array<{ taskId: string; title: string | null }>
      dispatchEnabled: boolean
    }
  | {
      started: false
      reason: 'user_declined'
      dispatchEnabled: boolean
    }

// ---------------------------------------------------------------------------
// Task W: verification / task detail / integration / merge / approvals /
// report / settings. Every request is `.strict()` and carries ids only: the
// renderer can never pass a path, an actor, a branch, a sha or a binding.
// ---------------------------------------------------------------------------

const ProjectIdRefSchema = BoundedIdSchema
export const MAX_LOG_PAGE = 200
export const MAX_DIFF_BYTES = 2 * 1024 * 1024

export const ProjectRefSchema = z.object({ projectId: ProjectIdRefSchema }).strict()
export type ProjectRef = z.infer<typeof ProjectRefSchema>

/** One verification command as edited by the user (no shell; executable + argv). */
export const VerificationCommandInputSchema = z
  .object({
    command: z.string().trim().min(1).max(260),
    args: z.array(z.string().max(MAX_DISPLAYABLE_VERIFICATION_ARG_CHARS)).max(MAX_DISPLAYABLE_VERIFICATION_ARGS),
    timeoutMs: z.number().int().positive().max(60 * 60 * 1000),
  })
  .strict()
  .refine(
    (command) => renderVerificationCommand({ executable: command.command, args: command.args, timeoutMs: command.timeoutMs }).length <= MAX_DISPLAYABLE_VERIFICATION_LINE_CHARS,
    `A rendered verification command exceeds ${MAX_DISPLAYABLE_VERIFICATION_LINE_CHARS} characters and could not be approved exactly`
  )
export type VerificationCommandInput = z.infer<typeof VerificationCommandInputSchema>

export const SaveVerificationProfileRequestSchema = z
  .object({
    projectId: ProjectIdRefSchema,
    commands: z.array(VerificationCommandInputSchema).min(1).max(MAX_DISPLAYABLE_VERIFICATION_COMMANDS),
  })
  .strict()
export type SaveVerificationProfileRequest = z.infer<typeof SaveVerificationProfileRequestSchema>

export const ApproveVerificationProfileRequestSchema = z
  .object({ projectId: ProjectIdRefSchema, version: z.number().int().min(1).max(1_000_000) })
  .strict()
export type ApproveVerificationProfileRequest = z.infer<typeof ApproveVerificationProfileRequestSchema>

export const TaskRefSchema = z.object({ taskId: BoundedIdSchema }).strict()
export type TaskRef = z.infer<typeof TaskRefSchema>

export const TaskDiffRequestSchema = z.object({ taskId: BoundedIdSchema, attemptId: BoundedIdSchema.optional() }).strict()
export type TaskDiffRequest = z.infer<typeof TaskDiffRequestSchema>

/** `cursor` is opaque: the value of a previous page's `nextCursor`. */
export const TaskLogsRequestSchema = z
  .object({ taskId: BoundedIdSchema, attemptId: BoundedIdSchema.optional(), cursor: z.string().regex(/^\d{1,12}$/).optional() })
  .strict()
export type TaskLogsRequest = z.infer<typeof TaskLogsRequestSchema>

export const MergeRejectRequestSchema = z.object({ workflowId: BoundedIdSchema, reason: ReasonSchema }).strict()
export type MergeRejectRequest = z.infer<typeof MergeRejectRequestSchema>

export const ApprovalHistoryRequestSchema = z.object({ workflowId: BoundedIdSchema.optional() }).strict()
export type ApprovalHistoryRequest = z.infer<typeof ApprovalHistoryRequestSchema>

export const SetDefaultModelRequestSchema = z
  .object({ providerId: z.string().trim().min(1).max(128), modelId: z.string().trim().min(1).max(256) })
  .strict()
export type SetDefaultModelRequest = z.infer<typeof SetDefaultModelRequestSchema>

/** One proposed / stored verification command as displayed (domain VerificationCommand). */
export interface VerificationCommandView {
  name: string
  executable: string
  args: string[]
  timeoutMs: number
}

export interface VerificationProfileView {
  id: string
  projectId: string
  version: number
  commands: VerificationCommandView[]
  commandsHash: string
  status: 'pending_approval' | 'approved' | 'rejected' | 'superseded'
  requestedBy: string
  decidedBy: string | null
  createdAt: number
  decidedAt: number | null
}

export interface VerificationProfileReadModel {
  /** Latest saved version (approved or not). */
  profile: VerificationProfileView | null
  /** True only when `profile` is the re-validated, user-approved profile in force. */
  approved: boolean
  /** Detector proposals from package.json; never approved automatically. */
  proposed: VerificationCommandView[]
}

export interface ApproveVerificationProfileResult {
  approved: boolean
  version: number
  reason?: 'user_declined'
}

export interface TaskAttemptView {
  id: string
  attempt: number
  maxAttempts: number
  state: string
  failureClass: string | null
  failureReason: string | null
  agentId: string | null
  modelId: string | null
  baseCommit: string | null
  headCommit: string | null
  startedAt: number | null
  finishedAt: number | null
}

export interface VerificationRunView {
  id: string
  scope: 'task' | 'integration'
  attemptId: string | null
  status: string
  failureClass: string | null
  failureReason: string | null
  baseCommit: string
  headCommit: string
  diffHash: string | null
  changedFiles: string[]
  profileHash: string | null
  createdAt: number
  finishedAt: number | null
}

export interface VerificationCheckView {
  id: string
  runId: string
  kind: string
  name: string
  status: string
  exitCode: number | null
  durationMs: number | null
  command: string | null
  details: Record<string, unknown>
  createdAt: number
}

export interface VerificationReviewView {
  id: string
  runId: string
  reviewerAgentId: string | null
  modelId: string | null
  status: string
  overall: string
  criteria: Array<{ criterion: string; verdict: string; evidence: string }>
  findings: Array<{ severity: string; message: string; file?: string }>
  problem: string | null
  createdAt: number
}

export interface VerificationEvidence {
  runs: VerificationRunView[]
  checks: VerificationCheckView[]
  reviews: VerificationReviewView[]
}

export interface TaskDetailReadModel {
  task: WorkflowTaskView
  suggestedRole: string | null
  assignment: PlanTaskOwnership | null
  attempts: TaskAttemptView[]
  /** Files changed by the latest attempt that produced a commit (git-recorded, not executor claims). */
  changedFiles: string[]
  verification: VerificationEvidence
}

export interface DiffFileView {
  path: string
  status: string
  additions: number | null
  deletions: number | null
}

export interface DiffReadModel {
  diffHash: string | null
  unifiedDiff: string
  truncated: boolean
  files: DiffFileView[]
}

export interface LogEntryView {
  ts: number
  kind: string
  text: string
}

export interface LogsReadModel {
  entries: LogEntryView[]
  nextCursor: string | null
}

export interface IntegrationRunView {
  id: string
  status: string
  branch: string | null
  baseCommit: string
  headCommit: string | null
  diffHash: string | null
  mergeOrder: string[]
  mergedTasks: Array<{ taskId: string; attemptId: string | null; verificationRunId: string; headCommit: string; mergeCommit: string }>
  overlaps: Array<{ taskIds: string[]; files: string[] }>
  verificationRunId: string | null
  failureReason: string | null
  createdAt: number
  finishedAt: number | null
}

export interface IntegrationReadModel {
  /** Latest run status, or 'not_started'. */
  status: string
  /** Newest first. */
  runs: IntegrationRunView[]
  conflicts: Array<{ id: string; integrationRunId: string; taskIds: string[]; files: string[]; createdAt: number }>
  overlaps: Array<{ taskIds: string[]; files: string[] }>
  diffHash: string | null
  files: DiffFileView[]
  verification: VerificationEvidence | null
}

export interface MergeProposalView {
  sourceRef: string
  sourceHeadSha: string
  targetBranch: string
  targetHeadSha: string
  diffHash: string
}

export interface MergeApprovalView {
  id: string
  approvalId: string
  integrationRunId: string
  status: string
  binding: MergeProposalView
  bindingHash: string
  requestedBy: string
  decidedBy: string | null
  staleReason: string | null
  mergeCommitSha: string | null
  mergeMode: string | null
  createdAt: number
  decidedAt: number | null
  executedAt: number | null
}

export interface MergeReadModel {
  proposal: MergeProposalView | null
  approval: MergeApprovalView | null
  stale: boolean
  result: { mergeSha: string; mode: string; targetBranch: string; executedAt: number | null } | null
}

export interface MergeApproveResult {
  approved: boolean
  approvalId: string | null
  reason?: 'user_declined'
}

export interface MergeExecuteResult {
  status: 'merged' | 'refused'
  mergeSha?: string
  reason?: string
}

export interface ApprovalHistoryEntry {
  id: string
  actionType: string
  actionPayloadHash: string
  status: string
  requestedBy: string
  decidedBy: string | null
  createdAt: number
  decidedAt: number | null
  summary: string
}

export interface DeliveryReportReadModel {
  markdown: string
  json: Record<string, unknown>
}

export interface DefaultModelSetting {
  providerId: string
  modelId: string
}

export interface TaskRetryResult {
  retried: boolean
  reason?: 'user_declined'
  task: Task
}

export interface IntegrationReintegrateResult {
  started: boolean
  reason?: 'user_declined'
  status: string | null
}
