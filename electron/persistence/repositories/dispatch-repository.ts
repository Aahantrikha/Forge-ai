import {
  DispatchAttemptSchema,
  canTransitionDispatchAttempt,
  dispatchIdempotencyKey,
  newId,
  type DispatchAttempt,
  type DispatchAttemptState,
  type DispatchFailureClass,
  type WorktreeDisposition,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type { ForgeDatabase } from '../database'
import { now } from './helpers'

interface DispatchAttemptRow {
  id: string
  workflow_id: string
  task_id: string
  attempt: number
  idempotency_key: string
  assignment_id: string
  profile_id: string
  profile_version: number
  worktree_id: string | null
  worktree_path: string | null
  state: DispatchAttemptState
  failure_class: DispatchFailureClass | null
  failure_reason: string | null
  result_summary: string | null
  lease_owner: string | null
  lease_expires_at: number | null
  heartbeat_at: number | null
  timeout_ms: number
  worktree_disposition: WorktreeDisposition | null
  max_attempts: number
  deadline_at: number | null
  retry_not_before: number | null
  created_at: number
  updated_at: number
  started_at: number | null
  finished_at: number | null
}

function map(row: DispatchAttemptRow): DispatchAttempt {
  return DispatchAttemptSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attempt: row.attempt,
    idempotencyKey: row.idempotency_key,
    assignmentId: row.assignment_id,
    profileId: row.profile_id,
    profileVersion: row.profile_version,
    worktreeId: row.worktree_id,
    worktreePath: row.worktree_path,
    state: row.state,
    failureClass: row.failure_class,
    failureReason: row.failure_reason,
    resultSummary: row.result_summary,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    timeoutMs: row.timeout_ms,
    worktreeDisposition: row.worktree_disposition,
    maxAttempts: row.max_attempts,
    deadlineAt: row.deadline_at,
    retryNotBefore: row.retry_not_before,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  })
}

const ACTIVE_SQL = "('claimed','provisioning','running')"

export interface InsertDispatchAttemptInput {
  workflowId: string
  taskId: string
  attempt: number
  assignmentId: string
  profileId: string
  profileVersion: number
  leaseOwner: string
  leaseExpiresAt: number
  timeoutMs: number
  maxAttempts: number
  /** Deadline covering claim + provisioning (reset when the attempt starts running). */
  deadlineAt: number
  at?: number
}

export type DispatchAttemptPatch = Partial<
  Pick<
    DispatchAttempt,
    | 'worktreeId'
    | 'worktreePath'
    | 'failureClass'
    | 'failureReason'
    | 'resultSummary'
    | 'leaseOwner'
    | 'leaseExpiresAt'
    | 'heartbeatAt'
    | 'deadlineAt'
    | 'retryNotBefore'
    | 'startedAt'
    | 'finishedAt'
  >
>

const PATCH_COLUMNS: Record<keyof DispatchAttemptPatch, string> = {
  worktreeId: 'worktree_id',
  worktreePath: 'worktree_path',
  failureClass: 'failure_class',
  failureReason: 'failure_reason',
  resultSummary: 'result_summary',
  leaseOwner: 'lease_owner',
  leaseExpiresAt: 'lease_expires_at',
  heartbeatAt: 'heartbeat_at',
  deadlineAt: 'deadline_at',
  retryNotBefore: 'retry_not_before',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
}

function patchSql(patch: DispatchAttemptPatch): { assignments: string; values: unknown[] } {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<
    [keyof DispatchAttemptPatch, unknown]
  >
  return {
    assignments: entries.map(([key]) => `, ${PATCH_COLUMNS[key]} = ?`).join(''),
    values: entries.map(([, value]) => value),
  }
}

/** Durable ledger of dispatch attempts. Contains no scheduling policy. */
export class DispatchRepository {
  constructor(private readonly store: ForgeDatabase) {}

  getById(id: string): DispatchAttempt | null {
    const row = this.store.db.prepare('SELECT * FROM dispatch_attempts WHERE id = ?').get(id) as
      | DispatchAttemptRow
      | undefined
    return row ? map(row) : null
  }

  getByIdempotencyKey(key: string): DispatchAttempt | null {
    const row = this.store.db.prepare('SELECT * FROM dispatch_attempts WHERE idempotency_key = ?').get(key) as
      | DispatchAttemptRow
      | undefined
    return row ? map(row) : null
  }

  listByTask(taskId: string): DispatchAttempt[] {
    return (
      this.store.db
        .prepare('SELECT * FROM dispatch_attempts WHERE task_id = ? ORDER BY attempt ASC')
        .all(taskId) as DispatchAttemptRow[]
    ).map(map)
  }

  latestForTask(taskId: string): DispatchAttempt | null {
    const row = this.store.db
      .prepare('SELECT * FROM dispatch_attempts WHERE task_id = ? ORDER BY attempt DESC LIMIT 1')
      .get(taskId) as DispatchAttemptRow | undefined
    return row ? map(row) : null
  }

  listByWorkflow(workflowId: string): DispatchAttempt[] {
    return (
      this.store.db
        .prepare('SELECT * FROM dispatch_attempts WHERE workflow_id = ? ORDER BY created_at ASC, attempt ASC')
        .all(workflowId) as DispatchAttemptRow[]
    ).map(map)
  }

  /** Attempts holding a concurrency slot, across all workflows. */
  listActive(): DispatchAttempt[] {
    return (
      this.store.db
        .prepare(`SELECT * FROM dispatch_attempts WHERE state IN ${ACTIVE_SQL} ORDER BY created_at ASC`)
        .all() as DispatchAttemptRow[]
    ).map(map)
  }

  activeForTask(taskId: string): DispatchAttempt | null {
    const row = this.store.db
      .prepare(`SELECT * FROM dispatch_attempts WHERE task_id = ? AND state IN ${ACTIVE_SQL}`)
      .get(taskId) as DispatchAttemptRow | undefined
    return row ? map(row) : null
  }

  /** Active attempts whose lease has expired (owner stopped heart-beating). */
  listExpiredLeases(at: number): DispatchAttempt[] {
    return (
      this.store.db
        .prepare(
          `SELECT * FROM dispatch_attempts WHERE state IN ${ACTIVE_SQL} AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY created_at ASC`
        )
        .all(at) as DispatchAttemptRow[]
    ).map(map)
  }

  /** Active attempts (claimed / provisioning / running) past their deadline. */
  listOverdue(at: number): DispatchAttempt[] {
    return (
      this.store.db
        .prepare(
          `SELECT * FROM dispatch_attempts WHERE state IN ${ACTIVE_SQL} AND deadline_at IS NOT NULL AND deadline_at <= ? ORDER BY created_at ASC`
        )
        .all(at) as DispatchAttemptRow[]
    ).map(map)
  }

  /** Records what happened to a (terminal) attempt's worktree. */
  setWorktreeDisposition(id: string, disposition: WorktreeDisposition, at: number = now()): void {
    this.store.db
      .prepare('UPDATE dispatch_attempts SET worktree_disposition = ?, updated_at = ? WHERE id = ?')
      .run(disposition, at, id)
  }

  /**
   * Re-classifies a TERMINAL attempt with a non-retryable failure discovered
   * after it settled (e.g. a security violation reported during teardown).
   * Clears any scheduled retry. Returns false if the attempt is still active.
   */
  reclassifyTerminal(id: string, failureClass: DispatchFailureClass, failureReason: string, at: number = now()): boolean {
    const result = this.store.db
      .prepare(
        `UPDATE dispatch_attempts SET failure_class = ?, failure_reason = ?, retry_not_before = NULL, updated_at = ? WHERE id = ? AND state NOT IN ${ACTIVE_SQL}`
      )
      .run(failureClass, failureReason, at, id)
    return result.changes > 0
  }

  /**
   * Inserts a new claimed attempt. Fails with SQLITE_CONSTRAINT if the
   * idempotency key exists or the task already has an active attempt; callers
   * (DispatchLedger) wrap this in a transaction and resolve idempotently.
   */
  insertClaimed(input: InsertDispatchAttemptInput): DispatchAttempt {
    const id = newId()
    const timestamp = input.at ?? now()
    this.store.db
      .prepare(`
        INSERT INTO dispatch_attempts (
          id, workflow_id, task_id, attempt, idempotency_key, assignment_id, profile_id, profile_version,
          worktree_id, worktree_path, state, failure_class, failure_reason, result_summary,
          lease_owner, lease_expires_at, heartbeat_at, timeout_ms, max_attempts, deadline_at, retry_not_before,
          created_at, updated_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'claimed', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL)
      `)
      .run(
        id,
        input.workflowId,
        input.taskId,
        input.attempt,
        dispatchIdempotencyKey(input.taskId, input.attempt),
        input.assignmentId,
        input.profileId,
        input.profileVersion,
        input.leaseOwner,
        input.leaseExpiresAt,
        timestamp,
        input.timeoutMs,
        input.maxAttempts,
        input.deadlineAt,
        timestamp,
        timestamp
      )
    return this.getById(id)!
  }

  /**
   * Compare-and-set state transition. Returns null if the attempt is no longer
   * in `from` (lost race); throws CONFLICT for illegal edges, NOT_FOUND for
   * unknown ids.
   */
  tryTransition(
    id: string,
    from: DispatchAttemptState,
    to: DispatchAttemptState,
    patch: DispatchAttemptPatch = {},
    at: number = now()
  ): DispatchAttempt | null {
    if (!canTransitionDispatchAttempt(from, to)) {
      throw new ForgeErrorImpl('CONFLICT', `Illegal dispatch attempt transition ${from} -> ${to}.`, {
        attemptId: id,
        from,
        to,
      })
    }
    const { assignments, values } = patchSql(patch)
    const result = this.store.db
      .prepare(`UPDATE dispatch_attempts SET state = ?${assignments}, updated_at = ? WHERE id = ? AND state = ?`)
      .run(to, ...values, at, id, from)
    if (result.changes === 0) {
      if (!this.getById(id)) throw new ForgeErrorImpl('NOT_FOUND', 'Dispatch attempt not found.', { attemptId: id })
      return null
    }
    return this.getById(id)
  }

  /** Like tryTransition but throws CONFLICT when the attempt moved on. */
  transition(
    id: string,
    from: DispatchAttemptState,
    to: DispatchAttemptState,
    patch: DispatchAttemptPatch = {},
    at: number = now()
  ): DispatchAttempt {
    const updated = this.tryTransition(id, from, to, patch, at)
    if (!updated) {
      const current = this.getById(id)
      throw new ForgeErrorImpl('CONFLICT', `Dispatch attempt is "${current?.state}", expected "${from}".`, {
        attemptId: id,
        expected: from,
        actual: current?.state,
        to,
      })
    }
    return updated
  }

  /** Non-status field update for an attempt that is still active. */
  updateActive(id: string, patch: DispatchAttemptPatch, at: number = now()): boolean {
    const { assignments, values } = patchSql(patch)
    if (assignments.length === 0) return false
    const result = this.store.db
      .prepare(`UPDATE dispatch_attempts SET updated_at = ?${assignments} WHERE id = ? AND state IN ${ACTIVE_SQL}`)
      .run(at, ...values, id)
    return result.changes > 0
  }

  /** Records retry backoff on a finished attempt. */
  setRetryNotBefore(id: string, retryNotBefore: number | null, at: number = now()): void {
    this.store.db
      .prepare('UPDATE dispatch_attempts SET retry_not_before = ?, updated_at = ? WHERE id = ?')
      .run(retryNotBefore, at, id)
  }

  /** Renews the lease if (and only if) `leaseOwner` still owns an active attempt. */
  heartbeat(id: string, leaseOwner: string, leaseExpiresAt: number, at: number = now()): boolean {
    const result = this.store.db
      .prepare(
        `UPDATE dispatch_attempts SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ? AND state IN ${ACTIVE_SQL}`
      )
      .run(at, leaseExpiresAt, at, id, leaseOwner)
    return result.changes > 0
  }

  /** Concurrency slots currently held per profile id. */
  countActiveByProfile(): Map<string, number> {
    const rows = this.store.db
      .prepare(`SELECT profile_id, COUNT(*) AS count FROM dispatch_attempts WHERE state IN ${ACTIVE_SQL} GROUP BY profile_id`)
      .all() as Array<{ profile_id: string; count: number }>
    return new Map(rows.map((row) => [row.profile_id, row.count]))
  }
}
