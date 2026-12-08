import { MIGRATIONS as INITIAL_MIGRATIONS } from './migrations/001-initial'
import { MIGRATIONS as EXECUTION_MIGRATIONS } from './migrations/002-execution'
import { MIGRATIONS as ORCHESTRATION_MIGRATIONS } from './migrations/003-orchestration'
import { MIGRATIONS as CHAT_HISTORY_MIGRATIONS } from './migrations/004-chat-history'
import { MIGRATIONS as AGENT_PROFILES_MIGRATIONS } from './migrations/005-agent-profiles'
import { MIGRATIONS as EXECUTION_RELIABILITY_MIGRATIONS } from './migrations/006-execution-reliability'
import { MIGRATIONS as EXECUTION_START_APPROVAL_MIGRATIONS } from './migrations/007-execution-start-approval'
import { MIGRATIONS as ATTEMPT_RESULTS_MIGRATIONS } from './migrations/008-attempt-results'
import { MIGRATIONS as VERIFICATION_INTEGRATION_MIGRATIONS } from './migrations/009-verification-integration'
import { MIGRATIONS as MERGE_EXECUTION_MIGRATIONS } from './migrations/010-merge-execution'
import { MIGRATIONS as TASK_LOG_PAGE_MIGRATIONS } from './migrations/011-task-log-page'
import { MIGRATIONS as SUBMITTED_COMMAND_MIGRATIONS } from './migrations/012-submitted-command'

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
  'dispatch_attempts',
  'verification_profiles',
  'verification_runs',
  'verification_checks',
  'review_results',
  'integration_runs',
  'integration_conflicts',
  'merge_approvals',
  'merge_execution_intents',
] as const

export type TableName = (typeof TABLES)[number]

export const MIGRATIONS = [
  ...INITIAL_MIGRATIONS,
  ...EXECUTION_MIGRATIONS,
  ...ORCHESTRATION_MIGRATIONS,
  ...CHAT_HISTORY_MIGRATIONS,
  ...AGENT_PROFILES_MIGRATIONS,
  ...EXECUTION_RELIABILITY_MIGRATIONS,
  ...EXECUTION_START_APPROVAL_MIGRATIONS,
  ...ATTEMPT_RESULTS_MIGRATIONS,
  ...VERIFICATION_INTEGRATION_MIGRATIONS,
  ...MERGE_EXECUTION_MIGRATIONS,
  ...TASK_LOG_PAGE_MIGRATIONS,
  ...SUBMITTED_COMMAND_MIGRATIONS,
]

export {
  INITIAL_MIGRATIONS,
  EXECUTION_MIGRATIONS,
  ORCHESTRATION_MIGRATIONS,
  CHAT_HISTORY_MIGRATIONS,
  AGENT_PROFILES_MIGRATIONS,
  EXECUTION_RELIABILITY_MIGRATIONS,
  EXECUTION_START_APPROVAL_MIGRATIONS,
  ATTEMPT_RESULTS_MIGRATIONS,
  VERIFICATION_INTEGRATION_MIGRATIONS,
  MERGE_EXECUTION_MIGRATIONS,
  TASK_LOG_PAGE_MIGRATIONS,
  SUBMITTED_COMMAND_MIGRATIONS,
}
