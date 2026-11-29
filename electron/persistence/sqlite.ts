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

/**
 * Node and Electron both bundle SQLite. This adapter preserves the synchronous
 * repository contract and avoids a native addon's host/Electron ABI mismatch.
 */
export function createSqliteDatabase(filePath: string): SqliteDatabase {
  const db = new DatabaseSync(filePath)
  let transactionDepth = 0

  function transaction<T>(fn: () => T): SqliteTransaction<T> {
    function execute(mode: 'DEFERRED' | 'IMMEDIATE' | 'EXCLUSIVE'): T {
      const savepoint = `forge_nested_${transactionDepth}`
      const nested = transactionDepth > 0
      db.exec(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`)
      transactionDepth += 1
      try {
        const result = fn()
        db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT')
        return result
      } catch (error) {
        if (nested) {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
          db.exec(`RELEASE SAVEPOINT ${savepoint}`)
        } else {
          db.exec('ROLLBACK')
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
        get: (...params) => statement.get(...params as Parameters<StatementSync['get']>),
        all: (...params) => statement.all(...params as Parameters<StatementSync['all']>),
        run: (...params) => statement.run(...params as Parameters<StatementSync['run']>) as { changes: number; lastInsertRowid: number },
      }
    },
    exec: (sql) => db.exec(sql),
    pragma: (statement, options) => {
      const rows = db.prepare(`PRAGMA ${statement}`).all()
      return options?.simple ? Object.values(rows[0] ?? {})[0] : rows
    },
    transaction,
    close: () => db.close(),
  }
}
