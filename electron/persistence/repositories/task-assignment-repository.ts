import {
  AgentProfileDefinitionSchema,
  AgentProfileSchema,
  AssignmentPolicySchema,
  TaskAssignmentSchema,
  canonicalJson,
  definitionOf,
  type AgentProfile,
  type AssignmentMode,
  type AssignmentPolicy,
  type AssignmentSource,
  type AssignmentStatus,
  type TaskAssignment,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type { ForgeDatabase } from '../database'
import { canonicalSha256 } from './agent-profile-repository'
import { now, parseJson, toJson } from './helpers'

interface AssignmentRow {
  id: string
  workflow_id: string
  task_id: string
  profile_id: string
  profile_version: number
  profile_snapshot: string
  snapshot_hash: string
  mode: AssignmentMode
  source: AssignmentSource
  actor: string
  rationale: string
  suggested_role: string | null
  status: AssignmentStatus
  status_reason: string | null
  superseded_by: string | null
  created_at: number
  superseded_at: number | null
}

interface PolicyRow {
  scope_key: string
  workflow_id: string | null
  mode: AssignmentMode
  allowed_profile_ids: string
  require_role_match: number
  max_auto_assignments_per_profile: number
  updated_at: number
}

/** Hash of the frozen profile snapshot (sha256 of its canonical JSON). */
export function hashProfileSnapshot(profile: AgentProfile): string {
  return canonicalSha256(profile)
}

/**
 * Fail-closed read. The snapshot must still hash to snapshot_hash and satisfy
 * the full profile definition rules. The hash is stored next to the data, so
 * this is a corruption / out-of-band-edit check, not tamper-proofing against
 * an attacker with full database write access (review N1).
 */
function map(row: AssignmentRow): TaskAssignment {
  const fail = (reason: string) =>
    new ForgeErrorImpl('INTERNAL', 'Task assignment snapshot failed integrity verification.', {
      assignmentId: row.id,
      reason,
    })
  let profile: AgentProfile
  try {
    profile = JSON.parse(row.profile_snapshot) as AgentProfile
    if (hashProfileSnapshot(profile) !== row.snapshot_hash) throw fail('hash_mismatch')
  } catch (error) {
    if (error instanceof ForgeErrorImpl) throw error
    throw fail('unparseable_snapshot')
  }
  const shape = AgentProfileSchema.safeParse(profile)
  if (!shape.success || !AgentProfileDefinitionSchema.safeParse(definitionOf(shape.data)).success) {
    throw fail('invalid_snapshot')
  }
  return TaskAssignmentSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    profileId: row.profile_id,
    profileVersion: row.profile_version,
    profileSnapshot: { profile, hash: row.snapshot_hash },
    mode: row.mode,
    source: row.source,
    actor: row.actor,
    rationale: row.rationale,
    suggestedRole: row.suggested_role,
    status: row.status,
    statusReason: row.status_reason,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    supersededAt: row.superseded_at,
  })
}

export interface InsertAssignmentInput {
  id: string
  workflowId: string
  taskId: string
  profile: AgentProfile
  mode: AssignmentMode
  source: AssignmentSource
  actor: string
  rationale: string
  suggestedRole: string | null
  createdAt?: number
}

function policyScope(workflowId: string | null): string {
  return workflowId === null ? 'global' : `workflow:${workflowId}`
}

/**
 * Append-only assignment history. Rows are never overwritten: an active row
 * may only be ended (superseded or revoked); SQL triggers enforce this.
 */
export class TaskAssignmentRepository {
  constructor(private readonly store: ForgeDatabase) {}

  getById(id: string): TaskAssignment | null {
    const row = this.store.db.prepare('SELECT * FROM task_assignments WHERE id = ?').get(id) as AssignmentRow | undefined
    return row ? map(row) : null
  }

  getActiveByTask(taskId: string): TaskAssignment | null {
    const row = this.store.db
      .prepare("SELECT * FROM task_assignments WHERE task_id = ? AND status = 'active'")
      .get(taskId) as AssignmentRow | undefined
    return row ? map(row) : null
  }

  /** Most recent assignment record for the task, whatever its status. */
  getLatestByTask(taskId: string): TaskAssignment | null {
    const row = this.store.db
      .prepare('SELECT * FROM task_assignments WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(taskId) as AssignmentRow | undefined
    return row ? map(row) : null
  }

  listByTask(taskId: string): TaskAssignment[] {
    return (
      this.store.db
        .prepare('SELECT * FROM task_assignments WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(taskId) as AssignmentRow[]
    ).map(map)
  }

  listByWorkflow(workflowId: string, options: { activeOnly?: boolean } = {}): TaskAssignment[] {
    const filter = options.activeOnly ? "AND status = 'active'" : ''
    return (
      this.store.db
        .prepare(`SELECT * FROM task_assignments WHERE workflow_id = ? ${filter} ORDER BY created_at ASC, rowid ASC`)
        .all(workflowId) as AssignmentRow[]
    ).map(map)
  }

  countActiveForProfile(workflowId: string, profileId: string, mode?: AssignmentMode): number {
    const row = (
      mode
        ? this.store.db
            .prepare(
              "SELECT COUNT(*) AS count FROM task_assignments WHERE workflow_id = ? AND profile_id = ? AND status = 'active' AND mode = ?"
            )
            .get(workflowId, profileId, mode)
        : this.store.db
            .prepare(
              "SELECT COUNT(*) AS count FROM task_assignments WHERE workflow_id = ? AND profile_id = ? AND status = 'active'"
            )
            .get(workflowId, profileId)
    ) as { count: number }
    return row.count
  }

  insert(input: InsertAssignmentInput): TaskAssignment {
    const snapshot = canonicalJson(input.profile)
    this.store.db
      .prepare(
        `INSERT INTO task_assignments (
           id, workflow_id, task_id, profile_id, profile_version, profile_snapshot, snapshot_hash,
           mode, source, actor, rationale, suggested_role, status, status_reason, superseded_by,
           created_at, superseded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, NULL)`
      )
      .run(
        input.id,
        input.workflowId,
        input.taskId,
        input.profile.id,
        input.profile.version,
        snapshot,
        hashProfileSnapshot(input.profile),
        input.mode,
        input.source,
        input.actor,
        input.rationale,
        input.suggestedRole,
        input.createdAt ?? now()
      )
    return this.getById(input.id)!
  }

  /** Ends an active assignment. Returns false if it was not active. */
  end(
    id: string,
    status: Exclude<AssignmentStatus, 'active'>,
    reason: string | null,
    supersededBy: string | null,
    at = now()
  ): boolean {
    const result = this.store.db
      .prepare(
        "UPDATE task_assignments SET status = ?, status_reason = ?, superseded_by = ?, superseded_at = ? WHERE id = ? AND status = 'active'"
      )
      .run(status, reason, supersededBy, at, id)
    return result.changes === 1
  }

  /** Policy for a workflow, or the global default when workflowId is null. */
  getPolicy(workflowId: string | null): AssignmentPolicy | null {
    const row = this.store.db
      .prepare('SELECT * FROM assignment_policies WHERE scope_key = ?')
      .get(policyScope(workflowId)) as PolicyRow | undefined
    if (!row) return null
    return AssignmentPolicySchema.parse({
      mode: row.mode,
      allowedProfileIds: parseJson<string[]>(row.allowed_profile_ids, []),
      requireRoleMatch: row.require_role_match === 1,
      maxAutoAssignmentsPerProfile: row.max_auto_assignments_per_profile,
    })
  }

  setPolicy(workflowId: string | null, policy: AssignmentPolicy): AssignmentPolicy {
    const parsed = AssignmentPolicySchema.parse(policy)
    this.store.db
      .prepare(
        `INSERT INTO assignment_policies (
           scope_key, workflow_id, mode, allowed_profile_ids, require_role_match,
           max_auto_assignments_per_profile, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           mode = excluded.mode,
           allowed_profile_ids = excluded.allowed_profile_ids,
           require_role_match = excluded.require_role_match,
           max_auto_assignments_per_profile = excluded.max_auto_assignments_per_profile,
           updated_at = excluded.updated_at`
      )
      .run(
        policyScope(workflowId),
        workflowId,
        parsed.mode,
        toJson([...new Set(parsed.allowedProfileIds)]),
        parsed.requireRoleMatch ? 1 : 0,
        parsed.maxAutoAssignmentsPerProfile,
        now()
      )
    return this.getPolicy(workflowId)!
  }

  deletePolicy(workflowId: string | null): void {
    this.store.db.prepare('DELETE FROM assignment_policies WHERE scope_key = ?').run(policyScope(workflowId))
  }
}
