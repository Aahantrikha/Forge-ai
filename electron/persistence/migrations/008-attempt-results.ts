/**
 * Result facts of an agent task execution attempt (task E2).
 *
 * - agent_id / model_id are written when the attempt's running agent instance
 *   is created, so the exact model used is recorded even if the run fails.
 * - base_commit is the worktree HEAD before the agent ran; head_commit is the
 *   Forge-owned commit of the agent's changes (equal to base_commit when the
 *   agent changed nothing); changed_files_json is a JSON array of
 *   repository-relative paths in that commit.
 *
 * Additive only (ALTER TABLE ... ADD COLUMN, nullable): existing rows and
 * migrations 001-006 are untouched. Version 7 is reserved for a concurrent
 * workstream; versions are applied by number and are independent.
 */
export const ATTEMPT_RESULTS_MIGRATION = `
ALTER TABLE dispatch_attempts ADD COLUMN agent_id TEXT;
ALTER TABLE dispatch_attempts ADD COLUMN model_id TEXT;
ALTER TABLE dispatch_attempts ADD COLUMN base_commit TEXT;
ALTER TABLE dispatch_attempts ADD COLUMN head_commit TEXT;
ALTER TABLE dispatch_attempts ADD COLUMN changed_files_json TEXT;
CREATE INDEX IF NOT EXISTS idx_dispatch_attempts_agent ON dispatch_attempts(agent_id);
`

export const MIGRATIONS = [{ version: 8, name: 'attempt-results', sql: ATTEMPT_RESULTS_MIGRATION }] as const
