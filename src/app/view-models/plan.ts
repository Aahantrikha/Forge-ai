import {
  ASSIGNMENT_LIMITS,
  MAX_DECISION_REASON_LENGTH,
  MAX_GOAL_LENGTH,
  type AssignmentMode,
  type AssignmentPolicy,
  type AssignmentSource,
  type AgentProfileVersionSummary,
  type PlanReadModel,
  type PlanTaskOwnership,
  type WorkflowStatus,
  type WorkflowStartExecutionResult,
} from '../../shared/domain'
import { profileRef } from './format'

/**
 * Assignment display state. The planner's `suggestedRole` is advisory only;
 * the ACTUAL owner is the active assignment (profile@version). These are kept
 * as separate fields so the UI can render them distinctly (G-2).
 */
export type AssignmentKind = 'unassigned' | 'assigned'

export interface AssignmentState {
  kind: AssignmentKind
  /** Advisory text, always prefixed so it can never be read as an assignment. */
  suggestedLabel: string
  /** "Unassigned" or "<profile>@v<n>". */
  assignedLabel: string
  /** null when unassigned or no suggestion; false when the assigned profile's role differs. */
  roleMatches: boolean | null
  modeLabel: string | null
}

export const MODE_LABELS: Record<AssignmentMode, string> = {
  manual: 'Manual',
  assisted: 'Accepted suggestion',
  automatic: 'Auto (policy)',
}

export const SOURCE_LABELS: Record<AssignmentSource, string> = {
  user: 'user',
  ai_suggestion_accepted: 'AI suggestion accepted',
  policy: 'policy',
}

export function assignmentState(suggestedRole: string | null | undefined, ownership: PlanTaskOwnership | null): AssignmentState {
  const suggested = suggestedRole?.trim() ? suggestedRole.trim() : null
  const suggestedLabel = suggested ? `Suggested role: ${suggested}` : 'No suggested role'
  if (!ownership) {
    return { kind: 'unassigned', suggestedLabel, assignedLabel: 'Unassigned', roleMatches: null, modeLabel: null }
  }
  return {
    kind: 'assigned',
    suggestedLabel,
    assignedLabel: profileRef(ownership.profileName, ownership.profileVersion),
    roleMatches: suggested ? ownership.profileRole === suggested : null,
    modeLabel: MODE_LABELS[ownership.mode] ?? ownership.mode,
  }
}

export interface PlanActions {
  canApprove: boolean
  canReject: boolean
  canStart: boolean
  canRenew: boolean
  /** Assignments may be edited (before start directly; while running main asks for confirmation). */
  canEditAssignments: boolean
  /** Short explanation of the current gate, shown next to the buttons. */
  gate: string
}

const STARTED: readonly WorkflowStatus[] = ['executing', 'paused', 'blocked']
const TERMINAL: readonly WorkflowStatus[] = ['completed', 'failed', 'cancelled']

/**
 * Mirrors main's preconditions (workflow-control-service / plan-review-service)
 * so buttons are only enabled when main can accept them. Main still enforces
 * every rule and shows the native confirmation; this is display only.
 */
export function planActions(plan: Pick<PlanReadModel, 'workflow' | 'approved' | 'executionApproved' | 'unassignedTaskIds' | 'approval' | 'dispatchEnabled'>): PlanActions {
  const status = plan.workflow.status
  const awaiting = status === 'awaiting_approval'
  const started = STARTED.includes(status)
  const terminal = TERMINAL.includes(status)
  const canApprove = awaiting && !plan.approved
  const canReject = awaiting
  const unassigned = plan.unassignedTaskIds.length
  const canStart = awaiting && plan.approved && unassigned === 0
  const canRenew = started && !plan.executionApproved
  let gate: string
  if (terminal) gate = `Workflow is ${status}.`
  else if (status === 'planning') gate = 'Planning is still running.'
  else if (awaiting && !plan.approved) {
    gate = plan.approval && !plan.approval.current ? 'The plan needs a current approval. Review it and approve again.' : 'Plan needs approval.'
  } else if (awaiting && unassigned > 0) {
    gate = `Plan approved. Assign ${unassigned === 1 ? 'the remaining task' : `${unassigned} remaining tasks`} before confirming execution.`
  } else if (awaiting && plan.dispatchEnabled === false) {
    gate = 'Plan approved and tasks assigned. You can confirm readiness. Dispatch is unavailable in this build.'
  } else if (awaiting) gate = 'Plan approved and tasks assigned. Confirm execution to proceed.'
  else if (canRenew) gate = 'Assignments changed. Confirm the current assignment set again.'
  else if (started) gate = 'Execution approved for the current assignment set.'
  else gate = `Workflow is ${status}.`
  return { canApprove, canReject, canStart, canRenew, canEditAssignments: awaiting || started, gate }
}

export function executionStartNotice(result: WorkflowStartExecutionResult): { tone: 'good' | 'warn' | 'info'; text: string } {
  if (result.started === false) {
    return {
      tone: 'warn',
      text: result.reason === 'unassigned_tasks'
        ? 'Assign every remaining task before confirming execution.'
        : 'Execution confirmation was declined.',
    }
  }

  const ready = result.readyTaskIds.length
  const blocked = result.blockedTaskIds.length
  const counts = `${ready} ready, ${blocked} blocked.`
  if (result.dispatchEnabled !== true) {
    return { tone: 'warn', text: `Execution readiness confirmed. Dispatch is unavailable in this build. ${counts}` }
  }
  if (result.dispatchedCount > 0) {
    const count = result.dispatchedCount
    return { tone: 'good', text: `Execution started. ${count} ${count === 1 ? 'task dispatched' : 'tasks dispatched'}. ${counts}` }
  }
  return { tone: 'info', text: `Execution confirmed. No tasks dispatched yet. ${counts} Open the Execution board for task status.` }
}

export function dispatchStatus(dispatchEnabled: boolean | undefined, loading: boolean): { tone: 'info' | 'warn'; text: string } {
  if (dispatchEnabled === true) return { tone: 'info', text: 'Agent dispatch enabled' }
  if (dispatchEnabled === false) return { tone: 'warn', text: 'Agent dispatch unavailable in this build' }
  return { tone: 'info', text: loading ? 'Checking agent dispatch capability…' : 'Agent dispatch capability unknown' }
}

export function validateGoal(goal: string): string | null {
  const trimmed = goal.trim()
  if (!trimmed) return 'Describe the goal.'
  if (trimmed.length > MAX_GOAL_LENGTH) return `Goal must be at most ${MAX_GOAL_LENGTH} characters (${trimmed.length}).`
  return null
}

export function validateReason(reason: string, max = MAX_DECISION_REASON_LENGTH): string | null {
  const trimmed = reason.trim()
  if (!trimmed) return 'A reason is required.'
  if (trimmed.length > max) return `Reason must be at most ${max} characters.`
  return null
}

export function validateRevokeReason(reason: string): string | null {
  return validateReason(reason, ASSIGNMENT_LIMITS.reasonMax)
}

export interface PolicyFormState {
  mode: AssignmentMode
  allowedProfileIds: string[]
  requireRoleMatch: boolean
  maxAutoAssignmentsPerProfile: string
}

/** A policy draft belongs only to the workflow where editing began. */
export function policyDraftForWorkflow(
  workflowId: string,
  draft: { workflowId: string; form: PolicyFormState } | null
): PolicyFormState | null {
  return draft?.workflowId === workflowId ? draft.form : null
}

/** Only the latest profile selection may publish its version history. */
export function createProfileVersionLoader(
  fetchVersions: (profileId: string) => Promise<AgentProfileVersionSummary[]>,
  onVersions: (versions: AgentProfileVersionSummary[]) => void,
  onError: (error: unknown) => void
) {
  let generation = 0
  return {
    select(profileId: string) {
      const selectedGeneration = ++generation
      if (!profileId) return
      void fetchVersions(profileId).then(
        (versions) => { if (selectedGeneration === generation) onVersions(versions) },
        (error: unknown) => { if (selectedGeneration === generation) onError(error) }
      )
    },
    cancel() { generation += 1 },
  }
}

export function policyToForm(policy: AssignmentPolicy): PolicyFormState {
  return {
    mode: policy.mode,
    allowedProfileIds: [...policy.allowedProfileIds],
    requireRoleMatch: policy.requireRoleMatch,
    maxAutoAssignmentsPerProfile: String(policy.maxAutoAssignmentsPerProfile),
  }
}

export function validatePolicyForm(form: PolicyFormState): { policy: AssignmentPolicy | null; error: string | null } {
  const cap = form.maxAutoAssignmentsPerProfile.trim()
  const parsed = /^\d+$/.test(cap) ? Number(cap) : NaN
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > ASSIGNMENT_LIMITS.maxAutoAssignmentsPerProfileMax) {
    return { policy: null, error: `Cap must be a whole number from 1 to ${ASSIGNMENT_LIMITS.maxAutoAssignmentsPerProfileMax}.` }
  }
  const unique = [...new Set(form.allowedProfileIds)]
  if (unique.length > ASSIGNMENT_LIMITS.allowedProfilesMax) {
    return { policy: null, error: `At most ${ASSIGNMENT_LIMITS.allowedProfilesMax} allowed profiles.` }
  }
  return {
    policy: { mode: form.mode, allowedProfileIds: unique, requireRoleMatch: form.requireRoleMatch, maxAutoAssignmentsPerProfile: parsed },
    error: null,
  }
}
