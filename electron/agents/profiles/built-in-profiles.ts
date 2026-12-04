import {
  PROFILE_HARD_LIMITS,
  PROFILE_WRITE_TOOLS,
  parseAgentProfileDefinition,
  type AgentProfileDefinition,
  type ProfileToolName,
  type RoleProfile,
  type ToolName,
} from '../../../src/shared/domain'
import { listRoleProfiles } from '../agent-prompts/roles'

export const BUILT_IN_PROFILE_ID_PREFIX = 'builtin:'

/** Deterministic id for the built-in profile derived from a role. */
export function builtInProfileId(role: string): string {
  return `${BUILT_IN_PROFILE_ID_PREFIX}${role}`
}

export function isBuiltInProfileId(id: string): boolean {
  return id.startsWith(BUILT_IN_PROFILE_ID_PREFIX)
}

/**
 * Maps legacy role-profile tool names onto canonical Forge tool names.
 * Tools with no Forge equivalent (git inspection, artifacts, worktrees,
 * approvals) are main-process capabilities, not model tools, and are dropped.
 */
const LEGACY_TOOL_MAP: Partial<Record<ToolName, ProfileToolName>> = {
  read_file: 'read_file',
  list_directory: 'list_directory',
  search_codebase: 'search_codebase',
  write_file: 'write_file',
  edit_file: 'edit_file',
  execute_command: 'run_command',
  run_tests: 'run_command',
}

const SKILLS_BY_ROLE: Record<string, string[]> = {
  architect: ['architecture', 'planning', 'dependencies', 'design'],
  research: ['research', 'investigation', 'documentation', 'analysis'],
  frontend: ['frontend', 'react', 'ui', 'renderer', 'css', 'tsx'],
  backend: ['backend', 'electron', 'ipc', 'services', 'api', 'main-process'],
  database: ['database', 'sqlite', 'migrations', 'schema', 'repositories', 'persistence'],
  qa: ['testing', 'qa', 'vitest', 'verification', 'tests'],
  'code-reviewer': ['review', 'diff', 'quality', 'security', 'audit'],
}

function titleCase(role: string): string {
  return role
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function definitionFromRoleProfile(role: RoleProfile): AgentProfileDefinition {
  const tools = new Set<ProfileToolName>()
  for (const tool of role.allowedTools) {
    const mapped = LEGACY_TOOL_MAP[tool]
    if (mapped) tools.add(mapped)
  }
  // Worker communication is a Forge-owned capability. The runtime binds the
  // sender and task from its authenticated execution ticket; profiles may
  // still be narrowed by omitting it from a stored custom profile.
  tools.add('send_message')
  tools.add('read_messages')
  const writableGlobs = [...role.filesystemPermissions.writableOwnership]
  const readOnly = writableGlobs.length === 0 && ![...tools].some((tool) => PROFILE_WRITE_TOOLS.includes(tool))
  return parseAgentProfileDefinition({
    name: titleCase(role.role),
    role: role.role,
    specialization: role.description.slice(0, 200),
    systemInstructions: role.systemInstructions,
    skills: SKILLS_BY_ROLE[role.role] ?? [],
    // null = use the application's default model.
    model: null,
    toolPermissions: [...tools],
    filesystem: { writableGlobs, readOnly },
    budgets: {
      tokenBudget: Math.min(role.executionLimits.tokenBudget, PROFILE_HARD_LIMITS.tokenBudget),
      timeoutMs: Math.min(role.executionLimits.timeoutMs, PROFILE_HARD_LIMITS.timeoutMs),
      maxRetries: Math.min(role.executionLimits.maxRetries, PROFILE_HARD_LIMITS.maxRetries),
    },
    maxConcurrentInstances: 1,
  })
}

export interface BuiltInProfileSeed {
  id: string
  definition: AgentProfileDefinition
}

/** Built-in profile definitions, derived from the built-in role profiles. */
export function builtInProfileSeeds(): BuiltInProfileSeed[] {
  return listRoleProfiles().map((role) => ({
    id: builtInProfileId(role.role),
    definition: definitionFromRoleProfile(role),
  }))
}
