import { MIGRATIONS as INITIAL_MIGRATIONS } from './migrations/001-initial'
import { MIGRATIONS as EXECUTION_MIGRATIONS } from './migrations/002-execution'
import { MIGRATIONS as ORCHESTRATION_MIGRATIONS } from './migrations/003-orchestration'
import { MIGRATIONS as CHAT_HISTORY_MIGRATIONS } from './migrations/004-chat-history'
import { MIGRATIONS as AGENT_PROFILES_MIGRATIONS } from './migrations/005-agent-profiles'

export const TABLES = [
  'projects',
  'workflows',
  'tasks',
  'agents',
  'agent_tasks',
  'agent_messages',
  'artifacts',
  'approvals',
  'events',
  'model_sessions',
  'execution_records',
  'workflow_checkpoints',
  'worktrees',
  'chat_sessions',
  'chat_messages',
  'agent_profiles',
  'agent_profile_versions',
  'task_assignments',
  'assignment_policies',
] as const

export type TableName = (typeof TABLES)[number]

export const MIGRATIONS = [
  ...INITIAL_MIGRATIONS,
  ...EXECUTION_MIGRATIONS,
  ...ORCHESTRATION_MIGRATIONS,
  ...CHAT_HISTORY_MIGRATIONS,
  ...AGENT_PROFILES_MIGRATIONS,
]

export {
  INITIAL_MIGRATIONS,
  EXECUTION_MIGRATIONS,
  ORCHESTRATION_MIGRATIONS,
  CHAT_HISTORY_MIGRATIONS,
  AGENT_PROFILES_MIGRATIONS,
}
