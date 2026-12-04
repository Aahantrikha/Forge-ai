import {
  IntegrationConflictSchema,
  IntegrationRunSchema,
  MergeApprovalSchema,
  newId,
  type FileOverlap,
  type IntegrationConflict,
  type IntegrationRun,
  type IntegrationRunStatus,
  type MergeApproval,
  type MergeApprovalStatus,
  type MergeBinding,
  type MergeMode,
  type MergedTask,
} from '../../../src/shared/domain'
import type { ForgeDatabase } from '../database'
import { now, parseJson, toJson } from './helpers'

interface RunRow {
  id: string
  workflow_id: string
  base_commit: string
  branch: string | null
  worktree_id: string | null
  worktree_path: string | null
  head_commit: string | null
  diff_hash: string | null
  diff_artifact_id: string | null
  merge_order_json: string
  merged_tasks_json: string
  overlaps_json: string
  verification_run_id: string | null
  status: IntegrationRunStatus
  failure_reason: string | null
  created_at: number
  finished_at: number | null
}

interface ConflictRow {
  id: string
  integration_run_id: string
  workflow_id: string
  task_ids_json: string
  files_json: string
  created_at: number
}

interface MergeApprovalRow {
  id: string
  workflow_id: string
  integration_run_id: string
  approval_id: string
  binding_json: string
  binding_hash: string
  status: MergeApprovalStatus
  requested_by: string
  decided_by: string | null
  stale_reason: string | null
  merge_commit_sha: string | null
  merge_mode: MergeMode | null
  merge_worktree_path: string | null
  created_at: number
  decided_at: number | null
  executed_at: number | null
}

function mapRun(row: RunRow): IntegrationRun {
  return IntegrationRunSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    baseCommit: row.base_commit,
    branch: row.branch,
    worktreeId: row.worktree_id,
    worktreePath: row.worktree_path,
    headCommit: row.head_commit,
    diffHash: row.diff_hash,
    diffArtifactId: row.diff_artifact_id,
    mergeOrder: parseJson(row.merge_order_json, []),
    mergedTasks: parseJson(row.merged_tasks_json, []),
    overlaps: parseJson(row.overlaps_json, []),
    verificationRunId: row.verification_run_id,
    status: row.status,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  })
}

function mapConflict(row: ConflictRow): IntegrationConflict {
  return IntegrationConflictSchema.parse({
    id: row.id,
    integrationRunId: row.integration_run_id,
    workflowId: row.workflow_id,
    taskIds: parseJson(row.task_ids_json, []),
    files: parseJson(row.files_json, []),
    createdAt: row.created_at,
  })
}

function mapMergeApproval(row: MergeApprovalRow): MergeApproval {
  return MergeApprovalSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    integrationRunId: row.integration_run_id,
    approvalId: row.approval_id,
    binding: parseJson(row.binding_json, {}),
    bindingHash: row.binding_hash,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    staleReason: row.stale_reason,
    mergeCommitSha: row.merge_commit_sha,
    mergeMode: row.merge_mode,
    mergeWorktreePath: row.merge_worktree_path,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    executedAt: row.executed_at,
  })
}

export type IntegrationRunPatch = Partial<
  Pick<
    IntegrationRun,
    | 'branch'
    | 'worktreeId'
    | 'worktreePath'
    | 'headCommit'
    | 'diffHash'
    | 'diffArtifactId'
    | 'mergeOrder'
    | 'mergedTasks'
    | 'overlaps'
    | 'verificationRunId'
    | 'status'
    | 'failureReason'
    | 'finishedAt'
  >
>

const RUN_PATCH_COLUMNS: Record<keyof IntegrationRunPatch, string> = {
  branch: 'branch',
  worktreeId: 'worktree_id',
  worktreePath: 'worktree_path',
  headCommit: 'head_commit',
  diffHash: 'diff_hash',
  diffArtifactId: 'diff_artifact_id',
  mergeOrder: 'merge_order_json',
  mergedTasks: 'merged_tasks_json',
  overlaps: 'overlaps_json',
  verificationRunId: 'verification_run_id',
  status: 'status',
  failureReason: 'failure_reason',
  finishedAt: 'finished_at',
}
const JSON_COLUMNS = new Set<keyof IntegrationRunPatch>(['mergeOrder', 'mergedTasks', 'overlaps'])

export interface InsertMergeApprovalInput {
  workflowId: string
  integrationRunId: string
  approvalId: string
  binding: MergeBinding
  bindingHash: string
  requestedBy: string
}

/** Durable audit of integration runs, recorded conflicts and merge approvals. */
export class IntegrationRepository {
  constructor(private readonly store: ForgeDatabase) {}

  startRun(input: { workflowId: string; baseCommit: string; mergeOrder: string[]; overlaps: FileOverlap[] }): IntegrationRun {
    const id = newId()
    this.store.db
      .prepare(`
        INSERT INTO integration_runs (id, workflow_id, base_commit, merge_order_json, merged_tasks_json, overlaps_json, status, created_at)
        VALUES (?, ?, ?, ?, '[]', ?, 'running', ?)
      `)
      .run(id, input.workflowId, input.baseCommit, toJson(input.mergeOrder), toJson(input.overlaps), now())
    return this.getRun(id)!
  }

  updateRun(id: string, patch: IntegrationRunPatch): IntegrationRun {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof IntegrationRunPatch, unknown]>
    if (entries.length > 0) {
      const assignments = entries.map(([key]) => `${RUN_PATCH_COLUMNS[key]} = ?`).join(', ')
      const values = entries.map(([key, value]) => (JSON_COLUMNS.has(key) ? toJson(value) : value))
      this.store.db.prepare(`UPDATE integration_runs SET ${assignments} WHERE id = ?`).run(...values, id)
    }
    return this.getRun(id)!
  }

  appendMergedTask(id: string, merged: MergedTask): IntegrationRun {
    const run = this.getRun(id)!
    return this.updateRun(id, { mergedTasks: [...run.mergedTasks, merged] })
  }

  getRun(id: string): IntegrationRun | null {
    const row = this.store.db.prepare('SELECT * FROM integration_runs WHERE id = ?').get(id) as RunRow | undefined
    return row ? mapRun(row) : null
  }

  listRuns(workflowId: string): IntegrationRun[] {
    return (
      this.store.db
        .prepare('SELECT * FROM integration_runs WHERE workflow_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(workflowId) as RunRow[]
    ).map(mapRun)
  }

  latestRun(workflowId: string): IntegrationRun | null {
    const row = this.store.db
      .prepare('SELECT * FROM integration_runs WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(workflowId) as RunRow | undefined
    return row ? mapRun(row) : null
  }

  addConflict(input: { integrationRunId: string; workflowId: string; taskIds: string[]; files: string[] }): IntegrationConflict {
    const id = newId()
    this.store.db
      .prepare('INSERT INTO integration_conflicts (id, integration_run_id, workflow_id, task_ids_json, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.integrationRunId, input.workflowId, toJson(input.taskIds), toJson(input.files), now())
    return mapConflict(this.store.db.prepare('SELECT * FROM integration_conflicts WHERE id = ?').get(id) as ConflictRow)
  }

  listConflicts(workflowId: string): IntegrationConflict[] {
    return (
      this.store.db
        .prepare('SELECT * FROM integration_conflicts WHERE workflow_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(workflowId) as ConflictRow[]
    ).map(mapConflict)
  }

  // -- merge approvals -------------------------------------------------------

  insertMergeApproval(input: InsertMergeApprovalInput): MergeApproval {
    const id = newId()
    this.store.db
      .prepare(`
        INSERT INTO merge_approvals (id, workflow_id, integration_run_id, approval_id, binding_json, binding_hash, status, requested_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `)
      .run(id, input.workflowId, input.integrationRunId, input.approvalId, toJson(input.binding), input.bindingHash, input.requestedBy, now())
    return this.getMergeApproval(id)!
  }

  getMergeApproval(id: string): MergeApproval | null {
    const row = this.store.db.prepare('SELECT * FROM merge_approvals WHERE id = ?').get(id) as MergeApprovalRow | undefined
    return row ? mapMergeApproval(row) : null
  }

  listMergeApprovals(workflowId: string): MergeApproval[] {
    return (
      this.store.db
        .prepare('SELECT * FROM merge_approvals WHERE workflow_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(workflowId) as MergeApprovalRow[]
    ).map(mapMergeApproval)
  }

  recordMergeIntent(approvalId: string, intent: { commitSha: string; mode: MergeMode; worktreePath: string | null }): void {
    this.store.db
      .prepare('INSERT INTO merge_execution_intents (merge_approval_id, commit_sha, mode, worktree_path) VALUES (?, ?, ?, ?)')
      .run(approvalId, intent.commitSha, intent.mode, intent.worktreePath)
  }

  getMergeIntent(approvalId: string): { commitSha: string; mode: MergeMode; worktreePath: string | null } | null {
    return (this.store.db.prepare(
      'SELECT commit_sha AS commitSha, mode, worktree_path AS worktreePath FROM merge_execution_intents WHERE merge_approval_id = ?'
    ).get(approvalId) as { commitSha: string; mode: MergeMode; worktreePath: string | null } | undefined) ?? null
  }

  listUnconfirmedMergeApprovals(): MergeApproval[] {
    return (this.store.db.prepare(
      "SELECT * FROM merge_approvals WHERE status = 'consumed' AND executed_at IS NULL ORDER BY created_at ASC, rowid ASC"
    ).all() as MergeApprovalRow[]).map(mapMergeApproval)
  }

  /** Compare-and-set status change. Returns null when the row was not in `from`. */
  transitionMergeApproval(
    id: string,
    from: MergeApprovalStatus | readonly MergeApprovalStatus[],
    to: MergeApprovalStatus,
    patch: { decidedBy?: string; staleReason?: string; mergeCommitSha?: string; mergeMode?: MergeMode; mergeWorktreePath?: string | null } = {}
  ): MergeApproval | null {
    const fromList = Array.isArray(from) ? [...from] : [from as MergeApprovalStatus]
    const at = now()
    const placeholders = fromList.map(() => '?').join(', ')
    const result = this.store.db
      .prepare(`
        UPDATE merge_approvals SET
          status = ?,
          decided_by = COALESCE(?, decided_by),
          decided_at = CASE WHEN ? IS NOT NULL THEN ? ELSE decided_at END,
          stale_reason = COALESCE(?, stale_reason),
          merge_commit_sha = COALESCE(?, merge_commit_sha),
          merge_mode = COALESCE(?, merge_mode),
          merge_worktree_path = COALESCE(?, merge_worktree_path),
          executed_at = CASE WHEN ? IS NOT NULL THEN ? ELSE executed_at END
        WHERE id = ? AND status IN (${placeholders})
      `)
      .run(
        to,
        patch.decidedBy ?? null,
        patch.decidedBy ?? null,
        at,
        patch.staleReason ?? null,
        patch.mergeCommitSha ?? null,
        patch.mergeMode ?? null,
        patch.mergeWorktreePath ?? null,
        patch.mergeCommitSha ?? null,
        at,
        id,
        ...fromList
      )
    return result.changes > 0 ? this.getMergeApproval(id) : null
  }
}
