import { z } from 'zod'
import {
  AgentProfilePatchSchema,
  PROFILE_LIMITS,
  definitionOf,
  newId,
  parseAgentProfileDefinition,
  type AgentProfile,
  type AgentProfileDefinition,
  type AgentProfileVersionSummary,
  type AssignmentEventListener,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type { ForgeDatabase } from '../../persistence/database'
import { canonicalSha256, type Repositories } from '../../persistence/repositories'
import { builtInProfileSeeds, type BuiltInProfileSeed } from './built-in-profiles'

export interface AgentProfileServiceOptions {
  database: ForgeDatabase
  repositories: Pick<Repositories, 'agentProfiles'>
  onEvent?: AssignmentEventListener
  now?: () => number
  /** Override for tests; defaults to the seeds derived from roles.ts. */
  builtInSeeds?: () => BuiltInProfileSeed[]
}

export interface SeedResult {
  created: string[]
  updated: string[]
  unchanged: string[]
}

function invalid(error: z.ZodError): ForgeErrorImpl {
  return new ForgeErrorImpl('INVALID_ARGUMENT', 'Agent profile is invalid.', {
    issues: error.issues.slice(0, 20).map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    })),
  })
}

function validate(input: unknown): AgentProfileDefinition {
  try {
    return parseAgentProfileDefinition(input)
  } catch (error) {
    if (error instanceof z.ZodError) throw invalid(error)
    throw error
  }
}

/**
 * Main-process service for user-defined Agent Profiles (templates).
 * Every edit creates a new immutable version; built-in profiles are seeded
 * from roles.ts and can only be duplicated, never edited in place.
 */
export class AgentProfileService {
  private readonly now: () => number

  constructor(private readonly options: AgentProfileServiceOptions) {
    this.now = options.now ?? Date.now
  }

  private get repo() {
    return this.options.repositories.agentProfiles
  }

  list(options: { includeArchived?: boolean } = {}): AgentProfile[] {
    return this.repo.list(options)
  }

  get(id: string): AgentProfile {
    const profile = this.repo.getById(id)
    if (!profile) throw new ForgeErrorImpl('NOT_FOUND', 'Agent profile does not exist.', { profileId: id })
    return profile
  }

  getVersion(id: string, version: number): AgentProfile {
    const profile = this.repo.getVersion(id, version)
    if (!profile) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Agent profile version does not exist.', { profileId: id, version })
    }
    return profile
  }

  listVersions(id: string): AgentProfileVersionSummary[] {
    this.get(id)
    return this.repo.listVersions(id)
  }

  create(input: unknown): AgentProfile {
    const definition = validate(input)
    const profile = this.repo.create(newId(), definition, false, this.now())
    this.emitVersion(profile)
    return profile
  }

  /**
   * Applies a partial edit and records it as a new immutable version. A
   * no-op edit (identical canonical definition) does not create a version.
   */
  update(id: string, patch: unknown): AgentProfile {
    const current = this.get(id)
    if (current.builtIn) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Built-in profiles cannot be edited. Duplicate it instead.', {
        profileId: id,
      })
    }
    if (current.status === 'archived') {
      throw new ForgeErrorImpl('CONFLICT', 'Archived profiles cannot be edited.', { profileId: id })
    }
    const parsedPatch = AgentProfilePatchSchema.safeParse(patch)
    if (!parsedPatch.success) throw invalid(parsedPatch.error)
    const definition = validate({ ...definitionOf(current), ...stripUndefined(parsedPatch.data) })
    if (canonicalSha256(definition) === this.repo.getDefinitionHash(id, current.version)) return current
    const updated = this.repo.appendVersion(id, definition, this.now())
    this.emitVersion(updated)
    return updated
  }

  /** Copies a profile (head or a specific version) into a new, editable user profile. */
  duplicate(id: string, options: { name?: string; version?: number } = {}): AgentProfile {
    const source = options.version === undefined ? this.get(id) : this.getVersion(id, options.version)
    const name = options.name ?? `${source.name} (copy)`.slice(0, PROFILE_LIMITS.nameMax)
    return this.create({ ...definitionOf(source), name })
  }

  archive(id: string): AgentProfile {
    return this.setStatus(id, 'archived')
  }

  unarchive(id: string): AgentProfile {
    return this.setStatus(id, 'active')
  }

  /**
   * Deletes a user profile with no assignment history. Profiles referenced
   * by any assignment are kept (archive them instead) so snapshots and
   * versions remain auditable.
   */
  delete(id: string): void {
    const profile = this.get(id)
    if (profile.builtIn) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Built-in profiles cannot be deleted.', { profileId: id })
    }
    if (this.repo.countReferences(id) > 0) {
      throw new ForgeErrorImpl('CONFLICT', 'Profile is referenced by task assignments; archive it instead.', {
        profileId: id,
      })
    }
    this.repo.delete(id)
  }

  /**
   * Idempotently seeds built-in profiles. Unchanged seeds are left alone; if
   * the code-defined definition changed, a new version is appended (older
   * versions are never mutated). Archive status is preserved.
   */
  seedBuiltIns(): SeedResult {
    const seeds = (this.options.builtInSeeds ?? builtInProfileSeeds)()
    const result: SeedResult = { created: [], updated: [], unchanged: [] }
    const emitted: AgentProfile[] = []
    this.options.database.transaction(() => {
      for (const seed of seeds) {
        const definition = validate(seed.definition)
        const existing = this.repo.getById(seed.id)
        if (!existing) {
          emitted.push(this.repo.create(seed.id, definition, true, this.now()))
          result.created.push(seed.id)
          continue
        }
        if (!existing.builtIn) {
          throw new ForgeErrorImpl('CONFLICT', 'A user profile occupies a built-in profile id.', { profileId: seed.id })
        }
        if (canonicalSha256(definition) === this.repo.getDefinitionHash(seed.id, existing.version)) {
          result.unchanged.push(seed.id)
          continue
        }
        emitted.push(this.repo.appendVersion(seed.id, definition, this.now()))
        result.updated.push(seed.id)
      }
    })
    for (const profile of emitted) this.emitVersion(profile)
    return result
  }

  private setStatus(id: string, status: 'active' | 'archived'): AgentProfile {
    const current = this.get(id)
    if (current.status === status) return current
    const updated = this.repo.setStatus(id, status, this.now())!
    this.options.onEvent?.({ type: 'profile:status_changed', profileId: id, status })
    return updated
  }

  private emitVersion(profile: AgentProfile): void {
    this.options.onEvent?.({
      type: 'profile:version_created',
      profileId: profile.id,
      version: profile.version,
      definitionHash: this.repo.getDefinitionHash(profile.id, profile.version)!,
      builtIn: profile.builtIn,
    })
  }
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined)) as Partial<T>
}
