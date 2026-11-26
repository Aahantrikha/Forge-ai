import { FORGE_TOOL_NAMES, type ForgeToolName } from '../../src/shared/domain/forge-tools'

/**
 * Main-process-owned execution security profiles (M5.2-G).
 *
 * These are platform enforcement ceilings, fixed in code. They are NOT the
 * user-customizable Agent Profiles: user instructions and role settings can
 * only narrow what a session does, never widen a ceiling defined here.
 *
 * None of these profiles is "tool-less". OpenCode still runs its tool engine;
 * the policy is deny-all for native tools, enforced by server configuration
 * and by the main-process permission mediator.
 */

/** The exact OpenCode version the security test matrix was run against. */
export const PINNED_OPENCODE_VERSION = '1.19.6'

export type ExecutionProfileName = 'planner' | 'chat' | 'worker'

export const FORGE_MCP_SERVER_NAME = 'forge'
export const FORGE_PERMISSION_PREFIX = `${FORGE_MCP_SERVER_NAME}_`

// Single source of truth lives in src/shared/domain/forge-tools.ts.
export { FORGE_TOOL_NAMES }
export type { ForgeToolName }

export interface ExecutionProfile {
  readonly name: ExecutionProfileName
  /** Forge-owned tools this profile may be ticketed for. Native tools are never allowed. */
  readonly forgeTools: readonly ForgeToolName[]
  /** Any permission request at all is a security violation that fails the run. */
  readonly failOnAnyRequest: boolean
}

const READ_ONLY_TOOLS: readonly ForgeToolName[] = ['read_file', 'list_directory', 'search_codebase']

export const EXECUTION_PROFILES: Readonly<Record<ExecutionProfileName, ExecutionProfile>> = Object.freeze({
  planner: Object.freeze({ name: 'planner', forgeTools: Object.freeze([]), failOnAnyRequest: true }),
  chat: Object.freeze({ name: 'chat', forgeTools: READ_ONLY_TOOLS, failOnAnyRequest: false }),
  worker: Object.freeze({ name: 'worker', forgeTools: FORGE_TOOL_NAMES, failOnAnyRequest: false }),
})

export function isExecutionProfileName(value: unknown): value is ExecutionProfileName {
  return value === 'planner' || value === 'chat' || value === 'worker'
}

export function isForgeToolName(value: unknown): value is ForgeToolName {
  return typeof value === 'string' && (FORGE_TOOL_NAMES as readonly string[]).includes(value)
}

/**
 * Native permission keys that accept a pattern rule set. They are denied by
 * the server itself: the tool stays listed for the model, but every call is
 * refused by rule before execution and without raising a permission request.
 */
export const NATIVE_PATTERN_DENIED = [
  'read',
  'edit',
  'glob',
  'grep',
  'list',
  'bash',
  'task',
  'skill',
  'external_directory',
] as const

/**
 * Native tools whose config schema only accepts a plain action. They stay on
 * `ask` (never `allow`) and are rejected by the mediator before execution.
 */
export const NATIVE_MEDIATOR_REJECTED = ['webfetch', 'websearch', 'todowrite', 'question'] as const

/** A pattern no real request can match; it keeps the tool listed while `*` denies every call. */
const UNMATCHABLE_PATTERN = '__forge_never__'

export interface ForgeMcpEndpoint {
  url: string
  token: string
}

/**
 * Server configuration for the Forge-owned OpenCode process. Invariants,
 * asserted by tests: no native permission is ever `allow`; only Forge's own
 * MCP tools can be asked for; the final catch-all is `ask`, so anything
 * unknown reaches the mediator, which rejects it.
 */
export function buildServerConfig(mcp: ForgeMcpEndpoint): Record<string, unknown> {
  const permission: Record<string, unknown> = { '*': 'ask' }
  for (const key of NATIVE_PATTERN_DENIED) {
    permission[key] = { '*': 'deny', [UNMATCHABLE_PATTERN]: 'ask' }
  }
  permission[`${FORGE_PERMISSION_PREFIX}*`] = 'ask'
  return {
    autoupdate: false,
    share: 'disabled',
    permission,
    mcp: {
      [FORGE_MCP_SERVER_NAME]: {
        type: 'remote',
        url: mcp.url,
        headers: { Authorization: `Bearer ${mcp.token}` },
        oauth: false,
        enabled: true,
      },
    },
  }
}
