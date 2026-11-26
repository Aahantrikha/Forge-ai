import { createHash } from 'node:crypto'
import fs from 'node:fs'
import {
  PlanArtifactSchema,
  type Approval,
  type ApprovePlanResult,
  type Artifact,
  type ExecutionLimits,
  type PlanApprovalView,
  type PlanArtifact,
  type PlanDependencyEdge,
  type PlanReadModel,
  type PlanTaskOwnership,
  type PlanTaskView,
  type Task,
  type TaskAssignment,
  type Workflow,
  type WorkflowDetail,
  type WorkflowTaskView,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { Repositories } from '../persistence/repositories'
import type { ApprovalService } from '../security/approval-service'
import { planFingerprint } from './plan-materialization-service'
import { validatePlanArtifact } from './plan-validator'
import type { PlanApprovalGate } from './ports'

/** A plan approval stays usable for this long unless execution starts first. */
export const DEFAULT_PLAN_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000
const MAX_AFFECTED_FILES = 200
const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['completed', 'cancelled'])

export interface CurrentPlan {
  workflow: Workflow
  artifact: Artifact
  plan: PlanArtifact
  fingerprint: string
}

export interface PlanReviewServiceOptions {
  repositories: Pick<Repositories, 'workflows' | 'tasks' | 'artifacts' | 'approvals' | 'taskAssignments'>
  events: TypedEventBus
  approvals: Pick<ApprovalService, 'decide'>
  approvalTtlMs?: number
  now?: () => number
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function ownershipOf(assignment: TaskAssignment): PlanTaskOwnership {
  const profile = assignment.profileSnapshot.profile
  return {
    taskId: assignment.taskId,
    assignmentId: assignment.id,
    profileId: assignment.profileId,
    profileName: profile.name,
    profileRole: profile.role,
    profileVersion: assignment.profileVersion,
    mode: assignment.mode,
    source: assignment.source,
    createdAt: assignment.createdAt,
  }
}

const DEFAULT_LIMITS: ExecutionLimits = { timeoutMs: 600_000, tokenBudget: 100_000, maxRetries: 2, maxRecursionDepth: 2 }

/**
 * Plan inspection and explicit, fingerprint-bound plan approval.
 *
 * - The plan is always read from the persisted artifact and integrity-checked
 *   against the checksum recorded at materialization.
 * - Approval is an `approvals` row (actionType 'plan') whose action hash is
 *   the plan fingerprint, decided by 'user'. It never changes workflow status.
 * - Implements E1's PlanApprovalGate: true only for an approved, unexpired,
 *   un-revoked approval whose hash equals the CURRENT plan fingerprint.
 */
export class PlanReviewService implements PlanApprovalGate {
  private readonly now: () => number
  private readonly approvalTtlMs: number

  constructor(private readonly options: PlanReviewServiceOptions) {
    this.now = options.now ?? Date.now
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_PLAN_APPROVAL_TTL_MS
  }

  private get repos() {
    return this.options.repositories
  }

  requireWorkflow(workflowId: string): Workflow {
    const workflow = this.repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId })
    return workflow
  }

  /** Loads the persisted plan; throws unless it is intact and belongs to the workflow. */
  loadCurrentPlan(workflowId: string): CurrentPlan {
    const workflow = this.requireWorkflow(workflowId)
    if (!workflow.planArtifactId) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow has no plan yet.', { workflowId })
    const artifact = this.repos.artifacts.getById(workflow.planArtifactId)
    if (!artifact || artifact.kind !== 'plan' || artifact.workflowId !== workflow.id || !artifact.checksum) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow plan artifact is missing or invalid.', { workflowId })
    }
    let content: string
    try {
      content = fs.readFileSync(artifact.filePath, 'utf8')
    } catch {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow plan artifact cannot be read.', { workflowId })
    }
    if (sha256(content) !== artifact.checksum) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow plan artifact failed its integrity check.', { workflowId })
    }
    let plan: PlanArtifact
    try {
      plan = PlanArtifactSchema.parse(JSON.parse(content) as unknown)
    } catch {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow plan artifact is malformed.', { workflowId })
    }
    const validation = validatePlanArtifact(plan)
    if (!validation.valid || plan.workflowId !== workflow.id) {
      throw new ForgeErrorImpl('CONFLICT', 'Workflow plan artifact is not a valid plan for this workflow.', { workflowId })
    }
    return { workflow, artifact, plan, fingerprint: planFingerprint(plan) }
  }

  currentFingerprint(workflowId: string): string | null {
    try {
      return this.loadCurrentPlan(workflowId).fingerprint
    } catch {
      return null
    }
  }

  private isUsable(approval: Approval, current: CurrentPlan): boolean {
    return (
      approval.actionType === 'plan' &&
      approval.status === 'approved' &&
      approval.actionPayloadHash === current.fingerprint &&
      approval.proposedPatchRef === current.artifact.id &&
      approval.decidedBy !== null &&
      (approval.expiresAt === null || approval.expiresAt > this.now())
    )
  }

  private usableApproval(current: CurrentPlan): Approval | null {
    return this.repos.approvals.listByWorkflow(current.workflow.id).find((approval) => this.isUsable(approval, current)) ?? null
  }

  /** PlanApprovalGate. Fails closed on any error. */
  isApproved(workflowId: string): boolean {
    try {
      return this.usableApproval(this.loadCurrentPlan(workflowId)) !== null
    } catch {
      return false
    }
  }

  getPlan(workflowId: string): PlanReadModel {
    const current = this.loadCurrentPlan(workflowId)
    const { workflow, plan, artifact, fingerprint } = current
    const tasks: PlanTaskView[] = plan.tasks.map((proposed) => {
      const row = this.repos.tasks.getById(proposed.id)
      const persisted = row && row.workflowId === workflow.id ? row : null
      const active = this.repos.taskAssignments.getActiveByTask(proposed.id)
      return {
        id: proposed.id,
        title: proposed.title,
        objective: proposed.objective,
        description: proposed.description,
        taskType: proposed.taskType,
        dependencies: [...proposed.dependencies],
        suggestedRole: proposed.suggestedRole,
        acceptanceCriteria: [...proposed.acceptanceCriteria],
        fileOwnership: [...proposed.fileOwnership],
        scope: [...proposed.fileOwnership],
        expectedOutput: proposed.expectedOutput,
        priority: proposed.priority,
        proposedExecutionLimits: proposed.executionLimits ? { ...proposed.executionLimits } : null,
        executionLimits: persisted ? { ...persisted.executionLimits } : { ...DEFAULT_LIMITS, ...(proposed.executionLimits ?? {}) },
        status: persisted?.status ?? null,
        proposedOwnership: active && active.workflowId === workflow.id ? ownershipOf(active) : null,
      }
    })
    const dependencyEdges: PlanDependencyEdge[] = plan.tasks.flatMap((proposed) =>
      proposed.dependencies.map((dependency) => ({ from: dependency, to: proposed.id }))
    )
    const assignments = tasks.flatMap((task) => (task.proposedOwnership ? [task.proposedOwnership] : []))
    const unassignedTaskIds = tasks
      .filter((task) => !task.proposedOwnership && !(task.status && TERMINAL_TASK_STATUSES.has(task.status)))
      .map((task) => task.id)
    const approvalView = this.approvalView(current)
    return {
      workflow,
      planArtifactId: artifact.id,
      planFingerprint: fingerprint,
      version: plan.version,
      goal: plan.goal,
      createdAt: plan.createdAt,
      tasks,
      dependencyEdges,
      assignments,
      unassignedTaskIds,
      approval: approvalView,
      approved: approvalView?.current ?? false,
      dispatchEnabled: false,
    }
  }

  private approvalView(current: CurrentPlan): PlanApprovalView | null {
    const plans = this.repos.approvals.listByWorkflow(current.workflow.id).filter((approval) => approval.actionType === 'plan')
    const usable = plans.find((approval) => this.isUsable(approval, current))
    const latest = usable ?? plans[0]
    if (!latest) return null
    return {
      approvalId: latest.id,
      status: latest.status,
      planFingerprint: latest.actionPayloadHash,
      decidedBy: latest.decidedBy,
      decidedAt: latest.decidedAt,
      expiresAt: latest.expiresAt,
      current: usable !== undefined,
    }
  }

  /** Workflow + tasks with the advisory suggested role and title from the plan artifact. */
  getWorkflowDetail(workflowId: string, planningActive: boolean): WorkflowDetail {
    const workflow = this.requireWorkflow(workflowId)
    let plan: PlanArtifact | null = null
    let fingerprint: string | null = null
    if (workflow.planArtifactId) {
      try {
        const current = this.loadCurrentPlan(workflowId)
        plan = current.plan
        fingerprint = current.fingerprint
      } catch {
        plan = null
      }
    }
    const byId = new Map((plan?.tasks ?? []).map((task) => [task.id, task]))
    const tasks: WorkflowTaskView[] = this.repos.tasks.listByWorkflow(workflowId).map((task) => ({
      ...task,
      title: byId.get(task.id)?.title ?? null,
      suggestedRole: byId.get(task.id)?.suggestedRole ?? null,
    }))
    return { workflow, tasks, planFingerprint: fingerprint, planningActive }
  }

  /**
   * Explicit user approval of the exact plan identified by `planFingerprint`.
   * Never changes workflow status and never starts anything.
   */
  approve(workflowId: string, planFingerprintInput: string, actor = 'user'): ApprovePlanResult {
    const current = this.loadCurrentPlan(workflowId)
    const { workflow, artifact, plan, fingerprint } = current
    if (workflow.status !== 'awaiting_approval' || workflow.cancelRequestedAt) {
      throw new ForgeErrorImpl('CONFLICT', `A plan can only be approved while the workflow awaits approval (it is "${workflow.status}").`, {
        workflowId,
        status: workflow.status,
      })
    }
    if (planFingerprintInput !== fingerprint) {
      throw new ForgeErrorImpl('CONFLICT', 'The plan changed since it was shown; reload it before approving.', {
        workflowId,
        reason: 'stale_fingerprint',
      })
    }
    const existing = this.usableApproval(current)
    if (existing) {
      return { approvalId: existing.id, workflowId, planFingerprint: fingerprint, workflowStatus: workflow.status, executionStarted: false }
    }

    const affectedFiles = [...new Set(plan.tasks.flatMap((task) => task.fileOwnership))].slice(0, MAX_AFFECTED_FILES)
    const pending = this.repos.approvals.create({
      workflowId,
      actionType: 'plan',
      requestedAction: `Approve plan ${artifact.id} (${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'})`,
      reason: 'Explicit user approval of the exact plan shown for review.',
      affectedFiles,
      impact: 'Records approval only. Execution is not started; it requires a separate explicit start.',
      actionPayloadHash: fingerprint,
      proposedPatchRef: artifact.id,
      requestedBy: actor,
      expiresAt: this.now() + this.approvalTtlMs,
    })
    const decided = this.options.approvals.decide(pending.id, 'approved', actor, 'Plan approved by user.', fingerprint)
    if (!decided || decided.status !== 'approved') {
      throw new ForgeErrorImpl('INTERNAL', 'Plan approval could not be recorded.', { workflowId })
    }
    this.options.events.emitTyped({
      workflowId,
      type: 'workflow:plan_approved',
      correlationId: decided.id,
      payload: { artifactId: artifact.id, decidedBy: actor, approvalId: decided.id, planFingerprint: fingerprint },
    })
    const after = this.requireWorkflow(workflowId)
    return { approvalId: decided.id, workflowId, planFingerprint: fingerprint, workflowStatus: after.status, executionStarted: false }
  }

  /** Revokes every approved (unused) plan approval of a workflow. Returns the revoked ids. */
  revokeApprovals(workflowId: string, note: string): string[] {
    const revoked: string[] = []
    for (const approval of this.repos.approvals.listByWorkflow(workflowId)) {
      if (approval.actionType !== 'plan' || approval.status !== 'approved') continue
      const result = this.repos.approvals.revoke(approval.id, approval.actionPayloadHash, note)
      if (result?.status !== 'cancelled') continue
      revoked.push(approval.id)
      this.options.events.emit({
        workflowId,
        type: 'approval:completed',
        correlationId: approval.id,
        payload: { approvalId: approval.id, actionType: 'plan', status: 'cancelled', hash: approval.actionPayloadHash, decisionNote: note },
      })
    }
    return revoked
  }
}
