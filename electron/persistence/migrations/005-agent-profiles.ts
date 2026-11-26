/**
 * 005: user-defined Agent Profiles, immutable profile versions, task
 * assignments with frozen profile snapshots, and assignment policies.
 *
 * Invariants enforced in SQL (not only in services):
 * - agent_profile_versions rows can never be UPDATEd; they can only be
 *   DELETEd when no task assignment references them (composite FK, RESTRICT).
 * - At most one active assignment per task (partial unique index).
 * - An assignment's identity and snapshot are immutable; only the
 *   active -> superseded/revoked transition (with its metadata) is permitted.
 * - mode/source pairing is fixed.
 * - Assignment history is append-only: DELETE always aborts, and task /
 *   workflow references are ON DELETE RESTRICT. Deleting a task or workflow
 *   that has assignment history is therefore NOT supported (review R3).
 *
 * Edited in place during D1 review fixes because 005 was never released.
 */
export const AGENT_PROFILES_MIGRATION = `
CREATE TABLE IF NOT EXISTS agent_profiles (
  id TEXT PRIMARY KEY,
  head_version INTEGER NOT NULL CHECK (head_version >= 1),
  status TEXT NOT NULL CHECK (status IN ('active','archived')),
  built_in INTEGER NOT NULL CHECK (built_in IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_profile_versions (
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  definition TEXT NOT NULL,
  definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, version)
);

CREATE TRIGGER IF NOT EXISTS trg_agent_profile_versions_immutable
BEFORE UPDATE ON agent_profile_versions
BEGIN
  SELECT RAISE(ABORT, 'agent profile versions are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_agent_profiles_head_monotonic
BEFORE UPDATE OF head_version ON agent_profiles
WHEN NEW.head_version < OLD.head_version
  OR NOT EXISTS (
    SELECT 1 FROM agent_profile_versions WHERE profile_id = NEW.id AND version = NEW.head_version
  )
BEGIN
  SELECT RAISE(ABORT, 'agent profile head must advance to an existing version');
END;

CREATE TRIGGER IF NOT EXISTS trg_agent_profiles_built_in_fixed
BEFORE UPDATE OF built_in ON agent_profiles
WHEN NEW.built_in <> OLD.built_in
BEGIN
  SELECT RAISE(ABORT, 'agent profile built_in flag is immutable');
END;

CREATE TABLE IF NOT EXISTS task_assignments (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE RESTRICT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL,
  profile_snapshot TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL CHECK (length(snapshot_hash) = 64),
  mode TEXT NOT NULL CHECK (mode IN ('manual','assisted','automatic')),
  source TEXT NOT NULL CHECK (source IN ('user','ai_suggestion_accepted','policy')),
  actor TEXT NOT NULL,
  rationale TEXT NOT NULL,
  suggested_role TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','superseded','revoked')),
  status_reason TEXT,
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  superseded_at INTEGER,
  FOREIGN KEY (profile_id, profile_version)
    REFERENCES agent_profile_versions(profile_id, version) ON DELETE RESTRICT,
  CHECK (
    (mode = 'manual' AND source = 'user') OR
    (mode = 'assisted' AND source = 'ai_suggestion_accepted') OR
    (mode = 'automatic' AND source = 'policy')
  ),
  CHECK ((status = 'active') = (superseded_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_task_assignments_one_active
  ON task_assignments(task_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_task_assignments_workflow ON task_assignments(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_assignments_task ON task_assignments(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_assignments_profile ON task_assignments(profile_id, profile_version);

CREATE TRIGGER IF NOT EXISTS trg_task_assignments_immutable
BEFORE UPDATE ON task_assignments
WHEN OLD.status <> 'active'
  OR NEW.status = 'active'
  OR NEW.id IS NOT OLD.id
  OR NEW.workflow_id IS NOT OLD.workflow_id
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.profile_id IS NOT OLD.profile_id
  OR NEW.profile_version IS NOT OLD.profile_version
  OR NEW.profile_snapshot IS NOT OLD.profile_snapshot
  OR NEW.snapshot_hash IS NOT OLD.snapshot_hash
  OR NEW.mode IS NOT OLD.mode
  OR NEW.source IS NOT OLD.source
  OR NEW.actor IS NOT OLD.actor
  OR NEW.rationale IS NOT OLD.rationale
  OR NEW.suggested_role IS NOT OLD.suggested_role
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'task assignments are immutable except for ending an active assignment');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_assignments_no_delete
BEFORE DELETE ON task_assignments
BEGIN
  SELECT RAISE(ABORT, 'task assignment history is append-only');
END;

CREATE TABLE IF NOT EXISTS assignment_policies (
  scope_key TEXT PRIMARY KEY,
  workflow_id TEXT REFERENCES workflows(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('manual','assisted','automatic')),
  allowed_profile_ids TEXT NOT NULL,
  require_role_match INTEGER NOT NULL CHECK (require_role_match IN (0,1)),
  max_auto_assignments_per_profile INTEGER NOT NULL CHECK (max_auto_assignments_per_profile >= 1),
  updated_at INTEGER NOT NULL,
  CHECK ((scope_key = 'global' AND workflow_id IS NULL) OR (scope_key = 'workflow:' || workflow_id))
);
`

export const MIGRATIONS = [{ version: 5, name: 'agent-profiles', sql: AGENT_PROFILES_MIGRATION }] as const
