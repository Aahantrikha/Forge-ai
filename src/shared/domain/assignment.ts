import { z } from 'zod'
import { AgentRoleSchema } from './agent'
import { AgentProfileIdSchema, AgentProfileSchema } from './agent-profile'
import { TaskIdSchema, TimestampSchema, WorkflowIdSchema } from './ids'

/**
 * A TaskAssignment binds a task to one exact, frozen Agent Profile version.
 * It is distinct from a planner's `suggestedRole`, which is advisory only and
 * is copied onto the assignment purely for audit.
 */

export const AssignmentModeSchema = z.enum(['manual', 'assisted', 'automatic'])
export type AssignmentMode = z.infer<typeof AssignmentModeSchema>

export const AssignmentSourceSchema = z.enum(['user', 'ai_suggestion_accepted', 'policy'])
export type AssignmentSource = z.infer<typeof AssignmentSourceSchema>

export const AssignmentStatusSchema = z.enum(['active', 'superseded', 'revoked'])
export type AssignmentStatus = z.infer<typeof AssignmentStatusSchema>

/** Mode and source always travel together; any other pairing is invalid. */
export const ASSIGNMENT_SOURCE_FOR_MODE: Readonly<Record<AssignmentMode, AssignmentSource>> = Object.freeze({
  manual: 'user',
  assisted: 'ai_suggestion_accepted',
  automatic: 'policy',
})

export const ASSIGNMENT_LIMITS = Object.freeze({
  /** Stored rationale bound: large enough for a full policy allow-list. */
  rationaleMax: 32_000,
  /** Bound for rationale text supplied by a user. */
  userRationaleMax: 2_000,
  reasonMax: 500,
  actorMax: 128,
  allowedProfilesMax: 200,
  maxAutoAssignmentsPerProfileMax: 1_000,
})

export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const ProfileSnapshotSchema = z
  .object({
    profile: AgentProfileSchema,
    hash: Sha256HexSchema,
  })
  .strict()

export type ProfileSnapshot = z.infer<typeof ProfileSnapshotSchema>

export const TaskAssignmentSchema = z
  .object({
    id: z.string().min(1),
    workflowId: WorkflowIdSchema,
    taskId: TaskIdSchema,
    profileId: AgentProfileIdSchema,
    profileVersion: z.number().int().min(1),
    profileSnapshot: ProfileSnapshotSchema,
    mode: AssignmentModeSchema,
    source: AssignmentSourceSchema,
    actor: z.string().min(1).max(ASSIGNMENT_LIMITS.actorMax),
    rationale: z.string().max(ASSIGNMENT_LIMITS.rationaleMax),
    suggestedRole: AgentRoleSchema.nullable(),
    status: AssignmentStatusSchema,
    statusReason: z.string().max(ASSIGNMENT_LIMITS.reasonMax).nullable(),
    supersededBy: z.string().min(1).nullable(),
    createdAt: TimestampSchema,
    supersededAt: TimestampSchema.nullable(),
  })
  .strict()
  .refine((value) => ASSIGNMENT_SOURCE_FOR_MODE[value.mode] === value.source, {
    message: 'Assignment source does not match mode.',
    path: ['source'],
  })

export type TaskAssignment = z.infer<typeof TaskAssignmentSchema>

/**
 * Governs AUTOMATIC assignment only. Manual assignment and accepting a
 * suggestion are explicit user actions and are not restricted by `mode` or
 * the allow-list (review N3); the suggestion set is every active profile.
 */
export const AssignmentPolicySchema = z
  .object({
    mode: AssignmentModeSchema,
    /** Explicit allow-list. Empty means automatic assignment may assign nothing. */
    allowedProfileIds: z.array(AgentProfileIdSchema).max(ASSIGNMENT_LIMITS.allowedProfilesMax),
    requireRoleMatch: z.boolean(),
    maxAutoAssignmentsPerProfile: z.number().int().min(1).max(ASSIGNMENT_LIMITS.maxAutoAssignmentsPerProfileMax),
  })
  .strict()

export type AssignmentPolicy = z.infer<typeof AssignmentPolicySchema>

/** Conservative default: nothing is ever assigned automatically. */
export const DEFAULT_ASSIGNMENT_POLICY: AssignmentPolicy = Object.freeze({
  mode: 'manual',
  allowedProfileIds: [],
  requireRoleMatch: true,
  maxAutoAssignmentsPerProfile: 1,
}) as AssignmentPolicy

export const AssignmentCandidateSchema = z
  .object({
    profileId: AgentProfileIdSchema,
    version: z.number().int().min(1),
    name: z.string().min(1),
    role: AgentRoleSchema,
    score: z.number().int(),
    reasons: z.array(z.string()),
  })
  .strict()

export type AssignmentCandidate = z.infer<typeof AssignmentCandidateSchema>

export const UnassignedTaskSchema = z
  .object({
    taskId: TaskIdSchema,
    reasons: z.array(z.string()).min(1),
  })
  .strict()

export type UnassignedTask = z.infer<typeof UnassignedTaskSchema>

export interface AutoAssignResult {
  workflowId: string
  assigned: TaskAssignment[]
  /** Tasks that already had an active assignment; they were left untouched. */
  skipped: UnassignedTask[]
  unassigned: UnassignedTask[]
}

/**
 * Audit events produced by the assignment and profile services. These are
 * intentionally NOT part of the ForgeEvent union in event.ts; the integrator
 * maps them onto the TypedEventBus when wiring IPC.
 */
export type AssignmentEvent =
  | {
      type: 'assignment:created'
      workflowId: string
      taskId: string
      assignmentId: string
      profileId: string
      profileVersion: number
      mode: AssignmentMode
      source: AssignmentSource
      snapshotHash: string
      supersededAssignmentId: string | null
    }
  | {
      type: 'assignment:revoked'
      workflowId: string
      taskId: string
      assignmentId: string
      reason: string
    }
  | {
      type: 'profile:version_created'
      profileId: string
      version: number
      definitionHash: string
      builtIn: boolean
    }
  | {
      type: 'profile:status_changed'
      profileId: string
      status: 'active' | 'archived'
    }
  | {
      type: 'policy:updated'
      /** null = global default policy. */
      workflowId: string | null
      actor: string
      policy: AssignmentPolicy
    }

export type AssignmentEventListener = (event: AssignmentEvent) => void

/**
 * Narrow read contract consumed by the dispatcher/scheduler. Implemented by
 * createAssignmentLookup in electron/agents/profiles/assignment-service.ts.
 */
export interface AssignmentLookup {
  getActiveAssignment(taskId: string): {
    assignmentId: string
    profileId: string
    profileVersion: number
    maxConcurrentInstances: number
    budgets: { tokenBudget: number; timeoutMs: number; maxRetries: number }
  } | null
}
