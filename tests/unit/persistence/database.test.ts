import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { ForgeDatabase } from '../../../electron/persistence/database'
import { createSqliteDatabase } from '../../../electron/persistence/sqlite'
import { MIGRATIONS, TABLES } from '../../../electron/persistence/schema'
import { withTempContext } from '../../helpers'

describe('SQLite foundation', () => {
  it('adds submitted command provenance without guessing the request for old execution rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-submitted-command-'))
    const file = path.join(dir, 'forge.db')
    try {
      const legacy = createSqliteDatabase(file)
      try {
        legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)')
        for (const migration of MIGRATIONS.filter(item => item.version < 12)) {
          legacy.exec(migration.sql)
          legacy.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, 0)').run(migration.version, migration.name)
        }
        legacy.pragma('foreign_keys = OFF')
        legacy.prepare("INSERT INTO execution_records (id, workflow_id, kind, command, working_directory, status, timeout_ms, started_at) VALUES ('old', 'workflow', 'command', 'C:/node.exe check.cjs', 'C:/repo', 'completed', 1000, 0)").run()
      } finally {
        legacy.close()
      }

      const upgraded = new ForgeDatabase(file)
      try {
        expect(upgraded.db.prepare("SELECT command, submitted_command FROM execution_records WHERE id = 'old'").get()).toEqual({ command: 'C:/node.exe check.cjs', submitted_command: null })
        expect(upgraded.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 12').get()).toEqual({ n: 1 })
      } finally {
        upgraded.close()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('refuses to migrate a database from a newer release and releases its file handle', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-downgrade-'))
    const file = path.join(dir, 'forge.db')
    try {
      const newer = createSqliteDatabase(file)
      newer.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)')
      const next = Math.max(...MIGRATIONS.map(migration => migration.version)) + 1
      newer.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(next, 'future', 0)
      newer.close()
      const original = fs.readFileSync(file)
      expect(() => new ForgeDatabase(file)).toThrow('Open it with a newer version of Forge AI')
      expect(fs.readFileSync(file).equals(original)).toBe(true)
      expect(fs.readdirSync(dir)).toEqual(['forge.db'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates all domain tables and records the migration', () => {
    withTempContext(({ database }) => {
      const names = (
        database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
      ).map((row) => row.name)
      for (const table of TABLES) expect(names).toContain(table)
      const migrations = database.db.prepare('SELECT version, name FROM schema_migrations').all() as Array<{
        version: number
        name: string
      }>
      expect(migrations).toHaveLength(MIGRATIONS.length)
      expect(migrations[0]).toMatchObject({ version: 1, name: 'initial' })
      expect(migrations[1]).toMatchObject({ version: 2, name: 'execution-and-worktrees' })
      expect(migrations[2]).toMatchObject({ version: 3, name: 'orchestration-foundation' })
      expect(migrations[3]).toMatchObject({ version: 4, name: 'chat-history' })
    })
  })

  it('enables foreign keys and rejects orphaned workflows', () => {
    withTempContext(({ database }) => {
      expect(() =>
        database.db
          .prepare("INSERT INTO workflows (id, project_id, objective, status, created_at, updated_at) VALUES ('w', 'missing', 'x', 'planning', 0, 0)")
          .run()
      ).toThrow()
    })
  })

  it('rolls back a failing transaction', () => {
    withTempContext(({ database }) => {
      const project = database.db
        .prepare('INSERT INTO projects (id, name, path, last_opened_at, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0)')
      expect(() =>
        database.transaction(() => {
          project.run('p1', 'One', 'C:/repo/one')
          database.db.prepare('INSERT INTO projects (id, name, path, last_opened_at, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0)').run('p2', 'Two', 'C:/repo/one')
        })
      ).toThrow()
      const count = database.db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number }
      expect(count.count).toBe(0)
    })
  })

  it('normalizes deferred foreign-key errors raised by COMMIT and rolls the transaction back', () => {
    withTempContext(({ database }) => {
      database.db.exec(`
        CREATE TABLE transaction_parent_probe (id TEXT PRIMARY KEY);
        CREATE TABLE transaction_child_probe (
          parent_id TEXT REFERENCES transaction_parent_probe(id) DEFERRABLE INITIALLY DEFERRED
        );
      `)

      let caught: unknown
      try {
        database.transaction(() => {
          database.db.prepare('INSERT INTO transaction_child_probe (parent_id) VALUES (?)').run('missing-parent')
        })
      } catch (error) {
        caught = error
      }

      expect(caught).toMatchObject({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY', errcode: 787 })
      expect(database.db.inTransaction).toBe(false)
      expect(database.db.prepare('SELECT * FROM transaction_child_probe').all()).toEqual([])
    })
  })

  it('keeps an immediate outer transaction after a nested rollback', () => {
    withTempContext(({ database }) => {
      database.db.exec('CREATE TABLE transaction_probe (value TEXT NOT NULL)')
      const insert = database.db.prepare('INSERT INTO transaction_probe (value) VALUES (?)')
      expect(database.db.inTransaction).toBe(false)
      database.db.transaction(() => {
        expect(database.db.inTransaction).toBe(true)
        insert.run('outer-a')
        expect(() => database.db.transaction(() => {
          insert.run('inner')
          throw new Error('rollback inner')
        })()).toThrow('rollback inner')
        expect(database.db.inTransaction).toBe(true)
        insert.run('outer-b')
      }).immediate()
      expect(database.db.inTransaction).toBe(false)
      expect(database.db.prepare('SELECT value FROM transaction_probe ORDER BY rowid').all()).toEqual([
        { value: 'outer-a' },
        { value: 'outer-b' },
      ])
    })
  })

  it('does not reapply migrations when reopened', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-m1-reopen-'))
    const first = createForgeContext(dir)
    first.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
    disposeForgeContext(first)
    const second = createForgeContext(dir)
    try {
      expect(second.repositories.projects.list()).toHaveLength(1)
      expect(second.database.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toMatchObject({ count: MIGRATIONS.length })
    } finally {
      disposeForgeContext(second)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
