import { DatabaseSync, type StatementSync } from 'node:sqlite'

export interface SqliteTransaction<T> {
  (): T
  deferred(): T
  immediate(): T
  exclusive(): T
}

export interface SqliteStatement {
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): { changes: number; lastInsertRowid: number }
}

export interface SqliteDatabase {
  readonly inTransaction: boolean
  prepare(sql: string): SqliteStatement
  exec(sql: string): void
  pragma(statement: string, options?: { simple?: boolean }): unknown
  transaction<T>(fn: () => T): SqliteTransaction<T>
  close(): void
}

function normalizeSqliteError(error: unknown): never {
  if (error && typeof error === 'object') {
    const sqliteError = error as { code?: string; errcode?: number }
    if (sqliteError.code === 'ERR_SQLITE_ERROR' && typeof sqliteError.errcode === 'number') {
      const extended: Record<number, string> = {
        1555: 'SQLITE_CONSTRAINT_PRIMARYKEY',
        1299: 'SQLITE_CONSTRAINT_NOTNULL',
        275: 'SQLITE_CONSTRAINT_CHECK',
        787: 'SQLITE_CONSTRAINT_FOREIGNKEY',
        2067: 'SQLITE_CONSTRAINT_UNIQUE',
        1811: 'SQLITE_CONSTRAINT_TRIGGER',
      }
      const primary = sqliteError.errcode & 0xff
      const base = primary === 19 ? 'SQLITE_CONSTRAINT'
        : primary === 5 ? 'SQLITE_BUSY'
          : primary === 6 ? 'SQLITE_LOCKED'
            : undefined
      const code = extended[sqliteError.errcode] ?? base
      if (code) sqliteError.code = code
    }
  }
  throw error
}

/**
 * Node and Electron both bundle SQLite. This adapter preserves the synchronous
 * repository contract and avoids a native addon's host/Electron ABI mismatch.
 */
export function createSqliteDatabase(filePath: string): SqliteDatabase {
  const db = new DatabaseSync(filePath)
  let transactionDepth = 0

  function execNormalized(sql: string): void {
    try { db.exec(sql) } catch (error) { normalizeSqliteError(error) }
  }

  function transaction<T>(fn: () => T): SqliteTransaction<T> {
    function execute(mode: 'DEFERRED' | 'IMMEDIATE' | 'EXCLUSIVE'): T {
      const savepoint = `forge_nested_${transactionDepth}`
      const nested = transactionDepth > 0
      execNormalized(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`)
      transactionDepth += 1
      try {
        const result = fn()
        execNormalized(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT')
        return result
      } catch (error) {
        try {
          if (nested) {
            db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
            db.exec(`RELEASE SAVEPOINT ${savepoint}`)
          } else {
            db.exec('ROLLBACK')
          }
        } catch {
          // A failed rollback must not hide the callback or COMMIT failure.
        }
        throw error
      } finally {
        transactionDepth -= 1
      }
    }

    const run = (() => execute('DEFERRED')) as SqliteTransaction<T>
    run.deferred = () => execute('DEFERRED')
    run.immediate = () => execute('IMMEDIATE')
    run.exclusive = () => execute('EXCLUSIVE')
    return run
  }

  return {
    get inTransaction() { return transactionDepth > 0 },
    prepare: (sql) => {
      const statement: StatementSync = db.prepare(sql)
      return {
        get: (...params) => {
          try { return statement.get(...params as Parameters<StatementSync['get']>) } catch (error) { return normalizeSqliteError(error) }
        },
        all: (...params) => {
          try { return statement.all(...params as Parameters<StatementSync['all']>) } catch (error) { return normalizeSqliteError(error) }
        },
        run: (...params) => {
          try {
            return statement.run(...params as Parameters<StatementSync['run']>) as { changes: number; lastInsertRowid: number }
          } catch (error) { return normalizeSqliteError(error) }
        },
      }
    },
    exec: (sql) => {
      try { db.exec(sql) } catch (error) { normalizeSqliteError(error) }
    },
    pragma: (statement, options) => {
      const rows = db.prepare(`PRAGMA ${statement}`).all()
      return options?.simple ? Object.values(rows[0] ?? {})[0] : rows
    },
    transaction,
    close: () => db.close(),
  }
}
