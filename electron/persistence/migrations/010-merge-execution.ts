const MERGE_EXECUTION_MIGRATION = `
CREATE TABLE merge_execution_intents (
  merge_approval_id TEXT PRIMARY KEY REFERENCES merge_approvals(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('merge_in_worktree','fast_forward')),
  worktree_path TEXT
);
`

export const MIGRATIONS = [{ version: 10, name: 'merge-execution-intents', sql: MERGE_EXECUTION_MIGRATION }] as const
