import {
  TaskSchema,
  canTransitionTaskStatus,
  newId,
  type CreateTaskInput,
  type ForgeEvent,
  type Task,
  type TaskStatus,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type { ForgeDatabase } from '../database'
import { EventRepository } from './event-repository'
import { now, parseJson, toJson } from './helpers'

interface TaskRow {
  id: string
  workflow_id: string
  parent_task_id: string | null
  objective: string
  description: string
  task_type: string
  status: TaskStatus
  dependencies: string
  expected_output: string
  acceptance_criteria: string
  file_ownership: string
  assigned_agent_id: string | null
  worktree_id: string | null
  checkpoint_id: string | null
  failure_reason: string | null
  priority: number
  max_attempts: number
  attempt_count: number
  execution_limits: string
  result_summary: string | null
  created_at: number
  updated_at: number
  started_at: number | null
  completed_at: number | null
}

function map(row: TaskRow): Task {
  return TaskSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    parentTaskId: row.parent_task_id,
    objective: row.objective,
    description: row.description,
    taskType: row.task_type,
    status: row.status,
    dependencies: parseJson<string[]>(row.dependencies, []),
    expectedOutput: row.expected_output,
    acceptanceCriteria: parseJson<string[]>(row.acceptance_criteria, []),
    fileOwnership: parseJson<string[]>(row.file_ownership, []),
    assignedAgentId: row.assigned_agent_id,
    worktreeId: row.worktree_id,
    checkpointId: row.checkpoint_id,
    failureReason: row.failure_reason,
    priority: row.priority,
    maxAttempts: row.max_attempts,
    attemptCount: row.attempt_count,
    executionLimits: parseJson(row.execution_limits, {}),
    resultSummary: row.result_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  })
}

export type TaskPatch = Partial<
  Pick<
    Task,
    | 'status'
    | 'assignedAgentId'
    | 'worktreeId'
    | 'checkpointId'
    | 'failureReason'
    | 'resultSummary'
    | 'attemptCount'
    | 'startedAt'
    | 'completedAt'
    | 'acceptanceCriteria'
    | 'fileOwnership'
  >
>

const TASK_PATCH_COLUMNS: Record<keyof TaskPatch, string> = {
  status: 'status',
  assignedAgentId: 'assigned_agent_id',
  worktreeId: 'worktree_id',
  checkpointId: 'checkpoint_id',
  failureReason: 'failure_reason',
  resultSummary: 'result_summary',
  attemptCount: 'attempt_count',
  startedAt: 'started_at',
  completedAt: 'completed_at',
  acceptanceCriteria: 'acceptance_criteria',
  fileOwnership: 'file_ownership',
}

/** Patch applied atomically with a guarded status transition. `null` clears a column. */
export type TaskTransitionPatch = Omit<TaskPatch, 'status'>

export interface TaskTransitionOptions {
  patch?: TaskTransitionPatch
  reason?: string
  actor?: string
  correlationId?: string
}

export interface TaskTransitionResult {
  task: Task
  from: TaskStatus
  to: TaskStatus
  /** Audit event persisted in the same transaction as the status write. */
  event: ForgeEvent
}

export class TaskRepository {
  constructor(private readonly store: ForgeDatabase) {}

  /**
   * Guarded compare-and-set status transition. Validates the edge against
   * TASK_STATUS_TRANSITIONS, writes only if the row is still in `from`, and
   * appends a `task:updated` audit event in the same transaction.
   * Throws CONFLICT for illegal edges or lost races, NOT_FOUND for unknown ids.
   */
  transitionStatus(id: string, from: TaskStatus, to: TaskStatus, options: TaskTransitionOptions = {}): TaskTransitionResult {
    if (!canTransitionTaskStatus(from, to)) {
      throw new ForgeErrorImpl('CONFLICT', `Illegal task transition ${from} -> ${to}.`, { taskId: id, from, to })
    }
    return this.store.transaction(() => {
      const entries = Object.entries(options.patch ?? {}).filter(
        ([key, value]) => value !== undefined && key !== 'status'
      ) as Array<[keyof TaskPatch, unknown]>
      const assignments = entries.map(([key]) => `${TASK_PATCH_COLUMNS[key]} = ?`)
      const values = entries.map(([key, value]) =>
        key === 'acceptanceCriteria' || key === 'fileOwnership' ? toJson(value) : value
      )
      const result = this.store.db
        .prepare(
          `UPDATE tasks SET status = ?${assignments.map((a) => `, ${a}`).join('')}, updated_at = ? WHERE id = ? AND status = ?`
        )
        .run(to, ...values, now(), id, from)
      if (result.changes === 0) {
        const current = this.getById(id)
        if (!current) throw new ForgeErrorImpl('NOT_FOUND', 'Task not found.', { taskId: id })
        throw new ForgeErrorImpl('CONFLICT', `Task is "${current.status}", expected "${from}".`, {
          taskId: id,
          expected: from,
          actual: current.status,
          to,
        })
      }
      const task = this.getById(id)!
      const event = new EventRepository(this.store).append({
        type: 'task:updated',
        workflowId: task.workflowId,
        taskId: id,
        correlationId: options.correlationId,
        payload: {
          taskId: id,
          status: to,
          from,
          ...(options.reason ? { reason: options.reason } : {}),
          ...(options.actor ? { actor: options.actor } : {}),
        },
      })
      return { task, from, to, event }
    })
  }

  getById(id: string): Task | null {
    const row = this.store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
    return row ? map(row) : null
  }

  listByWorkflow(workflowId: string): Task[] {
    return (
      this.store.db.prepare('SELECT * FROM tasks WHERE workflow_id = ? ORDER BY priority DESC, created_at ASC').all(workflowId) as TaskRow[]
    ).map(map)
  }

  list(): Task[] {
    return (this.store.db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all() as TaskRow[]).map(map)
  }

  create(input: CreateTaskInput): Task {
    const timestamp = now()
    const id = input.id ?? newId()
    const limits = {
      timeoutMs: input.executionLimits?.timeoutMs ?? 600_000,
      tokenBudget: input.executionLimits?.tokenBudget ?? 100_000,
      maxRetries: input.executionLimits?.maxRetries ?? 2,
      maxRecursionDepth: input.executionLimits?.maxRecursionDepth ?? 2,
    }
    this.store.db
      .prepare(`
        INSERT INTO tasks (
          id, workflow_id, parent_task_id, objective, description, task_type, status,
          dependencies, expected_output, acceptance_criteria, file_ownership,
          assigned_agent_id, worktree_id, checkpoint_id, failure_reason,
          priority, max_attempts, attempt_count, execution_limits,
          result_summary, created_at, updated_at, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, NULL, NULL)
      `)
      .run(
        id,
        input.workflowId,
        input.parentTaskId ?? null,
        input.objective,
        input.description ?? '',
        input.taskType,
        toJson(input.dependencies ?? []),
        input.expectedOutput ?? '',
        toJson(input.acceptanceCriteria ?? []),
        toJson(input.fileOwnership ?? []),
        input.worktreeId ?? null,
        input.checkpointId ?? null,
        input.failureReason ?? null,
        input.priority ?? 0,
        input.maxAttempts ?? 3,
        toJson(limits),
        timestamp,
        timestamp
      )
    return this.getById(id)!
  }

  update(id: string, patch: TaskPatch): Task | null {
    const columns = TASK_PATCH_COLUMNS
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof TaskPatch, unknown]>
    if (entries.length === 0) return this.getById(id)
    const assignments = entries.map(([key]) => `${columns[key]} = ?`)
    const values = entries.map(([key, value]) =>
      key === 'acceptanceCriteria' || key === 'fileOwnership' ? toJson(value) : value
    )
    this.store.db.prepare(`UPDATE tasks SET ${assignments.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now(), id)
    return this.getById(id)
  }

  delete(id: string): void {
    this.store.db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  }
}
