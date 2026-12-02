import {
  WorkflowSchema,
  canTransitionWorkflowStatus,
  newId,
  type CreateWorkflowInput,
  type ForgeEvent,
  type Workflow,
  type WorkflowStatus,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type { ForgeDatabase } from '../database'
import { EventRepository } from './event-repository'
import { now, parseJson, toJson } from './helpers'

interface WorkflowRow {
  id: string
  project_id: string
  objective: string
  status: WorkflowStatus
  plan_artifact_id: string | null
  base_commit: string | null
  base_branch: string | null
  failure_reason: string | null
  cancel_requested_at: number | null
  paused_at: number | null
  pause_reason: string | null
  metadata: string | null
  created_at: number
  updated_at: number
  started_at: number | null
  completed_at: number | null
}

function map(row: WorkflowRow): Workflow {
  return WorkflowSchema.parse({
    id: row.id,
    projectId: row.project_id,
    objective: row.objective,
    status: row.status,
    planArtifactId: row.plan_artifact_id,
    baseCommit: row.base_commit,
    baseBranch: row.base_branch,
    failureReason: row.failure_reason,
    cancelRequestedAt: row.cancel_requested_at,
    pausedAt: row.paused_at,
    pauseReason: row.pause_reason,
    metadata: parseJson<Record<string, unknown> | null>(row.metadata, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  })
}

export type WorkflowPatch = Partial<
  Pick<
    Workflow,
    | 'status'
    | 'planArtifactId'
    | 'baseCommit'
    | 'baseBranch'
    | 'failureReason'
    | 'cancelRequestedAt'
    | 'pausedAt'
    | 'pauseReason'
    | 'metadata'
    | 'startedAt'
    | 'completedAt'
  >
>

const WORKFLOW_PATCH_COLUMNS: Record<keyof WorkflowPatch, string> = {
  status: 'status',
  planArtifactId: 'plan_artifact_id',
  baseCommit: 'base_commit',
  baseBranch: 'base_branch',
  failureReason: 'failure_reason',
  cancelRequestedAt: 'cancel_requested_at',
  pausedAt: 'paused_at',
  pauseReason: 'pause_reason',
  metadata: 'metadata',
  startedAt: 'started_at',
  completedAt: 'completed_at',
}

/** Patch applied atomically with a guarded status transition. `null` clears a column. */
export type WorkflowTransitionPatch = Omit<WorkflowPatch, 'status'>

export interface WorkflowTransitionOptions {
  patch?: WorkflowTransitionPatch
  reason?: string
  actor?: string
  correlationId?: string
}

export interface WorkflowTransitionResult {
  workflow: Workflow
  from: WorkflowStatus
  to: WorkflowStatus
  /** Audit event persisted in the same transaction as the status write. */
  event: ForgeEvent
}

export class WorkflowRepository {
  constructor(private readonly store: ForgeDatabase) {}

  /**
   * Guarded compare-and-set status transition. Validates the edge against
   * WORKFLOW_STATUS_TRANSITIONS, writes only if the row is still in `from`, and
   * appends a `workflow:updated` audit event in the same transaction.
   * Throws CONFLICT for illegal edges or lost races, NOT_FOUND for unknown ids.
   */
  transitionStatus(
    id: string,
    from: WorkflowStatus,
    to: WorkflowStatus,
    options: WorkflowTransitionOptions = {}
  ): WorkflowTransitionResult {
    if (!canTransitionWorkflowStatus(from, to)) {
      throw new ForgeErrorImpl('CONFLICT', `Illegal workflow transition ${from} -> ${to}.`, { workflowId: id, from, to })
    }
    return this.store.transaction(() => {
      const entries = Object.entries(options.patch ?? {}).filter(
        ([key, value]) => value !== undefined && key !== 'status'
      ) as Array<[keyof WorkflowPatch, unknown]>
      const assignments = entries.map(([key]) => `${WORKFLOW_PATCH_COLUMNS[key]} = ?`)
      const values = entries.map(([key, value]) => (key === 'metadata' ? toJson(value) : value))
      const result = this.store.db
        .prepare(
          `UPDATE workflows SET status = ?${assignments.map((a) => `, ${a}`).join('')}, updated_at = ? WHERE id = ? AND status = ?`
        )
        .run(to, ...values, now(), id, from)
      if (result.changes === 0) {
        const current = this.getById(id)
        if (!current) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId: id })
        throw new ForgeErrorImpl('CONFLICT', `Workflow is "${current.status}", expected "${from}".`, {
          workflowId: id,
          expected: from,
          actual: current.status,
          to,
        })
      }
      const event = new EventRepository(this.store).append({
        type: 'workflow:updated',
        workflowId: id,
        correlationId: options.correlationId,
        payload: {
          status: to,
          from,
          ...(options.reason ? { reason: options.reason } : {}),
          ...(options.actor ? { actor: options.actor } : {}),
        },
      })
      return { workflow: this.getById(id)!, from, to, event }
    })
  }

  getById(id: string): Workflow | null {
    const row = this.store.db.prepare('SELECT * FROM workflows WHERE id = ?').get(id) as WorkflowRow | undefined
    return row ? map(row) : null
  }

  listByProject(projectId: string): Workflow[] {
    const rows = this.store.db
      .prepare('SELECT * FROM workflows WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as WorkflowRow[]
    return rows.map(map)
  }

  list(): Workflow[] {
    return (this.store.db.prepare('SELECT * FROM workflows ORDER BY created_at DESC').all() as WorkflowRow[]).map(map)
  }

  create(input: CreateWorkflowInput): Workflow {
    const timestamp = now()
    const id = input.id ?? newId()
    this.store.db
      .prepare(`
        INSERT INTO workflows (
          id, project_id, objective, status, plan_artifact_id, base_commit, base_branch,
          failure_reason, cancel_requested_at, paused_at, pause_reason,
          metadata, created_at, updated_at, started_at, completed_at
        ) VALUES (?, ?, ?, 'planning', NULL, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL)
      `)
      .run(
        id,
        input.projectId,
        input.objective,
        input.baseCommit ?? null,
        input.baseBranch ?? null,
        toJson(input.metadata ?? null),
        timestamp,
        timestamp
      )
    return this.getById(id)!
  }

  update(id: string, patch: WorkflowPatch): Workflow | null {
    const columns = WORKFLOW_PATCH_COLUMNS
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof WorkflowPatch, unknown]>
    if (entries.length === 0) return this.getById(id)
    const assignments = entries.map(([key]) => `${columns[key]} = ?`)
    const values = entries.map(([key, value]) => (key === 'metadata' ? toJson(value) : value))
    this.store.db
      .prepare(`UPDATE workflows SET ${assignments.join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...values, now(), id)
    return this.getById(id)
  }

  /** Pins a legacy workflow's missing base exactly once; concurrent callers reuse the winner. */
  pinBaseCommitIfMissing(id: string, baseCommit: string): string {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseCommit)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Workflow base must be a full commit SHA.', { workflowId: id })
    }
    this.store.db
      .prepare('UPDATE workflows SET base_commit = ?, updated_at = ? WHERE id = ? AND base_commit IS NULL')
      .run(baseCommit, now(), id)
    const workflow = this.getById(id)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId: id })
    if (!workflow.baseCommit) throw new ForgeErrorImpl('CONFLICT', 'Workflow base could not be pinned.', { workflowId: id })
    return workflow.baseCommit
  }

  delete(id: string): void {
    this.store.db.prepare('DELETE FROM workflows WHERE id = ?').run(id)
  }
}
