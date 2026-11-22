import { WorktreeSchema, newId, type Worktree, type WorktreeGitState, type WorktreeStatus } from '../../../src/shared/domain'
import type { ForgeDatabase } from '../database'
import { now } from './helpers'

interface WorktreeRow {
  id: string
  workflow_id: string | null
  agent_id: string | null
  task_id: string | null
  source_repository: string
  path: string
  branch: string
  base_commit: string
  status: WorktreeStatus
  git_state: WorktreeGitState
  created_at: number
  updated_at: number
  removed_at: number | null
}

function map(row: WorktreeRow): Worktree {
  return WorktreeSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    sourceRepository: row.source_repository,
    path: row.path,
    branch: row.branch,
    baseCommit: row.base_commit,
    status: row.status,
    gitState: row.git_state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    removedAt: row.removed_at,
  })
}

export interface CreateWorktreeRecordInput {
  id?: string
  workflowId?: string | null
  agentId?: string | null
  taskId?: string | null
  sourceRepository: string
  path: string
  branch: string
  baseCommit: string
}

export type WorktreePatch = Partial<Pick<Worktree, 'status' | 'gitState' | 'removedAt'>>

export class WorktreeRepository {
  constructor(private readonly store: ForgeDatabase) {}

  create(input: CreateWorktreeRecordInput): Worktree {
    const id = input.id ?? newId()
    const timestamp = now()
    this.store.db
      .prepare(`
        INSERT INTO worktrees (
          id, workflow_id, agent_id, task_id, source_repository, path, branch,
          base_commit, status, git_state, created_at, updated_at, removed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'clean', ?, ?, NULL)
      `)
      .run(
        id,
        input.workflowId ?? null,
        input.agentId ?? null,
        input.taskId ?? null,
        input.sourceRepository,
        input.path,
        input.branch,
        input.baseCommit,
        timestamp,
        timestamp
      )
    return this.getById(id)!
  }

  getById(id: string): Worktree | null {
    const row = this.store.db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id) as WorktreeRow | undefined
    return row ? map(row) : null
  }

  getByPath(worktreePath: string): Worktree | null {
    const row = this.store.db.prepare('SELECT * FROM worktrees WHERE path = ?').get(worktreePath) as WorktreeRow | undefined
    return row ? map(row) : null
  }

  getByBranch(branch: string): Worktree | null {
    const row = this.store.db.prepare('SELECT * FROM worktrees WHERE branch = ?').get(branch) as WorktreeRow | undefined
    return row ? map(row) : null
  }

  list(): Worktree[] {
    return (this.store.db.prepare('SELECT * FROM worktrees ORDER BY created_at DESC').all() as WorktreeRow[]).map(map)
  }

  listActive(): Worktree[] {
    return (
      this.store.db
        .prepare("SELECT * FROM worktrees WHERE status NOT IN ('removed','error') ORDER BY created_at DESC")
        .all() as WorktreeRow[]
    ).map(map)
  }

  update(id: string, patch: WorktreePatch): Worktree | null {
    const columns: Record<keyof WorktreePatch, string> = {
      status: 'status',
      gitState: 'git_state',
      removedAt: 'removed_at',
    }
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof WorktreePatch, unknown]>
    if (entries.length === 0) return this.getById(id)
    const assignments = entries.map(([key]) => `${columns[key]} = ?`)
    this.store.db
      .prepare(`UPDATE worktrees SET ${assignments.join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...entries.map(([, value]) => value), now(), id)
    return this.getById(id)
  }

  delete(id: string): void {
    this.store.db.prepare('DELETE FROM worktrees WHERE id = ?').run(id)
  }
}
