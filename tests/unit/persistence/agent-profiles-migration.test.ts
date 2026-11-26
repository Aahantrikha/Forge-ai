import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ForgeDatabase } from '../../../electron/persistence/database'
import {
  AGENT_PROFILES_MIGRATIONS,
  CHAT_HISTORY_MIGRATIONS,
  EXECUTION_MIGRATIONS,
  INITIAL_MIGRATIONS,
  MIGRATIONS,
  ORCHESTRATION_MIGRATIONS,
} from '../../../electron/persistence/schema'
import { createSqliteDatabase } from '../../../electron/persistence/sqlite'

const NEW_TABLES = ['agent_profiles', 'agent_profile_versions', 'task_assignments', 'assignment_policies']

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function objectNames(db: ForgeDatabase, type: 'table' | 'index' | 'trigger'): string[] {
  return (db.db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type) as Array<{ name: string }>).map(
    (row) => row.name
  )
}

describe('migration 005 agent-profiles', () => {
  it('is version 5 named agent-profiles', () => {
    expect(AGENT_PROFILES_MIGRATIONS).toEqual([expect.objectContaining({ version: 5, name: 'agent-profiles' })])
  })

  it('applies on a fresh database with tables, the partial unique index and guard triggers', () => {
    const dir = tempDir('forge-d1-fresh-')
    const db = new ForgeDatabase(path.join(dir, 'forge.db'))
    try {
      for (const table of NEW_TABLES) expect(objectNames(db, 'table')).toContain(table)
      const index = db.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'ux_task_assignments_one_active'")
        .get() as { sql: string }
      expect(index.sql).toMatch(/UNIQUE INDEX/)
      expect(index.sql).toMatch(/WHERE status = 'active'/)
      expect(objectNames(db, 'trigger')).toEqual(
        expect.arrayContaining([
          'trg_agent_profile_versions_immutable',
          'trg_agent_profiles_head_monotonic',
          'trg_agent_profiles_built_in_fixed',
          'trg_task_assignments_immutable',
          'trg_task_assignments_no_delete',
        ])
      )
      const assignmentsSql = (
        db.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_assignments'").get() as {
          sql: string
        }
      ).sql
      expect(assignmentsSql).toContain('REFERENCES workflows(id) ON DELETE RESTRICT')
      expect(assignmentsSql).toContain('REFERENCES tasks(id) ON DELETE RESTRICT')
      expect(assignmentsSql).not.toMatch(/CASCADE/)
      expect(db.db.prepare('SELECT name FROM schema_migrations WHERE version = 5').get()).toEqual({ name: 'agent-profiles' })
      expect(db.db.pragma('foreign_keys', { simple: true })).toBe(1)
    } finally {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a populated database already at 004 without touching existing rows', () => {
    const dir = tempDir('forge-d1-upgrade-')
    const file = path.join(dir, 'forge.db')
    const legacy = createSqliteDatabase(file)
    legacy.pragma('foreign_keys = OFF')
    for (const migration of [
      ...INITIAL_MIGRATIONS,
      ...EXECUTION_MIGRATIONS,
      ...ORCHESTRATION_MIGRATIONS,
      ...CHAT_HISTORY_MIGRATIONS,
    ]) {
      legacy.exec(migration.sql)
      legacy
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, 0)
    }
    legacy.pragma('foreign_keys = ON')
    legacy
      .prepare('INSERT INTO projects (id, name, path, last_opened_at, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0)')
      .run('p', 'Legacy', 'C:/repo/legacy')
    legacy
      .prepare('INSERT INTO workflows (id, project_id, objective, status, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)')
      .run('w', 'p', 'Legacy workflow', 'executing')
    legacy
      .prepare('INSERT INTO tasks (id, workflow_id, objective, task_type, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)')
      .run('t', 'w', 'Legacy task', 'coding', 'pending')
    expect((legacy.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(4)
    legacy.close()

    const upgraded = new ForgeDatabase(file)
    try {
      for (const table of NEW_TABLES) expect(objectNames(upgraded, 'table')).toContain(table)
      expect(upgraded.db.prepare('SELECT status FROM tasks WHERE id = ?').get('t')).toEqual({ status: 'pending' })
      expect(upgraded.db.prepare('SELECT status FROM workflows WHERE id = ?').get('w')).toEqual({ status: 'executing' })
      expect(upgraded.db.prepare('SELECT COUNT(*) AS count FROM task_assignments').get()).toEqual({ count: 0 })
      // Upgrades all the way to the latest migration (005 and any later ones).
      expect((upgraded.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(
        Math.max(...MIGRATIONS.map((migration) => migration.version))
      )
      expect(
        (upgraded.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 5').get() as { n: number }).n
      ).toBe(1)
      expect(upgraded.db.pragma('foreign_key_check')).toEqual([])
    } finally {
      upgraded.close()
    }

    // Re-opening does not re-apply 005.
    const reopened = new ForgeDatabase(file)
    try {
      expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 5').get()).toEqual({
        count: 1,
      })
    } finally {
      reopened.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects mismatched mode/source pairs and an active row with an end timestamp', () => {
    const dir = tempDir('forge-d1-checks-')
    const db = new ForgeDatabase(path.join(dir, 'forge.db'))
    try {
      db.db.exec(`
        INSERT INTO projects (id, name, path, last_opened_at, created_at, updated_at) VALUES ('p', 'P', 'C:/p', 0, 0, 0);
        INSERT INTO workflows (id, project_id, objective, status, created_at, updated_at) VALUES ('w', 'p', 'o', 'executing', 0, 0);
        INSERT INTO tasks (id, workflow_id, objective, task_type, status, created_at, updated_at) VALUES ('t', 'w', 'o', 'coding', 'pending', 0, 0);
        INSERT INTO agent_profiles (id, head_version, status, built_in, created_at, updated_at) VALUES ('prof', 1, 'active', 0, 0, 0);
        INSERT INTO agent_profile_versions (profile_id, version, name, role, definition, definition_hash, created_at)
          VALUES ('prof', 1, 'n', 'backend', '{}', '${'a'.repeat(64)}', 0);
      `)
      const insert = db.db.prepare(`
        INSERT INTO task_assignments (id, workflow_id, task_id, profile_id, profile_version, profile_snapshot, snapshot_hash,
          mode, source, actor, rationale, suggested_role, status, created_at, superseded_at)
        VALUES (?, 'w', 't', 'prof', ?, '{}', '${'b'.repeat(64)}', ?, ?, 'user', '', NULL, ?, 0, ?)
      `)
      expect(() => insert.run('x1', 1, 'manual', 'policy', 'active', null)).toThrow(/CHECK/)
      expect(() => insert.run('x2', 1, 'automatic', 'user', 'active', null)).toThrow(/CHECK/)
      expect(() => insert.run('x3', 1, 'manual', 'user', 'active', 5)).toThrow(/CHECK/)
      expect(() => insert.run('x4', 2, 'manual', 'user', 'active', null)).toThrow(/FOREIGN KEY/)
      insert.run('ok', 1, 'manual', 'user', 'active', null)
      expect(() => db.db.prepare("DELETE FROM agent_profile_versions WHERE profile_id = 'prof'").run()).toThrow(/FOREIGN KEY/)
      expect(() =>
        db.db.prepare("INSERT INTO assignment_policies VALUES ('workflow:other', 'w', 'manual', '[]', 1, 1, 0)").run()
      ).toThrow(/CHECK/)
    } finally {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
