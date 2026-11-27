/**
 * Verification, integration and merge-approval audit (task F). Version 9:
 * 007 belongs to B+C and 008 to E2 (lead decision).
 * Additive only: new tables, no existing table is rebuilt. Every row is linked
 * to its workflow (and task / attempt / head commit where applicable) so the
 * delivery report can be reconstructed from the database alone.
 */
export const VERIFICATION_INTEGRATION_MIGRATION = `
CREATE TABLE IF NOT EXISTS verification_profiles (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  commands_json TEXT NOT NULL,
  commands_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_approval','approved','rejected','superseded')),
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE RESTRICT,
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  UNIQUE (project_id, version)
);
CREATE INDEX IF NOT EXISTS idx_verification_profiles_project ON verification_profiles(project_id, status, version);

CREATE TABLE IF NOT EXISTS integration_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  base_commit TEXT NOT NULL,
  branch TEXT,
  worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
  worktree_path TEXT,
  head_commit TEXT,
  diff_hash TEXT,
  diff_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  merge_order_json TEXT NOT NULL DEFAULT '[]',
  merged_tasks_json TEXT NOT NULL DEFAULT '[]',
  overlaps_json TEXT NOT NULL DEFAULT '[]',
  verification_run_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','conflict','verification_failed','blocked','ready','merged','error')),
  failure_reason TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_integration_runs_workflow ON integration_runs(workflow_id, created_at);

CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES dispatch_attempts(id) ON DELETE SET NULL,
  integration_run_id TEXT REFERENCES integration_runs(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('task','integration')),
  worktree_path TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,
  implementer_agent_id TEXT,
  diff_hash TEXT,
  diff_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  profile_id TEXT REFERENCES verification_profiles(id) ON DELETE SET NULL,
  profile_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','passed','failed','blocked','error')),
  failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN ('scope_violation','invalid_path','secret_detected','dirty_worktree','command_failed','review_not_met','review_invalid','reviewer_not_independent','profile_not_approved','subject_mismatch','internal_error','unscannable_content','non_regular_file')),
  failure_reason TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  CHECK ((scope = 'task' AND task_id IS NOT NULL) OR (scope = 'integration' AND integration_run_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_verification_runs_task ON verification_runs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_verification_runs_workflow ON verification_runs(workflow_id, created_at);

CREATE TABLE IF NOT EXISTS verification_checks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('subject','diff','scope','static','command','review')),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed','failed','warning','skipped','error')),
  exit_code INTEGER,
  duration_ms INTEGER,
  execution_id TEXT,
  artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, sequence)
);

CREATE TABLE IF NOT EXISTS review_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES dispatch_attempts(id) ON DELETE SET NULL,
  head_commit TEXT NOT NULL,
  reviewer_agent_id TEXT,
  model_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('valid','invalid','not_independent','error')),
  overall TEXT NOT NULL CHECK (overall IN ('pass','fail','unclear')),
  criteria_json TEXT NOT NULL DEFAULT '[]',
  findings_json TEXT NOT NULL DEFAULT '[]',
  problem TEXT,
  raw_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_results_run ON review_results(run_id);

CREATE TABLE IF NOT EXISTS integration_conflicts (
  id TEXT PRIMARY KEY,
  integration_run_id TEXT NOT NULL REFERENCES integration_runs(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  task_ids_json TEXT NOT NULL,
  files_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_integration_conflicts_workflow ON integration_conflicts(workflow_id, created_at);

CREATE TABLE IF NOT EXISTS merge_approvals (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  integration_run_id TEXT NOT NULL REFERENCES integration_runs(id) ON DELETE CASCADE,
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE RESTRICT,
  binding_json TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','stale','rejected','consumed')),
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  stale_reason TEXT,
  merge_commit_sha TEXT,
  merge_mode TEXT CHECK (merge_mode IS NULL OR merge_mode IN ('merge_in_worktree','fast_forward')),
  merge_worktree_path TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  executed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_merge_approvals_workflow ON merge_approvals(workflow_id, created_at);
`

export const MIGRATIONS = [{ version: 9, name: 'verification-integration', sql: VERIFICATION_INTEGRATION_MIGRATION }] as const
