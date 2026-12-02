import { createHash } from 'node:crypto'
import type { Approval, TaskAssignment } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { computeEffectivePermissions } from '../agents/profiles/effective-permissions'
import type { Repositories } from '../persistence/repositories'
import { HUMAN_ACTOR, recordConfirmedApproval, revokeApprovedApprovals, type ConfirmedApprovalDeps } from './confirmed-approvals'
import type { PlanReviewService } from './plan-review-service'

/**
 * Second gate port (review MAJOR-2 / MINOR-1). True only if a human-confirmed
 * `execution_start` approval exists whose hash equals the hash recomputed NOW
 * from the current plan fingerprint and the current set of active
 * assignments. Any assignment change (new, superseded, revoked) changes the
 * hash, so the gate is false until the human confirms the new set.
 *
 * The dispatch wiring (later task) MUST check this before every claim; with
 * dispatch disabled today it is enforced at start-execution and exposed on
 * the plan read model (`executionApproved`).
 */
export interface ExecutionStartGate {
  isApproved(workflowId: string): boolean
}

export interface ExecutionBinding {
  workflowId: string
  planFingerprint: string
  planArtifactId: string
  assignments: TaskAssignment[]
  hash: string
}

/** sha256(planFingerprint + "\n" + sorted "assignmentId:snapshotHash" lines). */
export function executionStartHash(planFingerprint: string, assignments: ReadonlyArray<Pick<TaskAssignment, 'id' | 'profileSnapshot'>>): string {
  const lines = assignments.map((assignment) => `${assignment.id}:${assignment.profileSnapshot.hash}`).sort()
  return createHash('sha256').update([planFingerprint, ...lines].join('\n'), 'utf8').digest('hex')
}

export interface ExecutionStartApprovalsOptions extends ConfirmedApprovalDeps {
  repositories: Pick<Repositories, 'approvals' | 'events' | 'taskAssignments' | 'tasks'>
  review: Pick<PlanReviewService, 'loadCurrentPlan'>
  now?: () => number
}

export class ExecutionStartApprovals implements ExecutionStartGate {
  private readonly now: () => number

  constructor(private readonly options: ExecutionStartApprovalsOptions) {
    this.now = options.now ?? Date.now
  }

  /** Current plan fingerprint + active assignments + their binding hash (throws if the plan is not intact). */
  currentBinding(workflowId: string): ExecutionBinding {
    const current = this.options.review.loadCurrentPlan(workflowId)
    const assignments = this.options.repositories.taskAssignments.listByWorkflow(workflowId, { activeOnly: true })
    for (const assignment of assignments) {
      const task = this.options.repositories.tasks.getById(assignment.taskId)
      const scopeConflict = task
        ? computeEffectivePermissions(assignment.profileSnapshot.profile, task).writableScopeConflict
        : `task ${assignment.taskId} no longer exists`
      if (scopeConflict) {
        throw new ForgeErrorImpl('CONFLICT', 'Execution cannot be approved because an assigned profile cannot write within task ownership.', {
          workflowId,
          taskId: assignment.taskId,
          profileId: assignment.profileId,
          scopeConflict,
        })
      }
    }
    return {
      workflowId,
      planFingerprint: current.fingerprint,
      planArtifactId: current.artifact.id,
      assignments,
      hash: executionStartHash(current.fingerprint, assignments),
    }
  }

  private isUsable(approval: Approval, binding: ExecutionBinding): boolean {
    return (
      approval.actionType === 'execution_start' &&
      approval.status === 'approved' &&
      approval.decidedBy === HUMAN_ACTOR &&
      approval.actionPayloadHash === binding.hash &&
      approval.proposedPatchRef === binding.planArtifactId &&
      (approval.expiresAt === null || approval.expiresAt > this.now())
    )
  }

  isApproved(workflowId: string): boolean {
    try {
      const binding = this.currentBinding(workflowId)
      return this.options.repositories.approvals.listByWorkflow(workflowId).some((approval) => this.isUsable(approval, binding))
    } catch {
      return false
    }
  }

  /** Records the human-confirmed binding; older execution_start approvals are revoked (superseded). */
  record(binding: ExecutionBinding, note: string): Approval {
    if (binding.assignments.length === 0) {
      throw new ForgeErrorImpl('CONFLICT', 'There are no active assignments to approve.', { workflowId: binding.workflowId })
    }
    const approval = recordConfirmedApproval(
      this.options,
      {
        workflowId: binding.workflowId,
        actionType: 'execution_start',
        requestedAction: `Start execution with ${binding.assignments.length} assigned task(s)`,
        reason: 'Explicit user confirmation of the exact plan and assignment set.',
        affectedFiles: [],
        impact: 'Authorizes these tasks to run with exactly these profile versions. Any assignment change requires a new confirmation.',
        actionPayloadHash: binding.hash,
        proposedPatchRef: binding.planArtifactId,
        expiresAt: null,
      },
      note
    )
    revokeApprovedApprovals(this.options, binding.workflowId, ['execution_start'], 'Superseded by a newer execution confirmation.', (other) => other.id === approval.id)
    return approval
  }

  revoke(workflowId: string, note: string): string[] {
    return revokeApprovedApprovals(this.options, workflowId, ['execution_start'], note)
  }
}
