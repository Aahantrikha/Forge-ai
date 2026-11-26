import { createHash } from 'node:crypto'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import {
  AgentProfileDefinitionSchema,
  AgentProfileSchema,
  AgentProfileVersionSummarySchema,
  canonicalJson,
  type AgentProfile,
  type AgentProfileDefinition,
  type AgentProfileStatus,
  type AgentProfileVersionSummary,
} from '../../../src/shared/domain'
import type { ForgeDatabase } from '../database'
import { now } from './helpers'

/** sha256 (hex) of the canonical JSON encoding of a value. */
export function canonicalSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

interface ProfileJoinRow {
  id: string
  head_version: number
  status: AgentProfileStatus
  built_in: number
  created_at: number
  updated_at: number
  version: number
  definition: string
  definition_hash: string
  version_created_at: number
}

interface VersionRow {
  profile_id: string
  version: number
  name: string
  role: string
  definition_hash: string
  created_at: number
}

const SELECT_JOIN = `
  SELECT p.id, p.head_version, p.status, p.built_in, p.created_at, p.updated_at,
         v.version, v.definition, v.definition_hash, v.created_at AS version_created_at
  FROM agent_profiles p
  JOIN agent_profile_versions v ON v.profile_id = p.id
`

function integrityFailure(row: ProfileJoinRow, reason: string): ForgeErrorImpl {
  return new ForgeErrorImpl('INTERNAL', 'Agent profile version failed integrity verification.', {
    profileId: row.id,
    version: row.version,
    reason,
  })
}

/**
 * Fail-closed read: the stored definition must still hash to definition_hash
 * and satisfy the full definition schema, including cross-field rules.
 * Note: the hash sits next to the data, so this detects corruption and
 * out-of-band edits that did not also recompute the hash; it is not
 * tamper-proofing against an attacker with full database write access.
 */
function map(row: ProfileJoinRow): AgentProfile {
  let raw: unknown
  try {
    raw = JSON.parse(row.definition)
  } catch {
    throw integrityFailure(row, 'unparseable_definition')
  }
  let hash: string
  try {
    hash = canonicalSha256(raw)
  } catch {
    throw integrityFailure(row, 'unencodable_definition')
  }
  if (hash !== row.definition_hash) throw integrityFailure(row, 'hash_mismatch')
  const parsed = AgentProfileDefinitionSchema.safeParse(raw)
  if (!parsed.success) throw integrityFailure(row, 'invalid_definition')
  const definition: AgentProfileDefinition = parsed.data
  return AgentProfileSchema.parse({
    ...definition,
    id: row.id,
    version: row.version,
    status: row.status,
    builtIn: row.built_in === 1,
    createdAt: row.created_at,
    updatedAt: row.version_created_at,
  })
}

/**
 * Persistence for Agent Profiles. A profile is a mutable head (status, head
 * version) over append-only, immutable version rows. Callers must pass
 * definitions already validated by parseAgentProfileDefinition.
 */
export class AgentProfileRepository {
  constructor(private readonly store: ForgeDatabase) {}

  getById(id: string): AgentProfile | null {
    const row = this.store.db
      .prepare(`${SELECT_JOIN} WHERE p.id = ? AND v.version = p.head_version`)
      .get(id) as ProfileJoinRow | undefined
    return row ? map(row) : null
  }

  /** A specific immutable version. Status and builtIn reflect the current head. */
  getVersion(id: string, version: number): AgentProfile | null {
    const row = this.store.db
      .prepare(`${SELECT_JOIN} WHERE p.id = ? AND v.version = ?`)
      .get(id, version) as ProfileJoinRow | undefined
    return row ? map(row) : null
  }

  getDefinitionHash(id: string, version: number): string | null {
    const row = this.store.db
      .prepare('SELECT definition_hash FROM agent_profile_versions WHERE profile_id = ? AND version = ?')
      .get(id, version) as { definition_hash: string } | undefined
    return row?.definition_hash ?? null
  }

  list(options: { includeArchived?: boolean } = {}): AgentProfile[] {
    const filter = options.includeArchived ? '' : "AND p.status = 'active'"
    const rows = this.store.db
      .prepare(`${SELECT_JOIN} WHERE v.version = p.head_version ${filter} ORDER BY p.built_in DESC, v.name ASC, p.id ASC`)
      .all() as ProfileJoinRow[]
    return rows.map(map)
  }

  listVersions(id: string): AgentProfileVersionSummary[] {
    const rows = this.store.db
      .prepare(
        'SELECT profile_id, version, name, role, definition_hash, created_at FROM agent_profile_versions WHERE profile_id = ? ORDER BY version ASC'
      )
      .all(id) as VersionRow[]
    return rows.map((row) =>
      AgentProfileVersionSummarySchema.parse({
        profileId: row.profile_id,
        version: row.version,
        name: row.name,
        role: row.role,
        definitionHash: row.definition_hash,
        createdAt: row.created_at,
      })
    )
  }

  /** Creates the head and version 1 atomically. */
  create(id: string, definition: AgentProfileDefinition, builtIn: boolean, timestamp = now()): AgentProfile {
    this.store.transaction(() => {
      this.store.db
        .prepare(
          "INSERT INTO agent_profiles (id, head_version, status, built_in, created_at, updated_at) VALUES (?, 1, 'active', ?, ?, ?)"
        )
        .run(id, builtIn ? 1 : 0, timestamp, timestamp)
      this.insertVersion(id, 1, definition, timestamp)
    })
    return this.getById(id)!
  }

  /** Appends version head+1 and advances the head. Older versions are untouched. */
  appendVersion(id: string, definition: AgentProfileDefinition, timestamp = now()): AgentProfile {
    this.store.transaction(() => {
      const head = this.store.db.prepare('SELECT head_version FROM agent_profiles WHERE id = ?').get(id) as
        | { head_version: number }
        | undefined
      if (!head) throw new Error(`Agent profile "${id}" does not exist.`)
      const next = head.head_version + 1
      this.insertVersion(id, next, definition, timestamp)
      this.store.db
        .prepare('UPDATE agent_profiles SET head_version = ?, updated_at = ? WHERE id = ?')
        .run(next, timestamp, id)
    })
    return this.getById(id)!
  }

  setStatus(id: string, status: AgentProfileStatus, timestamp = now()): AgentProfile | null {
    this.store.db.prepare('UPDATE agent_profiles SET status = ?, updated_at = ? WHERE id = ?').run(status, timestamp, id)
    return this.getById(id)
  }

  /** Number of task assignments (any status) referencing any version of the profile. */
  countReferences(id: string): number {
    const row = this.store.db
      .prepare('SELECT COUNT(*) AS count FROM task_assignments WHERE profile_id = ?')
      .get(id) as { count: number }
    return row.count
  }

  /**
   * Deletes a profile and all its versions. The composite foreign key from
   * task_assignments (ON DELETE RESTRICT) makes this fail if any version is
   * still referenced.
   */
  delete(id: string): void {
    this.store.transaction(() => {
      this.store.db.prepare('DELETE FROM agent_profile_versions WHERE profile_id = ?').run(id)
      this.store.db.prepare('DELETE FROM agent_profiles WHERE id = ?').run(id)
    })
  }

  private insertVersion(id: string, version: number, definition: AgentProfileDefinition, timestamp: number): void {
    this.store.db
      .prepare(
        `INSERT INTO agent_profile_versions (profile_id, version, name, role, definition, definition_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        version,
        definition.name,
        definition.role,
        canonicalJson(definition),
        canonicalSha256(definition),
        timestamp
      )
  }
}
