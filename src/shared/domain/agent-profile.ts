import { z } from 'zod'
import { AgentRoleSchema } from './agent'
import { FORGE_TOOL_NAMES, WORKER_TOOL_CEILING, type ForgeToolName } from './forge-tools'
import { TimestampSchema } from './ids'

/**
 * User-defined Agent Profiles (templates). These are distinct from running
 * agent instances (the `agents` table) and from the platform execution
 * profiles in electron/opencode/execution-profiles.ts. A user profile can only
 * NARROW the `worker` execution ceiling; it can never widen it.
 */

/** Canonical Forge tool names (single source: ./forge-tools). */
export const PROFILE_TOOL_NAMES = FORGE_TOOL_NAMES
export type ProfileToolName = ForgeToolName

/** The widest tool set any user profile may request (the worker ceiling). */
export const PROFILE_TOOL_CEILING: readonly ForgeToolName[] = WORKER_TOOL_CEILING

/**
 * Write-capable tools; all are forbidden for `readOnly` profiles.
 * `run_command` is included because a shell can mutate the worktree
 * (write, delete, git), so "read-only" must exclude it (review R1).
 */
export const PROFILE_WRITE_TOOLS: readonly ForgeToolName[] = ['write_file', 'edit_file', 'run_command']

/** Tools that write files directly (subset of PROFILE_WRITE_TOOLS); used for ranking only. */
export const PROFILE_FILE_WRITE_TOOLS: readonly ForgeToolName[] = ['write_file', 'edit_file']

/**
 * Hard execution ceilings. These mirror HARD_EXECUTION_LIMITS in
 * electron/orchestration/trusted-spawn-request-builder.ts (kept in sync by a
 * unit test that reads that file). A profile may never exceed them.
 */
export const PROFILE_HARD_LIMITS = Object.freeze({
  timeoutMs: 3_600_000,
  tokenBudget: 1_000_000,
  maxRetries: 5,
})

export const PROFILE_LIMITS = Object.freeze({
  nameMax: 80,
  specializationMax: 200,
  systemInstructionsMax: 20_000,
  skillsMax: 50,
  skillMax: 80,
  globsMax: 50,
  globMax: 200,
  maxConcurrentInstancesMin: 1,
  maxConcurrentInstancesMax: 8,
  idMax: 128,
})

export const AgentProfileIdSchema = z
  .string()
  .min(1)
  .max(PROFILE_LIMITS.idMax)
  .regex(/^[A-Za-z0-9][A-Za-z0-9:._-]*$/, 'Profile id contains unsupported characters.')

export const AgentProfileStatusSchema = z.enum(['active', 'archived'])
export type AgentProfileStatus = z.infer<typeof AgentProfileStatusSchema>

export const ProfileToolNameSchema = z.enum(FORGE_TOOL_NAMES)

export const ProfileModelSchema = z
  .object({
    providerId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(200),
  })
  .strict()

/** Why a writable glob is unsafe, or null when it is acceptable. */
export function writableGlobIssue(glob: string): string | null {
  if (glob.length === 0) return 'Glob must not be empty.'
  if (glob.length > PROFILE_LIMITS.globMax) return `Glob must be at most ${PROFILE_LIMITS.globMax} characters.`
  if (glob.trim() !== glob) return 'Glob must not have leading or trailing whitespace.'
  if (glob.startsWith('!')) return 'Negation globs are not allowed.'
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(glob)) return 'Glob must not contain control characters.'
  if (glob.includes('\\')) return 'Glob must use forward slashes.'
  if (glob.startsWith('/') || /^[A-Za-z]:/.test(glob) || glob.startsWith('~')) {
    return 'Glob must be repository-relative, not absolute.'
  }
  const segments = glob.split('/')
  if (segments.some((segment) => segment === '..')) return 'Glob must not contain ".." segments.'
  if (segments.some((segment) => segment === '.')) return 'Glob must not contain "." segments.'
  if (segments.some((segment, index) => segment === '' && index !== segments.length - 1)) {
    return 'Glob must not contain empty segments.'
  }
  if (segments.some(segmentTargetsGitDir)) return 'Glob must not target the .git directory.'
  return null
}

/**
 * True when a segment that explicitly starts with "." could match ".git"
 * (case-insensitive, for Windows/macOS filesystems), e.g. ".git", ".GIT",
 * ".g*", ".git?". Generic wildcards ("*", "**") are not dot-explicit and are
 * intersected with task file ownership by enforcement.
 */
function segmentTargetsGitDir(segment: string): boolean {
  if (!segment.startsWith('.')) return false
  // Bracket/brace classes could expand to ".git" in other glob engines: fail closed.
  if (/[[\]{}]/.test(segment)) return true
  let source = ''
  for (const char of segment.toLowerCase()) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`).test('.git')
}

export const WritableGlobSchema = z.string().superRefine((value, ctx) => {
  const issue = writableGlobIssue(value)
  if (issue) ctx.addIssue({ code: 'custom', message: issue })
})

export const ProfileFilesystemSchema = z
  .object({
    writableGlobs: z.array(WritableGlobSchema).max(PROFILE_LIMITS.globsMax),
    readOnly: z.boolean(),
  })
  .strict()

export const ProfileBudgetsSchema = z
  .object({
    tokenBudget: z.number().int().min(1).max(PROFILE_HARD_LIMITS.tokenBudget),
    timeoutMs: z.number().int().min(1_000).max(PROFILE_HARD_LIMITS.timeoutMs),
    maxRetries: z.number().int().min(0).max(PROFILE_HARD_LIMITS.maxRetries),
  })
  .strict()

export type ProfileBudgets = z.infer<typeof ProfileBudgetsSchema>

/** Shape only (no cross-field rules); used for partial edit patches. */
export const AgentProfileDefinitionShapeSchema = z
  .object({
    name: z.string().trim().min(1).max(PROFILE_LIMITS.nameMax),
    role: AgentRoleSchema,
    specialization: z.string().max(PROFILE_LIMITS.specializationMax),
    systemInstructions: z.string().max(PROFILE_LIMITS.systemInstructionsMax),
    skills: z.array(z.string().trim().min(1).max(PROFILE_LIMITS.skillMax)).max(PROFILE_LIMITS.skillsMax),
    model: ProfileModelSchema.nullable(),
    toolPermissions: z.array(ProfileToolNameSchema).max(FORGE_TOOL_NAMES.length),
    filesystem: ProfileFilesystemSchema,
    budgets: ProfileBudgetsSchema,
    maxConcurrentInstances: z
      .number()
      .int()
      .min(PROFILE_LIMITS.maxConcurrentInstancesMin)
      .max(PROFILE_LIMITS.maxConcurrentInstancesMax),
  })
  .strict()

/** Partial edit patch: same field rules, every field optional, unknown keys rejected. */
export const AgentProfilePatchSchema = AgentProfileDefinitionShapeSchema.partial().strict()

/** The user-editable part of a profile. Every version stores exactly this. */
export const AgentProfileDefinitionSchema = AgentProfileDefinitionShapeSchema.superRefine((profile, ctx) => {
    const seenTools = new Set<string>()
    profile.toolPermissions.forEach((tool, index) => {
      if (seenTools.has(tool)) {
        ctx.addIssue({ code: 'custom', path: ['toolPermissions', index], message: 'Duplicate tool.' })
      }
      seenTools.add(tool)
      if (!PROFILE_TOOL_CEILING.includes(tool)) {
        ctx.addIssue({
          code: 'custom',
          path: ['toolPermissions', index],
          message: `Tool "${tool}" exceeds the worker execution ceiling.`,
        })
      }
    })
    const seenSkills = new Set<string>()
    profile.skills.forEach((skill, index) => {
      const key = skill.toLowerCase()
      if (seenSkills.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['skills', index], message: 'Duplicate skill.' })
      }
      seenSkills.add(key)
    })
    const seenGlobs = new Set<string>()
    profile.filesystem.writableGlobs.forEach((glob, index) => {
      if (seenGlobs.has(glob)) {
        ctx.addIssue({
          code: 'custom',
          path: ['filesystem', 'writableGlobs', index],
          message: 'Duplicate glob.',
        })
      }
      seenGlobs.add(glob)
    })
    if (profile.filesystem.readOnly) {
      if (profile.filesystem.writableGlobs.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['filesystem', 'writableGlobs'],
          message: 'A read-only profile cannot declare writable globs.',
        })
      }
      profile.toolPermissions.forEach((tool, index) => {
        if (PROFILE_WRITE_TOOLS.includes(tool)) {
          ctx.addIssue({
            code: 'custom',
            path: ['toolPermissions', index],
            message: `A read-only profile cannot use "${tool}".`,
          })
        }
      })
    }
  })

export type AgentProfileDefinition = z.infer<typeof AgentProfileDefinitionSchema>

/** A profile at one version: its definition plus identity and head metadata. */
export const AgentProfileSchema = AgentProfileDefinitionShapeSchema.extend({
  id: AgentProfileIdSchema,
  version: z.number().int().min(1),
  status: AgentProfileStatusSchema,
  builtIn: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict()

export type AgentProfile = z.infer<typeof AgentProfileSchema>

export const AgentProfileVersionSummarySchema = z
  .object({
    profileId: AgentProfileIdSchema,
    version: z.number().int().min(1),
    name: z.string().min(1),
    role: AgentRoleSchema,
    definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
    createdAt: TimestampSchema,
  })
  .strict()

export type AgentProfileVersionSummary = z.infer<typeof AgentProfileVersionSummarySchema>

/**
 * Parses and normalizes a definition: tools are reordered into the canonical
 * order so semantically identical definitions hash identically.
 */
export function parseAgentProfileDefinition(input: unknown): AgentProfileDefinition {
  const parsed = AgentProfileDefinitionSchema.parse(input)
  return {
    ...parsed,
    toolPermissions: FORGE_TOOL_NAMES.filter((tool) => parsed.toolPermissions.includes(tool)),
  }
}

/** Defense-in-depth clamp used when reading budgets out of persisted snapshots. */
export function clampProfileBudgets(budgets: ProfileBudgets): ProfileBudgets {
  const clamp = (value: number, min: number, max: number) =>
    Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), min), max) : min
  return {
    tokenBudget: clamp(budgets.tokenBudget, 1, PROFILE_HARD_LIMITS.tokenBudget),
    timeoutMs: clamp(budgets.timeoutMs, 1_000, PROFILE_HARD_LIMITS.timeoutMs),
    maxRetries: clamp(budgets.maxRetries, 0, PROFILE_HARD_LIMITS.maxRetries),
  }
}

/** Deterministic JSON: object keys sorted, undefined members dropped. */
export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson cannot encode non-finite numbers.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  throw new TypeError(`canonicalJson cannot encode ${typeof value}.`)
}

export function definitionOf(profile: AgentProfile): AgentProfileDefinition {
  return {
    name: profile.name,
    role: profile.role,
    specialization: profile.specialization,
    systemInstructions: profile.systemInstructions,
    skills: [...profile.skills],
    model: profile.model ? { ...profile.model } : null,
    toolPermissions: [...profile.toolPermissions],
    filesystem: { writableGlobs: [...profile.filesystem.writableGlobs], readOnly: profile.filesystem.readOnly },
    budgets: { ...profile.budgets },
    maxConcurrentInstances: profile.maxConcurrentInstances,
  }
}
