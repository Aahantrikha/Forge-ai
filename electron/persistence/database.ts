import fs from 'node:fs'
import path from 'node:path'
import type { SqliteDatabase } from './sqlite'
import { MIGRATIONS } from './schema'
import { createSqliteDatabase } from './sqlite'

export class ForgeDatabase {
  readonly db: SqliteDatabase
  readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    this.db = createSqliteDatabase(filePath)
    try {
      this.db.pragma('busy_timeout = 5000')
      this.checkSchemaVersion()
      this.db.pragma('journal_mode = WAL')
      this.db.pragma('foreign_keys = ON')
      this.applyMigrations()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private checkSchemaVersion(): void {
    const hasHistory = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get()
    if (!hasHistory) return
    const { version } = this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number | null }
    if (version !== null && version > Math.max(...MIGRATIONS.map(migration => migration.version))) {
      throw new Error(`This profile uses database version ${version}. Open it with a newer version of Forge AI.`)
    }
  }

  private applyMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )
    `)
    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
        (row) => row.version
      )
    )
    // Table-rebuild migrations must drop and recreate parent tables that still
    // have children. SQLite cannot toggle foreign_keys inside a transaction, so
    // it is disabled only for the duration of each atomic migration and always
    // restored before normal repository use.
    this.db.pragma('foreign_keys = OFF')
    try {
      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) continue
        const run = this.db.transaction(() => {
          this.db.exec(migration.sql)
          this.db
            .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
            .run(migration.version, migration.name, Date.now())
        })
        run()
      }
    } finally {
      this.db.pragma('foreign_keys = ON')
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
  }

  close(): void {
    this.db.close()
  }
}
