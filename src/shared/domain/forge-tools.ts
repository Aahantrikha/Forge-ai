/**
 * Single source of truth for Forge-owned tool names. Zero dependencies so it
 * can be shared by the renderer, the domain schemas, and the main-process
 * execution profiles (electron/opencode/execution-profiles.ts re-exports it).
 */
export const FORGE_TOOL_NAMES = [
  'read_file',
  'list_directory',
  'search_codebase',
  'write_file',
  'edit_file',
  'run_command',
  'send_message',
  'read_messages',
] as const

export type ForgeToolName = (typeof FORGE_TOOL_NAMES)[number]

/**
 * The widest Forge tool set any session may be ticketed for (the `worker`
 * execution profile ceiling). User Agent Profiles may only narrow it.
 */
export const WORKER_TOOL_CEILING: readonly ForgeToolName[] = FORGE_TOOL_NAMES
