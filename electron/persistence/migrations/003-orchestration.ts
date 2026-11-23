export const ORCHESTRATION_MIGRATION = `
CREATE TABLE workflows_v2 (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  objective TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planning','awaiting_approval','executing','paused','blocked','integration_review','awaiting_merge_approval','completed','failed','cancelled')),
  plan_artifact_id TEXT REFERENCES artifacts(id),
  base_commit TEXT,
  base_branch TEXT,
  failure_reason TEXT,
  cancel_requested_at INTEGER,
  paused_at INTEGER,
  pause_reason TEXT,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);
INSERT INTO workflows_v2 (
  id, project_id, objective, status, plan_artifact_id, base_commit, base_branch,
  failure_reason, cancel_requested_at, paused_at, pause_reason, metadata,
  created_at, updated_at, started_at, completed_at
)
SELECT
  id, project_id, objective, status, plan_artifact_id, base_commit, base_branch,
  failure_reason, NULL, NULL, NULL, metadata,
  created_at, updated_at, started_at, completed_at
FROM workflows;
DROP TABLE workflows;
ALTER TABLE workflows_v2 RENAME TO workflows;
CREATE INDEX IF NOT EXISTS idx_workflows_project ON workflows(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflows_status ON workflows(status);

CREATE TABLE tasks_v2 (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  parent_task_id TEXT REFERENCES tasks(id) DEFERRABLE INITIALLY DEFERRED,
  objective TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  task_type TEXT NOT NULL CHECK (task_type IN ('planning','research','coding','testing','review','integration')),
  status TEXT NOT NULL CHECK (status IN ('pending','ready','assigned','running','awaiting_approval','blocked','review','completed','failed','cancelled')),
  dependencies TEXT NOT NULL DEFAULT '[]',
  expected_output TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  file_ownership TEXT NOT NULL DEFAULT '[]',
  assigned_agent_id TEXT REFERENCES agents(id),
  worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
  checkpoint_id TEXT REFERENCES workflow_checkpoints(id) ON DELETE SET NULL,
  failure_reason TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  execution_limits TEXT NOT NULL DEFAULT '{}',
  result_summary TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);
INSERT INTO tasks_v2 (
  id, workflow_id, parent_task_id, objective, description, task_type, status,
  dependencies, expected_output, acceptance_criteria, file_ownership,
  assigned_agent_id, worktree_id, checkpoint_id, failure_reason,
  priority, max_attempts, attempt_count, execution_limits, result_summary,
  created_at, updated_at, started_at, completed_at
)
SELECT
  id, workflow_id, parent_task_id, objective, description, task_type, status,
  dependencies, expected_output, acceptance_criteria, file_ownership,
  assigned_agent_id, NULL, NULL, NULL,
  priority, max_attempts, attempt_count, execution_limits, result_summary,
  created_at, updated_at, started_at, completed_at
FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_v2 RENAME TO tasks;
CREATE INDEX IF NOT EXISTS idx_tasks_workflow_status ON tasks(workflow_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(assigned_agent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_worktree ON tasks(worktree_id);
CREATE INDEX IF NOT EXISTS idx_tasks_checkpoint ON tasks(checkpoint_id);
`

export const MIGRATIONS = [{ version: 3, name: 'orchestration-foundation', sql: ORCHESTRATION_MIGRATION }] as const
