import {
  DEFAULT_ASSIGNMENT_POLICY,
  PROFILE_FILE_WRITE_TOOLS,
  type AgentProfile,
  type AssignmentCandidate,
  type AssignmentPolicy,
  type Task,
  type TaskType,
} from '../../../src/shared/domain'

/** Task fields a ranker may use. Untrusted text: used only for keyword overlap. */
export type RankingTask = Pick<
  Task,
  'id' | 'objective' | 'description' | 'taskType' | 'fileOwnership' | 'expectedOutput' | 'acceptanceCriteria'
>

export interface RankingInput {
  task: RankingTask
  /** Planner's advisory role. Never an assignment. */
  suggestedRole: string | null
  /** Active profiles at their head version. */
  profiles: readonly AgentProfile[]
  /** Active assignment count per profile id within the task's workflow. */
  activeAssignments: ReadonlyMap<string, number>
}

/**
 * Ranks candidate profiles for a task. The deterministic implementation
 * below is the default; an LLM-backed ranker can implement the same contract
 * later. The assignment service re-validates every returned candidate
 * against the input set, so a ranker can reorder but never invent profiles.
 */
export interface AssignmentRanker {
  rank(input: RankingInput): AssignmentCandidate[]
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'will', 'should', 'must',
  'all', 'any', 'not', 'use', 'using', 'add', 'new', 'make', 'when', 'then', 'its', 'only', 'per',
  'you', 'your', 'our', 'their', 'have', 'has', 'can', 'each', 'files', 'file', 'code', 'task',
])

const MAX_TEXT_SCAN = 20_000

export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const raw of text.slice(0, MAX_TEXT_SCAN).toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue
    tokens.add(raw)
  }
  return tokens
}

/** Roles that naturally fit each task type (advisory scoring signal only). */
export const TASK_TYPE_ROLE_AFFINITY: Readonly<Record<TaskType, readonly string[]>> = Object.freeze({
  planning: ['architect'],
  research: ['research'],
  coding: ['frontend', 'backend', 'database'],
  testing: ['qa'],
  review: ['code-reviewer'],
  integration: ['backend', 'qa'],
})

function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        source += '.*'
        index += 1
        if (glob[index + 1] === '/') index += 1
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${source}$`)
}

/**
 * Heuristic coverage test used for ranking only (never for enforcement):
 * an ownership pattern is covered when a representative path built from it
 * matches the profile glob.
 */
export function globCovers(profileGlob: string, ownership: string): boolean {
  const representative = ownership.replace(/\*\*/g, 'x/y').replace(/\*/g, 'x').replace(/\?/g, 'x')
  return globToRegExp(profileGlob).test(representative)
}

function canWrite(profile: AgentProfile): boolean {
  return !profile.filesystem.readOnly && profile.toolPermissions.some((tool) => PROFILE_FILE_WRITE_TOOLS.includes(tool))
}

function profileTokens(profile: AgentProfile): Set<string> {
  return tokenize([profile.name, profile.role, profile.specialization, ...profile.skills].join(' '))
}

function taskTokens(task: RankingTask): Set<string> {
  return tokenize(
    [task.objective, task.description, task.expectedOutput, ...task.acceptanceCriteria, ...task.fileOwnership].join(' ')
  )
}

export function compareCandidates(
  a: AssignmentCandidate & { builtIn?: boolean },
  b: AssignmentCandidate & { builtIn?: boolean }
): number {
  if (b.score !== a.score) return b.score - a.score
  if (Boolean(a.builtIn) !== Boolean(b.builtIn)) return a.builtIn ? 1 : -1
  if (a.name !== b.name) return a.name < b.name ? -1 : 1
  return a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0
}

/** Deterministic, explainable scoring. Same input always yields the same order. */
export class DeterministicAssignmentRanker implements AssignmentRanker {
  rank(input: RankingInput): AssignmentCandidate[] {
    const words = taskTokens(input.task)
    const writesNeeded =
      input.task.fileOwnership.length > 0 || input.task.taskType === 'coding' || input.task.taskType === 'integration'
    const scored = input.profiles.map((profile) => {
      let score = 0
      const reasons: string[] = []

      if (input.suggestedRole !== null && profile.role === input.suggestedRole) {
        score += 40
        reasons.push(`Role "${profile.role}" matches the planner's suggested role.`)
      }
      if (TASK_TYPE_ROLE_AFFINITY[input.task.taskType].includes(profile.role)) {
        score += 10
        reasons.push(`Role "${profile.role}" suits ${input.task.taskType} tasks.`)
      }

      const overlap = [...profileTokens(profile)].filter((token) => words.has(token)).sort()
      if (overlap.length > 0) {
        score += Math.min(overlap.length * 4, 24)
        reasons.push(`Specialization/skills overlap: ${overlap.slice(0, 6).join(', ')}.`)
      }

      if (writesNeeded && !canWrite(profile)) {
        score -= 30
        reasons.push('Profile is read-only but the task modifies files.')
      } else if (input.task.fileOwnership.length > 0 && canWrite(profile)) {
        const globs = profile.filesystem.writableGlobs
        if (globs.length === 0) {
          score += 10
          reasons.push('Profile does not narrow writes beyond task file ownership.')
        } else {
          const covered = input.task.fileOwnership.filter((owned) => globs.some((glob) => globCovers(glob, owned)))
          if (covered.length === input.task.fileOwnership.length) {
            score += 15
            reasons.push('Writable scope covers all task-owned files.')
          } else if (covered.length > 0) {
            score += 5
            reasons.push(`Writable scope covers ${covered.length}/${input.task.fileOwnership.length} task-owned paths.`)
          } else {
            score -= 10
            reasons.push('Writable scope does not cover the task-owned files.')
          }
        }
      }

      const active = input.activeAssignments.get(profile.id) ?? 0
      if (active >= profile.maxConcurrentInstances) {
        score -= 5
        reasons.push(`At capacity: ${active} active assignment(s) in this workflow (limit ${profile.maxConcurrentInstances}).`)
      } else {
        reasons.push(`Available: ${active}/${profile.maxConcurrentInstances} active assignment(s) in this workflow.`)
      }

      return {
        profileId: profile.id,
        version: profile.version,
        name: profile.name,
        role: profile.role,
        score,
        reasons,
        builtIn: profile.builtIn,
      }
    })
    return scored.sort(compareCandidates).map((candidate) => ({
      profileId: candidate.profileId,
      version: candidate.version,
      name: candidate.name,
      role: candidate.role,
      score: candidate.score,
      reasons: candidate.reasons,
    }))
  }
}

export interface PolicyEvaluationInput {
  policy: AssignmentPolicy
  suggestedRole: string | null
  /** Profiles referenced by the allow-list, looked up by id (null if missing). */
  allowedProfiles: ReadonlyMap<string, AgentProfile | null>
  /** Automatic assignments already active per profile in the workflow. */
  automaticCounts: ReadonlyMap<string, number>
}

export interface PolicyEvaluation {
  eligible: AgentProfile[]
  reasons: string[]
}

/**
 * Filters the policy allow-list down to profiles automatic assignment may
 * use for one task. Never widens: only allow-listed, active profiles under
 * their per-profile cap (and matching role when required) survive.
 */
export function eligibleProfilesForPolicy(input: PolicyEvaluationInput): PolicyEvaluation {
  const { policy } = input
  if (policy.mode !== 'automatic') {
    return { eligible: [], reasons: [`Assignment policy mode is "${policy.mode}"; automatic assignment is disabled.`] }
  }
  if (policy.allowedProfileIds.length === 0) {
    return { eligible: [], reasons: ['Assignment policy allow-list is empty.'] }
  }
  if (policy.requireRoleMatch && input.suggestedRole === null) {
    return { eligible: [], reasons: ['Policy requires a role match but the task has no planner-suggested role.'] }
  }
  const reasons: string[] = []
  const eligible: AgentProfile[] = []
  for (const id of new Set(policy.allowedProfileIds)) {
    const profile = input.allowedProfiles.get(id) ?? null
    if (!profile) {
      reasons.push(`Allowed profile "${id}" does not exist.`)
      continue
    }
    if (profile.status !== 'active') {
      reasons.push(`Allowed profile "${profile.name}" is archived.`)
      continue
    }
    if (policy.requireRoleMatch && profile.role !== input.suggestedRole) {
      reasons.push(`Profile "${profile.name}" role "${profile.role}" does not match suggested role "${input.suggestedRole}".`)
      continue
    }
    const used = input.automaticCounts.get(profile.id) ?? 0
    if (used >= policy.maxAutoAssignmentsPerProfile) {
      reasons.push(
        `Profile "${profile.name}" reached the policy cap of ${policy.maxAutoAssignmentsPerProfile} automatic assignment(s).`
      )
      continue
    }
    eligible.push(profile)
  }
  if (eligible.length === 0 && reasons.length === 0) reasons.push('No allowed profile is eligible.')
  return { eligible, reasons }
}

/** Optional caller restriction applied on top of the stored policy. */
export type PolicyNarrowing = Partial<AssignmentPolicy>

const MODE_STRICTNESS: Record<AssignmentPolicy['mode'], number> = { automatic: 0, assisted: 1, manual: 2 }

/**
 * Combines the stored user policy with a caller restriction so the result is
 * never wider than the stored policy: the stricter mode wins, allow-lists
 * are intersected (stored order kept), requireRoleMatch is OR-ed and the
 * per-profile cap is the minimum.
 */
export function narrowPolicy(stored: AssignmentPolicy, narrowing?: PolicyNarrowing): AssignmentPolicy {
  if (!narrowing) return { ...stored, allowedProfileIds: [...stored.allowedProfileIds] }
  const mode =
    narrowing.mode !== undefined && MODE_STRICTNESS[narrowing.mode] > MODE_STRICTNESS[stored.mode]
      ? narrowing.mode
      : stored.mode
  const allowedProfileIds =
    narrowing.allowedProfileIds === undefined
      ? [...stored.allowedProfileIds]
      : stored.allowedProfileIds.filter((id) => narrowing.allowedProfileIds!.includes(id))
  return {
    mode,
    allowedProfileIds,
    requireRoleMatch: stored.requireRoleMatch || narrowing.requireRoleMatch === true,
    maxAutoAssignmentsPerProfile:
      narrowing.maxAutoAssignmentsPerProfile === undefined
        ? stored.maxAutoAssignmentsPerProfile
        : Math.min(stored.maxAutoAssignmentsPerProfile, narrowing.maxAutoAssignmentsPerProfile),
  }
}

export { DEFAULT_ASSIGNMENT_POLICY }
