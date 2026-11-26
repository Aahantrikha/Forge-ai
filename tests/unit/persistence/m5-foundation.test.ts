import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { ForgeDatabase } from '../../../electron/persistence/database'
import { EXECUTION_MIGRATIONS, INITIAL_MIGRATIONS, MIGRATIONS } from '../../../electron/persistence/schema'
import { createSqliteDatabase } from '../../../electron/persistence/sqlite'

describe('M5 foundation persistence', () => {
  it('preserves workflow/task rows and new status and lifecycle fields across reopen', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-m5-foundation-'))
    const first = createForgeContext(dir)
    const project = first.repositories.projects.upsert({ name: 'Demo', path: dir })
    const workflow = first.repositories.workflows.create({ projectId: project.id, objective: 'Test' })
    const task = first.repositories.tasks.create({
      workflowId: workflow.id,
      objective: 'Task',
      taskType: 'coding',
    })
    const checkpoint = first.repositories.checkpoints.create(workflow.id, 'before planning', {}, null)
    first.repositories.workflows.update(workflow.id, {
      status: 'paused',
      pausedAt: 123,
      pauseReason: 'awaiting plan',
      cancelRequestedAt: null,
    })
    first.repositories.tasks.update(task.id, {
      status: 'assigned',
      checkpointId: checkpoint.id,
      failureReason: 'previous attempt failed',
    })
    disposeForgeContext(first)

    const second = createForgeContext(dir)
    try {
      expect(second.repositories.workflows.getById(workflow.id)).toMatchObject({
        status: 'paused',
        pausedAt: 123,
        pauseReason: 'awaiting plan',
      })
      expect(second.repositories.tasks.getById(task.id)).toMatchObject({
        status: 'assigned',
        checkpointId: checkpoint.id,
        failureReason: 'previous attempt failed',
        worktreeId: null,
      })
    } finally {
      disposeForgeContext(second)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a populated v2 database without losing workflow, task, or child rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-m5-upgrade-'))
    const file = path.join(dir, 'forge.db')
    const legacy = createSqliteDatabase(file)
    legacy.pragma('foreign_keys = ON')
    for (const migration of [...INITIAL_MIGRATIONS, ...EXECUTION_MIGRATIONS]) {
      legacy.exec(migration.sql)
      legacy
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, 0)
    }
    legacy
      .prepare('INSERT INTO projects (id, name, path, last_opened_at, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0)')
      .run('p', 'Legacy', 'C:/repo/legacy')
    legacy
      .prepare('INSERT INTO workflows (id, project_id, objective, status, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)')
      .run('w', 'p', 'Legacy workflow', 'executing')
    legacy
      .prepare('INSERT INTO tasks (id, workflow_id, objective, task_type, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)')
      .run('t', 'w', 'Legacy task', 'coding', 'pending')
    legacy
      .prepare(`
        INSERT INTO worktrees (
          id, workflow_id, agent_id, task_id, source_repository, path, branch, base_commit,
          status, git_state, created_at, updated_at, removed_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'active', 'clean', 0, 0, NULL)
      `)
      .run('wt', 'w', 't', 'C:/repo/legacy', 'C:/repo/legacy-wt', 'forge/legacy', 'abc123')
    legacy.close()

    const upgraded = new ForgeDatabase(file)
    try {
      expect(upgraded.db.prepare('SELECT status FROM workflows WHERE id = ?').get('w')).toMatchObject({
        status: 'executing',
      })
      expect(upgraded.db.prepare('SELECT status, worktree_id FROM tasks WHERE id = ?').get('t')).toMatchObject({
        status: 'pending',
        worktree_id: null,
      })
      expect(upgraded.db.prepare('SELECT task_id FROM worktrees WHERE id = ?').get('wt')).toMatchObject({ task_id: 't' })
      const tasksSql = upgraded.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get() as {
        sql: string
      }
      const workflowsSql = upgraded.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workflows'")
        .get() as { sql: string }
      expect(tasksSql.sql).toContain('REFERENCES tasks(id)')
      expect(tasksSql.sql).toContain("'awaiting_approval'")
      expect(workflowsSql.sql).toContain("'paused'")
      expect(upgraded.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toMatchObject({ count: MIGRATIONS.length })
    } finally {
      upgraded.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
