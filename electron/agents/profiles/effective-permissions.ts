import {
  PROFILE_WRITE_TOOLS,
  writableGlobIssue,
  type AgentProfile,
  type Task,
  type ToolName,
} from '../../../src/shared/domain'
import { EXECUTION_PROFILES, type ForgeToolName } from '../../opencode/execution-profiles'
import type { AgentToolNarrowing } from '../../opencode/forge-tools'

function literalGlobPrefix(glob: string): string[] {
  const prefix: string[] = []
  for (const segment of glob.split('/')) {
    if (/[*?]/.test(segment)) break
    prefix.push(segment.toLowerCase())
  }
  return prefix
}

/** Returns true only when a literal path-segment mismatch proves no overlap. */
function globPairProvablyDisjoint(left: string, right: string): boolean {
  const leftPrefix = literalGlobPrefix(left)
  const rightPrefix = literalGlobPrefix(right)
  for (let index = 0; index < Math.min(leftPrefix.length, rightPrefix.length); index += 1) {
    if (leftPrefix[index] !== rightPrefix[index]) return true
  }
  return false
}

const FORGE_TO_AGENT_TOOL: Record<ForgeToolName, ToolName> = {
  read_file: 'read_file',
  list_directory: 'list_directory',
  search_codebase: 'search_codebase',
  write_file: 'write_file',
  edit_file: 'edit_file',
  run_command: 'execute_command',
  send_message: 'send_message',
  read_messages: 'read_messages',
}

export interface EffectivePermissions {
  /** worker execution ceiling ∩ profile snapshot (minus write tools for readOnly). */
  forgeTools: ForgeToolName[]
  /** The same set in agent-record tool names (ToolRegistry / CommandPolicy). */
  agentTools: ToolName[]
  readOnly: boolean
  /** Agent-record ownership: task ownership, or [] when readOnly/invalid profile scope. */
  writableOwnership: string[]
  /** Main-process narrowing enforced by ForgeToolExecutor and re-checked at commit. */
  narrowing: AgentToolNarrowing
  /** Non-null when profile globs provably do not overlap task ownership. */
  writableScopeConflict: string | null
}

/**
 * Shared assignment/execution preflight. Effective writes are enforced by
 * separate task-ownership and profile-scope sets at runtime; keeping them
 * separate avoids rejecting real overlap that the glob intersection helper
 * cannot represent as a single glob list.
 * Empty profile globs retain their existing meaning: task ownership only.
 */
export function computeEffectivePermissions(
  profile: Pick<AgentProfile, 'toolPermissions' | 'filesystem'>,
  task: Pick<Task, 'fileOwnership'>
): EffectivePermissions {
  const readOnly = profile.filesystem.readOnly
  const ceiling = EXECUTION_PROFILES.worker.forgeTools
  const forgeTools = ceiling.filter(
    (tool) => profile.toolPermissions.includes(tool) && !(readOnly && PROFILE_WRITE_TOOLS.includes(tool))
  )
  const taskGlobs = [...new Set(task.fileOwnership.filter((glob) => writableGlobIssue(glob) === null))]
  const invalidProfileGlobs = profile.filesystem.writableGlobs.filter((glob) => writableGlobIssue(glob) !== null)
  const profileGlobs = profile.filesystem.writableGlobs.filter((glob) => writableGlobIssue(glob) === null)
  const invalidProfileScope = invalidProfileGlobs.length > 0
  const writable = readOnly || invalidProfileScope ? [] : taskGlobs
  const writableGlobSets =
    readOnly || invalidProfileScope
      ? [[]]
      : profileGlobs.length > 0
        ? [taskGlobs, profileGlobs]
        : [taskGlobs]
  const writableScopeConflict = !readOnly && invalidProfileScope
    ? `profile contains invalid writable globs [${invalidProfileGlobs.slice(0, 5).join(', ')}]`
    : !readOnly && profileGlobs.length > 0 && taskGlobs.length > 0 && taskGlobs.every((taskGlob) =>
          profileGlobs.every((profileGlob) => globPairProvablyDisjoint(taskGlob, profileGlob))
        )
      ? `task [${taskGlobs.slice(0, 5).join(', ')}] vs profile [${profileGlobs.slice(0, 5).join(', ')}]`
      : null
  return {
    forgeTools: [...forgeTools],
    agentTools: forgeTools.map((tool) => FORGE_TO_AGENT_TOOL[tool]),
    readOnly,
    writableOwnership: [...writable],
    narrowing: { allowedTools: [...forgeTools], readOnly, writableGlobSets: writableGlobSets.map((set) => [...set]) },
    writableScopeConflict,
  }
}
