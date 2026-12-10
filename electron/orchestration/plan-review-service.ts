import { createHash } from 'node:crypto'
import fs from 'node:fs'
import {
  PlanArtifactSchema,
  clampProfileBudgets,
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
import type { ForgeDatabase } from '../persistence/database'
import { HUMAN_ACTOR, recordConfirmedApproval, revokeApprovedApprovals } from './confirmed-approvals'
import { effectiveMaxAttempts } from './dispatch-ledger'
import type { ExecutionStartGate } from './execution-start-gate'
import { displayText, type HumanConfirmation } from './human-confirmation'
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
  database: ForgeDatabase
  repositories: Pick<Repositories, 'workflows' | 'tasks' | 'artifacts' | 'approvals' | 'taskAssignments' | 'events'>
  events: TypedEventBus
  /** Main-owned native confirmation; approval is recorded only on an explicit confirm. */
  confirmation: HumanConfirmation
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
  private executionGate: ExecutionStartGate | null = null

  constructor(private readonly options: PlanReviewServiceOptions) {
    this.now = options.now ?? Date.now
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_PLAN_APPROVAL_TTL_MS
  }

  /** Wired by the composition root (the execution gate depends on this service). */
  setExecutionGate(gate: ExecutionStartGate): void {
    this.executionGate = gate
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
      approval.decidedBy === HUMAN_ACTOR &&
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
      executionApproved: this.executionGate?.isApproved(workflowId) ?? false,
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
    const limits = new Map(this.repos.taskAssignments.listByWorkflow(workflowId, { activeOnly: true }).map((assignment) => [
      assignment.taskId,
      { budgets: clampProfileBudgets(assignment.profileSnapshot.profile.budgets) },
    ]))
    const tasks: WorkflowTaskView[] = this.repos.tasks.listByWorkflow(workflowId).map((task) => {
      const assignment = limits.get(task.id)
      return {
        ...task,
        maxAttempts: assignment ? effectiveMaxAttempts(task, assignment) : task.maxAttempts,
        title: byId.get(task.id)?.title ?? null,
        suggestedRole: byId.get(task.id)?.suggestedRole ?? null,
      }
    })
    return { workflow, tasks, planFingerprint: fingerprint, planningActive }
  }


  /** Throws unless the workflow awaits approval and `planFingerprintInput` is the CURRENT fingerprint. */
  private approvable(workflowId: string, planFingerprintInput: string): CurrentPlan {
    const current = this.loadCurrentPlan(workflowId)
    const { workflow, fingerprint } = current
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
    return current
  }

  /**
   * Explicit approval of the exact plan identified by `planFingerprint`.
   * The renderer can only ASK: main validates state + fingerprint, shows a
   * native confirmation (goal, task count, fingerprint prefix) and records the
   * approval (create + decide atomically) only on an explicit confirm.
   * Never changes workflow status and never starts anything.
   */
  async approve(workflowId: string, planFingerprintInput: string): Promise<ApprovePlanResult> {
    const shown = this.approvable(workflowId, planFingerprintInput)
    const existing = this.usableApproval(shown)
    if (existing) {
      return { approved: true, approvalId: existing.id, workflowId, planFingerprint: shown.fingerprint, workflowStatus: shown.workflow.status, executionStarted: false }
    }

    const taskCount = shown.plan.tasks.length
    const confirmed = await this.options.confirmation.confirm({
      kind: 'approve_plan',
      title: 'Approve plan',
      message: `Approve the plan for "${displayText(shown.plan.goal, 160)}"?`,
      detail: [
        `${taskCount} task${taskCount === 1 ? '' : 's'}`,
        `Plan fingerprint: ${shown.fingerprint}`,
        '',
        'This records your approval of exactly this plan. It does NOT start execution:',
        'starting requires a separate confirmation of the assigned agent profiles.',
      ].join('\n'),
      confirmLabel: 'Approve plan',
    })

    // Re-validate after the dialog: the plan or workflow may have changed meanwhile.
    const current = this.approvable(workflowId, planFingerprintInput)
    if (!confirmed) {
      return { approved: false, reason: 'user_declined', workflowId, planFingerprint: current.fingerprint, workflowStatus: current.workflow.status, executionStarted: false }
    }
    const again = this.usableApproval(current)
    if (again) {
      return { approved: true, approvalId: again.id, workflowId, planFingerprint: current.fingerprint, workflowStatus: current.workflow.status, executionStarted: false }
    }

    const { artifact, plan, fingerprint } = current
    const affectedFiles = [...new Set(plan.tasks.flatMap((task) => task.fileOwnership))].slice(0, MAX_AFFECTED_FILES)
    const approval = recordConfirmedApproval(
      { database: this.options.database, repositories: this.repos, events: this.options.events },
      {
        workflowId,
        actionType: 'plan',
        requestedAction: `Approve plan ${artifact.id} (${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'})`,
        reason: 'Explicit user approval of the exact plan shown for review, confirmed in a native dialog.',
        affectedFiles,
        impact: 'Records approval only. Execution is not started; it requires a separate explicit start.',
        actionPayloadHash: fingerprint,
        proposedPatchRef: artifact.id,
        expiresAt: this.now() + this.approvalTtlMs,
      },
      'Plan approved by user.',
      (decided) => [
        {
          workflowId,
          type: 'workflow:plan_approved',
          correlationId: decided.id,
          payload: { artifactId: artifact.id, decidedBy: HUMAN_ACTOR, approvalId: decided.id, planFingerprint: fingerprint },
        },
      ]
    )
    const after = this.requireWorkflow(workflowId)
    return { approved: true, approvalId: approval.id, workflowId, planFingerprint: fingerprint, workflowStatus: after.status, executionStarted: false }
  }

  /** Revokes every approved (unused) plan and execution_start approval of a workflow. Returns the revoked ids. */
  revokeApprovals(workflowId: string, note: string): string[] {
    return revokeApprovedApprovals(
      { database: this.options.database, repositories: this.repos, events: this.options.events },
      workflowId,
      ['plan', 'execution_start'],
      note
    )
  }
}
