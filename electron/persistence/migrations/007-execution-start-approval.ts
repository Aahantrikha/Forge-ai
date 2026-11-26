/**
 * M5.2-H (review MAJOR-2 / MINOR-1): adds the 'execution_start' approval
 * action. An execution_start approval is recorded only after a native
 * confirmation in main; its action hash binds the plan fingerprint AND the
 * exact set of active assignments (assignmentId:snapshotHash).
 *
 * SQLite cannot alter a CHECK constraint, so the table is rebuilt exactly as
 * in 002 (same columns, same order, same indexes); rows are copied verbatim.
 */
export const EXECUTION_START_APPROVAL_MIGRATION = `
CREATE TABLE approvals_v3 (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id),
  agent_id TEXT REFERENCES agents(id),
  action_type TEXT NOT NULL CHECK (action_type IN ('plan','dependency_install','config_change','file_delete','external_access','db_migration','git_merge','remote_push','command_execution','worktree_cleanup','execution_start')),
  requested_action TEXT NOT NULL,
  reason TEXT NOT NULL,
  affected_files TEXT NOT NULL DEFAULT '[]',
  proposed_command TEXT,
  impact TEXT NOT NULL,
  action_payload_hash TEXT NOT NULL,
  proposed_patch_ref TEXT REFERENCES artifacts(id),
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','consumed','modification_requested','expired','cancelled')),
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  decision_note TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_at INTEGER
);
INSERT INTO approvals_v3 SELECT * FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v3 RENAME TO approvals;
CREATE INDEX IF NOT EXISTS idx_approvals_workflow_status ON approvals(workflow_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_status_expiry ON approvals(status, expires_at);
`

export const MIGRATIONS = [{ version: 7, name: 'execution-start-approval', sql: EXECUTION_START_APPROVAL_MIGRATION }] as const
