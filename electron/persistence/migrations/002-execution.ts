export const EXECUTION_MIGRATION = `
CREATE TABLE IF NOT EXISTS worktrees (
  id TEXT PRIMARY KEY,
  workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  source_repository TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  branch TEXT NOT NULL UNIQUE,
  base_commit TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','modified','dirty','removing','removed','error')),
  git_state TEXT NOT NULL CHECK (git_state IN ('clean','modified','untracked','conflicted','unknown')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER
);

ALTER TABLE agents ADD COLUMN worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL;

CREATE TABLE approvals_v2 (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id),
  agent_id TEXT REFERENCES agents(id),
  action_type TEXT NOT NULL CHECK (action_type IN ('plan','dependency_install','config_change','file_delete','external_access','db_migration','git_merge','remote_push','command_execution','worktree_cleanup')),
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
INSERT INTO approvals_v2 SELECT * FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v2 RENAME TO approvals;
CREATE INDEX IF NOT EXISTS idx_approvals_workflow_status ON approvals(workflow_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_status_expiry ON approvals(status, expires_at);

CREATE TABLE execution_records_v2 (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id),
  agent_id TEXT REFERENCES agents(id),
  worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('command','test','tool','git')),
  command TEXT NOT NULL,
  working_directory TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('created','queued','running','completed','failed','cancelled','timed_out')),
  exit_code INTEGER,
  output_ref TEXT REFERENCES artifacts(id),
  timeout_ms INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
INSERT INTO execution_records_v2 (
  id, workflow_id, task_id, agent_id, worktree_id, approval_id, kind, command, working_directory,
  status, exit_code, output_ref, timeout_ms, started_at, finished_at
)
SELECT id, workflow_id, task_id, agent_id, NULL, NULL, kind, command, working_directory,
       status, exit_code, output_ref, timeout_ms, started_at, finished_at
FROM execution_records;
DROP TABLE execution_records;
ALTER TABLE execution_records_v2 RENAME TO execution_records;
CREATE INDEX IF NOT EXISTS idx_executions_workflow ON execution_records(workflow_id, started_at);
CREATE INDEX IF NOT EXISTS idx_executions_task ON execution_records(task_id);
CREATE INDEX IF NOT EXISTS idx_executions_worktree ON execution_records(worktree_id);

CREATE INDEX IF NOT EXISTS idx_worktrees_workflow ON worktrees(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_worktrees_agent ON worktrees(agent_id);
CREATE INDEX IF NOT EXISTS idx_worktrees_status ON worktrees(status);
`

export const MIGRATIONS = [{ version: 2, name: 'execution-and-worktrees', sql: EXECUTION_MIGRATION }] as const
