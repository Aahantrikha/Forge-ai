import {
  ASSIGNMENT_LIMITS,
  ASSIGNMENT_SOURCE_FOR_MODE,
  AgentRoleSchema,
  AssignmentPolicySchema,
  DEFAULT_ASSIGNMENT_POLICY,
  clampProfileBudgets,
  newId,
  type AgentProfile,
  type AssignmentCandidate,
  type AssignmentEvent,
  type AssignmentEventListener,
  type AssignmentLookup,
  type AssignmentMode,
  type AssignmentPolicy,
  type AutoAssignResult,
  type PlanArtifact,
  type Task,
  type TaskAssignment,
  type TaskStatus,
  type UnassignedTask,
  type Workflow,
  type WorkflowStatus,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { computeEffectivePermissions } from './effective-permissions'
import type { ForgeDatabase } from '../../persistence/database'
import type { Repositories, TaskAssignmentRepository } from '../../persistence/repositories'
import {
  DeterministicAssignmentRanker,
  eligibleProfilesForPolicy,
  narrowPolicy,
  type AssignmentRanker,
  type PolicyNarrowing,
} from './assignment-policy'

/** Task statuses that accept (re)assignment or revocation. */
export const ASSIGNABLE_TASK_STATUSES: readonly TaskStatus[] = ['pending', 'ready']
/** Workflow statuses in which assignments may change. */
export const ASSIGNABLE_WORKFLOW_STATUSES: readonly WorkflowStatus[] = ['awaiting_approval', 'executing', 'paused']

/**
 * Resolves the planner's advisory role for a task. The result is recorded on
 * the assignment for audit only; it never selects a profile by itself.
 */
export type SuggestedRoleResolver = (task: Task) => string | null

export interface PlanArtifactLoader {
  load(artifactId: string): PlanArtifact
}

/** Reads suggestedRole from the workflow's accepted plan artifact. */
export function createPlanSuggestedRoleResolver(
  repositories: Pick<Repositories, 'workflows'>,
  planArtifacts: PlanArtifactLoader
): SuggestedRoleResolver {
  return (task) => {
    const workflow = repositories.workflows.getById(task.workflowId)
    if (!workflow?.planArtifactId) return null
    try {
      const proposed = planArtifacts.load(workflow.planArtifactId).tasks.find((candidate) => candidate.id === task.id)
      const role = AgentRoleSchema.safeParse(proposed?.suggestedRole)
      return role.success ? role.data : null
    } catch {
      return null
    }
  }
}

export interface AssignmentServiceOptions {
  database: ForgeDatabase
  repositories: Pick<Repositories, 'tasks' | 'workflows' | 'agentProfiles' | 'taskAssignments'>
  suggestedRoles?: SuggestedRoleResolver
  ranker?: AssignmentRanker
  onEvent?: AssignmentEventListener
  now?: () => number
}

export interface AssignOptions {
  /** Pin a specific immutable version; defaults to the profile's head. */
  version?: number
  rationale?: string
}

interface AssignRequest {
  taskId: string
  profileId: string
  version?: number
  mode: AssignmentMode
  actor: string
  rationale: string
}

function normalizeActor(actor: unknown): string {
  if (typeof actor !== 'string' || actor.trim().length === 0 || actor.length > ASSIGNMENT_LIMITS.actorMax) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Assignment actor is invalid.')
  }
  return actor.trim()
}

function boundedText(value: unknown, max: number, field: string): string {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > max) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', `Assignment ${field} is invalid.`, { max })
  }
  return value
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', `${field} is invalid.`)
  }
  return value
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Main-process assignment service. Binds tasks to immutable profile-version
 * snapshots in three modes:
 *  - manual: the user picks a profile;
 *  - assisted: deterministic ranked suggestions, applied only when the user
 *    accepts one (source 'ai_suggestion_accepted');
 *  - automatic: assigns unassigned tasks strictly within a user-defined
 *    policy, never replacing an existing assignment, and records why.
 * Re-assignment supersedes the previous row; history is never overwritten.
 */
export class AssignmentService {
  private readonly now: () => number
  private readonly ranker: AssignmentRanker
  private readonly suggestedRoles: SuggestedRoleResolver

  constructor(private readonly options: AssignmentServiceOptions) {
    this.now = options.now ?? Date.now
    this.ranker = options.ranker ?? new DeterministicAssignmentRanker()
    this.suggestedRoles = options.suggestedRoles ?? (() => null)
  }

  private get repos() {
    return this.options.repositories
  }

  assignManual(taskId: string, profileId: string, actor = 'user', options: AssignOptions = {}): TaskAssignment {
    return this.commit({
      taskId: requireId(taskId, 'Task id'),
      profileId: requireId(profileId, 'Profile id'),
      version: options.version,
      mode: 'manual',
      actor: normalizeActor(actor),
      rationale: boundedText(options.rationale, ASSIGNMENT_LIMITS.userRationaleMax, 'rationale') || 'Assigned manually by user.',
    })
  }

  /** Ranked, explainable candidates. Read-only: never creates an assignment. */
  suggest(taskId: string, options: { limit?: number } = {}): AssignmentCandidate[] {
    const task = this.requireTask(requireId(taskId, 'Task id'))
    const profiles = this.repos.agentProfiles.list()
    const ranked = this.ranker.rank({
      task,
      suggestedRole: this.suggestedRoles(task),
      profiles,
      activeAssignments: this.activeCounts(task.workflowId, profiles),
    })
    // A ranker may reorder but never invent profiles or versions.
    const known = new Map(profiles.map((profile) => [profile.id, profile]))
    const seen = new Set<string>()
    const validated = ranked.filter((candidate) => {
      const profile = known.get(candidate.profileId)
      if (!profile || profile.version !== candidate.version || seen.has(candidate.profileId)) return false
      if (computeEffectivePermissions(profile, task).writableScopeConflict) return false
      seen.add(candidate.profileId)
      return true
    })
    const limit = options.limit === undefined ? validated.length : Math.max(0, Math.trunc(options.limit))
    return validated.slice(0, limit)
  }

  /**
   * The user accepts a suggestion. The profile must be one the current
   * suggestion set offers for this task (any active profile), at the version
   * that was suggested when given. Accepting is an explicit user action, so
   * it is not gated by the workflow policy's mode or allow-list (review N3).
   */
  acceptSuggestion(
    taskId: string,
    profileId: string,
    actor = 'user',
    options: { version?: number } = {}
  ): TaskAssignment {
    const candidates = this.suggest(taskId)
    const candidate = candidates.find((entry) => entry.profileId === profileId)
    if (!candidate) {
      throw new ForgeErrorImpl('CONFLICT', 'Profile is not an available suggestion for this task.', { taskId, profileId })
    }
    if (options.version !== undefined && options.version !== candidate.version) {
      throw new ForgeErrorImpl('CONFLICT', 'Suggested profile version is stale; refresh suggestions.', {
        taskId,
        profileId,
        suggestedVersion: options.version,
        currentVersion: candidate.version,
      })
    }
    return this.commit({
      taskId,
      profileId,
      version: candidate.version,
      mode: 'assisted',
      actor: normalizeActor(actor),
      rationale: truncate(
        `User accepted suggestion (score ${candidate.score}): ${candidate.reasons.join(' ')}`,
        ASSIGNMENT_LIMITS.rationaleMax
      ),
    })
  }

  /**
   * Assigns tasks with no active assignment strictly within the STORED user
   * policy (workflow policy, else global policy, else the manual-only
   * default). Policy changes go through setPolicy (persisted and audited).
   * The optional `narrowing` can only restrict the stored policy (see
   * narrowPolicy); it can never widen it. Never replaces an active
   * assignment and never re-fills a task whose last assignment was revoked.
   */
  autoAssign(workflowId: string, narrowing?: PolicyNarrowing): AutoAssignResult {
    const id = requireId(workflowId, 'Workflow id')
    const parsedNarrowing = narrowing === undefined ? undefined : AssignmentPolicySchema.partial().strict().safeParse(narrowing)
    if (parsedNarrowing && !parsedNarrowing.success) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Assignment policy narrowing is invalid.')
    }
    const stored = this.resolveStoredPolicy(id)
    const effective = narrowPolicy(stored.policy, parsedNarrowing?.data)
    const policyDescription = [
      `Automatic assignment within the stored ${stored.scope} policy${parsedNarrowing ? ' (narrowed by caller)' : ''}:`,
      `mode ${effective.mode}; allowedProfileIds [${effective.allowedProfileIds.join(', ')}];`,
      `requireRoleMatch ${effective.requireRoleMatch}; cap ${effective.maxAutoAssignmentsPerProfile}/profile.`,
    ].join(' ')
    const result: AutoAssignResult = { workflowId: id, assigned: [], skipped: [], unassigned: [] }
    const events: AssignmentEvent[] = []

    this.options.database.transaction(() => {
      const workflow = this.requireWorkflow(id)
      this.assertWorkflowAssignable(workflow)
      const allowedProfiles = new Map<string, AgentProfile | null>(
        [...new Set(effective.allowedProfileIds)].map((profileId) => [
          profileId,
          this.repos.agentProfiles.getById(profileId),
        ])
      )
      const automaticCounts = new Map<string, number>()
      for (const profileId of allowedProfiles.keys()) {
        automaticCounts.set(profileId, this.repos.taskAssignments.countActiveForProfile(id, profileId, 'automatic'))
      }

      for (const task of this.repos.tasks.listByWorkflow(id)) {
        const active = this.repos.taskAssignments.getActiveByTask(task.id)
        if (active) {
          result.skipped.push({
            taskId: task.id,
            reasons: [
              `Task already has an active ${active.mode} assignment (${active.profileId} v${active.profileVersion}); automatic assignment never replaces it.`,
            ],
          })
          continue
        }
        const blocked = this.taskBlockers(task)
        const latest = this.repos.taskAssignments.getLatestByTask(task.id)
        if (latest?.status === 'revoked') {
          blocked.push('The previous assignment was revoked; a manual decision is required.')
        }
        if (blocked.length > 0) {
          result.unassigned.push({ taskId: task.id, reasons: blocked })
          continue
        }

        const suggestedRole = this.suggestedRoles(task)
        const evaluation = eligibleProfilesForPolicy({
          policy: effective,
          suggestedRole,
          allowedProfiles,
          automaticCounts,
        })
        const compatibleProfiles = evaluation.eligible.filter(
          (profile) => computeEffectivePermissions(profile, task).writableScopeConflict === null
        )
        if (compatibleProfiles.length === 0) {
          const scopeReasons = evaluation.eligible
            .map((profile) => {
              const conflict = computeEffectivePermissions(profile, task).writableScopeConflict
              return conflict ? `Profile "${profile.name}" writable scope does not overlap task ownership: ${conflict}.` : null
            })
            .filter((reason): reason is string => reason !== null)
          result.unassigned.push(this.unassigned(task.id, [...evaluation.reasons, ...scopeReasons]))
          continue
        }
        const ranked = this.ranker
          .rank({
            task,
            suggestedRole,
            profiles: compatibleProfiles,
            activeAssignments: this.activeCounts(id, compatibleProfiles),
          })
          .filter((candidate) =>
            compatibleProfiles.some(
              (profile) => profile.id === candidate.profileId && profile.version === candidate.version
            )
          )
        const choice = ranked[0]
        if (!choice) {
          result.unassigned.push(this.unassigned(task.id, ['Ranker returned no eligible candidate.']))
          continue
        }
        // The policy description (with the full allow-list) is always kept
        // whole; only the ranking explanation may be truncated.
        const explanation = [`Selected "${choice.name}" v${choice.version} with score ${choice.score}.`, ...choice.reasons].join(' ')
        const rationale = `${policyDescription} ${truncate(
          explanation,
          Math.max(1, ASSIGNMENT_LIMITS.rationaleMax - policyDescription.length - 1)
        )}`
        const outcome = this.commitInTransaction({
          taskId: task.id,
          profileId: choice.profileId,
          version: choice.version,
          mode: 'automatic',
          actor: 'policy',
          rationale,
        })
        automaticCounts.set(choice.profileId, (automaticCounts.get(choice.profileId) ?? 0) + 1)
        result.assigned.push(outcome.assignment)
        if (outcome.event) events.push(outcome.event)
      }
    })

    for (const event of events) this.options.onEvent?.(event)
    return result
  }

  getActiveAssignment(taskId: string): TaskAssignment | null {
    return this.repos.taskAssignments.getActiveByTask(taskId)
  }

  listAssignments(workflowId: string, options: { activeOnly?: boolean } = {}): TaskAssignment[] {
    return this.repos.taskAssignments.listByWorkflow(workflowId, options)
  }

  /** Full, append-only history for one task (oldest first). */
  getHistory(taskId: string): TaskAssignment[] {
    return this.repos.taskAssignments.listByTask(taskId)
  }

  revoke(taskId: string, reason: string, actor = 'user'): TaskAssignment {
    const id = requireId(taskId, 'Task id')
    const why = boundedText(reason, ASSIGNMENT_LIMITS.reasonMax, 'reason').trim()
    if (!why) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'A revocation reason is required.')
    const who = normalizeActor(actor)
    const revoked = this.options.database.transaction(() => {
      const task = this.requireTask(id)
      this.assertTaskAssignable(task)
      this.assertWorkflowAssignable(this.requireWorkflow(task.workflowId))
      const active = this.repos.taskAssignments.getActiveByTask(id)
      if (!active) throw new ForgeErrorImpl('NOT_FOUND', 'Task has no active assignment.', { taskId: id })
      this.repos.taskAssignments.end(active.id, 'revoked', truncate(`${who}: ${why}`, ASSIGNMENT_LIMITS.reasonMax), null, this.now())
      return this.repos.taskAssignments.getById(active.id)!
    })
    this.options.onEvent?.({
      type: 'assignment:revoked',
      workflowId: revoked.workflowId,
      taskId: revoked.taskId,
      assignmentId: revoked.id,
      reason: revoked.statusReason ?? why,
    })
    return revoked
  }

  /** Stored workflow policy, else global policy, else manual-only default. */
  getEffectivePolicy(workflowId: string | null): AssignmentPolicy {
    return this.resolveStoredPolicy(workflowId).policy
  }

  /** Persists a user policy and emits a `policy:updated` audit event. */
  setPolicy(workflowId: string | null, policy: unknown, actor = 'user'): AssignmentPolicy {
    const parsed = AssignmentPolicySchema.safeParse(policy)
    if (!parsed.success) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Assignment policy is invalid.')
    const who = normalizeActor(actor)
    if (workflowId !== null) this.requireWorkflow(workflowId)
    const stored = this.repos.taskAssignments.setPolicy(workflowId, parsed.data)
    this.options.onEvent?.({
      type: 'policy:updated',
      workflowId,
      actor: who,
      policy: { ...stored, allowedProfileIds: [...stored.allowedProfileIds] },
    })
    return stored
  }

  private resolveStoredPolicy(workflowId: string | null): {
    policy: AssignmentPolicy
    scope: 'workflow' | 'global' | 'default'
  } {
    const workflowPolicy = workflowId === null ? null : this.repos.taskAssignments.getPolicy(workflowId)
    if (workflowPolicy) return { policy: workflowPolicy, scope: 'workflow' }
    const globalPolicy = this.repos.taskAssignments.getPolicy(null)
    if (globalPolicy) return { policy: globalPolicy, scope: 'global' }
    return { policy: DEFAULT_ASSIGNMENT_POLICY, scope: 'default' }
  }

  private commit(request: AssignRequest): TaskAssignment {
    const outcome = this.options.database.transaction(() => this.commitInTransaction(request))
    if (outcome.event) this.options.onEvent?.(outcome.event)
    return outcome.assignment
  }

  /** Must run inside a database transaction. */
  private commitInTransaction(request: AssignRequest): { assignment: TaskAssignment; event: AssignmentEvent | null } {
    const task = this.requireTask(request.taskId)
    this.assertTaskAssignable(task)
    this.assertWorkflowAssignable(this.requireWorkflow(task.workflowId))

    const profile =
      request.version === undefined
        ? this.repos.agentProfiles.getById(request.profileId)
        : this.repos.agentProfiles.getVersion(request.profileId, request.version)
    if (!profile) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Agent profile (version) does not exist.', {
        profileId: request.profileId,
        version: request.version,
      })
    }
    if (profile.status !== 'active') {
      throw new ForgeErrorImpl('CONFLICT', 'Archived profiles cannot be assigned.', { profileId: profile.id })
    }
    const scopeConflict = computeEffectivePermissions(profile, task).writableScopeConflict
    if (scopeConflict) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Profile writable scope does not overlap task file ownership.', {
        taskId: task.id,
        profileId: profile.id,
        scopeConflict,
      })
    }

    const active = this.repos.taskAssignments.getActiveByTask(task.id)
    if (
      active &&
      active.profileId === profile.id &&
      active.profileVersion === profile.version &&
      active.mode === request.mode
    ) {
      // Review N2: an identical re-assignment is refused explicitly rather
      // than silently dropping the new actor/rationale. To change the
      // rationale, revoke and assign again.
      throw new ForgeErrorImpl('CONFLICT', 'Task already has this exact active assignment.', {
        taskId: task.id,
        assignmentId: active.id,
        profileId: profile.id,
        profileVersion: profile.version,
        mode: request.mode,
      })
    }

    const assignmentId = newId()
    const timestamp = this.now()
    if (active) {
      const ended = this.repos.taskAssignments.end(
        active.id,
        'superseded',
        truncate(`Superseded by ${request.mode} assignment from ${request.actor}.`, ASSIGNMENT_LIMITS.reasonMax),
        assignmentId,
        timestamp
      )
      if (!ended) throw new ForgeErrorImpl('CONFLICT', 'Active assignment changed concurrently.', { taskId: task.id })
    }
    const assignment = this.repos.taskAssignments.insert({
      id: assignmentId,
      workflowId: task.workflowId,
      taskId: task.id,
      profile,
      mode: request.mode,
      source: ASSIGNMENT_SOURCE_FOR_MODE[request.mode],
      actor: request.actor,
      rationale: request.rationale,
      suggestedRole: this.suggestedRoles(task),
      createdAt: timestamp,
    })
    return {
      assignment,
      event: {
        type: 'assignment:created',
        workflowId: assignment.workflowId,
        taskId: assignment.taskId,
        assignmentId: assignment.id,
        profileId: assignment.profileId,
        profileVersion: assignment.profileVersion,
        mode: assignment.mode,
        source: assignment.source,
        snapshotHash: assignment.profileSnapshot.hash,
        supersededAssignmentId: active?.id ?? null,
      },
    }
  }

  private activeCounts(workflowId: string, profiles: readonly AgentProfile[]): Map<string, number> {
    return new Map(
      profiles.map((profile) => [profile.id, this.repos.taskAssignments.countActiveForProfile(workflowId, profile.id)])
    )
  }

  private unassigned(taskId: string, reasons: string[]): UnassignedTask {
    return { taskId, reasons: reasons.length > 0 ? reasons : ['No eligible profile.'] }
  }

  private requireTask(taskId: string): Task {
    const task = this.repos.tasks.getById(taskId)
    if (!task) throw new ForgeErrorImpl('NOT_FOUND', 'Task does not exist.', { taskId })
    return task
  }

  private requireWorkflow(workflowId: string): Workflow {
    const workflow = this.repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId })
    return workflow
  }

  private taskBlockers(task: Task): string[] {
    const reasons: string[] = []
    if (!ASSIGNABLE_TASK_STATUSES.includes(task.status)) {
      reasons.push(`Task status "${task.status}" does not accept assignment.`)
    }
    if (task.assignedAgentId) reasons.push('Task is already bound to a running agent instance.')
    return reasons
  }

  private assertTaskAssignable(task: Task): void {
    const blockers = this.taskBlockers(task)
    if (blockers.length > 0) {
      throw new ForgeErrorImpl('CONFLICT', blockers[0], { taskId: task.id, status: task.status })
    }
  }

  private assertWorkflowAssignable(workflow: Workflow): void {
    if (!ASSIGNABLE_WORKFLOW_STATUSES.includes(workflow.status)) {
      throw new ForgeErrorImpl('CONFLICT', `Assignments cannot change while the workflow is "${workflow.status}".`, {
        workflowId: workflow.id,
        status: workflow.status,
      })
    }
  }
}

/**
 * Adapter for the dispatcher. Values come only from the frozen snapshot, and
 * budgets are re-clamped to the hard ceilings as defense in depth.
 */
export function createAssignmentLookup(assignments: Pick<TaskAssignmentRepository, 'getActiveByTask'>): AssignmentLookup {
  return {
    getActiveAssignment(taskId: string) {
      const active = assignments.getActiveByTask(taskId)
      if (!active) return null
      const snapshot = active.profileSnapshot.profile
      return {
        assignmentId: active.id,
        profileId: active.profileId,
        profileVersion: active.profileVersion,
        maxConcurrentInstances: snapshot.maxConcurrentInstances,
        budgets: clampProfileBudgets(snapshot.budgets),
      }
    },
  }
}

export type { AssignmentLookup }
