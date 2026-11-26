/**
 * Durable dispatch ledger. One row per execution attempt of a task.
 * - UNIQUE(task_id, attempt) and UNIQUE(idempotency_key) make claims idempotent.
 * - The partial unique index guarantees at most one active (claimed /
 *   provisioning / running) attempt per task, even across connections.
 * Additive only: no existing table is rebuilt.
 * Edited in place after review E1 (still unreleased): added the
 * configuration / executor_contract_violation / internal_error failure
 * classes and the worktree_disposition column.
 */
export const EXECUTION_RELIABILITY_MIGRATION = `
CREATE TABLE IF NOT EXISTS dispatch_attempts (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  idempotency_key TEXT NOT NULL UNIQUE,
  assignment_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL DEFAULT 0,
  worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
  worktree_path TEXT,
  state TEXT NOT NULL CHECK (state IN ('claimed','provisioning','running','succeeded','failed','cancelled','timed_out','abandoned')),
  failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN ('execution_failed','executor_error','provisioning_failed','timeout','abandoned','cancelled','security_violation','profile_violation','configuration','executor_contract_violation','internal_error')),
  worktree_disposition TEXT CHECK (worktree_disposition IS NULL OR worktree_disposition IN ('released','retained_dirty','release_failed')),
  failure_reason TEXT,
  result_summary TEXT,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  heartbeat_at INTEGER,
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
  deadline_at INTEGER,
  retry_not_before INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (task_id, attempt)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_attempts_one_active
  ON dispatch_attempts(task_id) WHERE state IN ('claimed','provisioning','running');
CREATE INDEX IF NOT EXISTS idx_dispatch_attempts_workflow ON dispatch_attempts(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_attempts_state_lease ON dispatch_attempts(state, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_attempts_profile_state ON dispatch_attempts(profile_id, state);
`

export const MIGRATIONS = [{ version: 6, name: 'execution-reliability', sql: EXECUTION_RELIABILITY_MIGRATION }] as const
