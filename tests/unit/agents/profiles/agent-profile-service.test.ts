import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../../../src/shared/domain'
import { canonicalSha256 } from '../../../../electron/persistence/repositories'
import { AgentProfileService } from '../../../../electron/agents/profiles/agent-profile-service'
import { builtInProfileSeeds } from '../../../../electron/agents/profiles/built-in-profiles'
import { withTempContext } from '../../../helpers'
import { definition, expectForgeError, harness } from './helpers'

describe('AgentProfileService', () => {
  it('creates a profile at version 1 with a stable definition hash', () => {
    withTempContext((context) => {
      const { profiles, events } = harness(context)
      const created = profiles.create(definition())
      expect(created).toMatchObject({ version: 1, status: 'active', builtIn: false, name: 'Payments Backend' })
      const [summary] = profiles.listVersions(created.id)
      expect(summary.definitionHash).toBe(canonicalSha256(definition()))
      expect(events).toContainEqual(expect.objectContaining({ type: 'profile:version_created', profileId: created.id, version: 1 }))
    })
  })

  it('rejects invalid definitions with INVALID_ARGUMENT', () => {
    withTempContext((context) => {
      const { profiles } = harness(context)
      expectForgeError(() => profiles.create(definition({ filesystem: { writableGlobs: ['/abs/**'], readOnly: false } })), 'INVALID_ARGUMENT')
      expectForgeError(() => profiles.create({ ...definition(), toolPermissions: ['bash'] }), 'INVALID_ARGUMENT')
      expectForgeError(
        () => profiles.create(definition({ budgets: { tokenBudget: 2_000_000, timeoutMs: 1_000, maxRetries: 0 } })),
        'INVALID_ARGUMENT'
      )
      expect(profiles.list()).toHaveLength(0)
    })
  })

  it('records every edit as a new immutable version and never mutates old versions', () => {
    withTempContext((context) => {
      const { profiles } = harness(context)
      const v1 = profiles.create(definition())
      const v1Snapshot = profiles.getVersion(v1.id, 1)
      const v2 = profiles.update(v1.id, { specialization: 'Refund flows', skills: ['refunds'] })
      expect(v2.version).toBe(2)
      expect(v2.specialization).toBe('Refund flows')
      expect(profiles.getVersion(v1.id, 1)).toEqual(v1Snapshot)
      expect(profiles.get(v1.id).version).toBe(2)
      expect(profiles.listVersions(v1.id).map((version) => version.version)).toEqual([1, 2])

      // No-op edit creates no version.
      expect(profiles.update(v1.id, { specialization: 'Refund flows' }).version).toBe(2)
      // Patch values are validated (unknown keys and widening rejected).
      expectForgeError(() => profiles.update(v1.id, { toolPermissions: ['webfetch'] }), 'INVALID_ARGUMENT')
      expectForgeError(() => profiles.update(v1.id, { builtIn: true }), 'INVALID_ARGUMENT')
      expectForgeError(
        () => profiles.update(v1.id, { filesystem: { writableGlobs: ['../x'], readOnly: false } }),
        'INVALID_ARGUMENT'
      )
      expect(profiles.get(v1.id).version).toBe(2)
    })
  })

  it('blocks direct SQL mutation of version rows', () => {
    withTempContext((context) => {
      const { profiles } = harness(context)
      const created = profiles.create(definition())
      expect(() =>
        context.database.db
          .prepare("UPDATE agent_profile_versions SET definition = '{}' WHERE profile_id = ?")
          .run(created.id)
      ).toThrow(/immutable/)
      expect(() =>
        context.database.db.prepare('UPDATE agent_profiles SET head_version = 7 WHERE id = ?').run(created.id)
      ).toThrow(/head/)
      expect(() =>
        context.database.db.prepare('UPDATE agent_profiles SET built_in = 1 WHERE id = ?').run(created.id)
      ).toThrow(/built_in/)
    })
  })

  it('fails closed on version rows whose hash or cross-field rules do not verify (review R4)', () => {
    withTempContext((context) => {
      const { profiles } = harness(context)
      const db = context.database.db
      const insert = db.prepare(
        'INSERT INTO agent_profile_versions (profile_id, version, name, role, definition, definition_hash, created_at) VALUES (?, 2, ?, ?, ?, ?, 0)'
      )

      // Hash mismatch on an otherwise valid definition.
      const a = profiles.create(definition({ name: 'A' }))
      const changed = definition({ name: 'A', maxConcurrentInstances: 8 })
      insert.run(a.id, changed.name, changed.role, canonicalJson(changed), canonicalSha256(definition({ name: 'A' })))
      db.prepare('UPDATE agent_profiles SET head_version = 2 WHERE id = ?').run(a.id)
      expect(expectForgeError(() => profiles.get(a.id), 'INTERNAL').details).toMatchObject({ reason: 'hash_mismatch' })
      expect(profiles.getVersion(a.id, 1).version).toBe(1)

      // Correct hash, but cross-field invalid (readOnly + write_file).
      const b = profiles.create(definition({ name: 'B' }))
      const invalid = { ...definition({ name: 'B' }), toolPermissions: ['read_file', 'write_file'], filesystem: { writableGlobs: [], readOnly: true } }
      insert.run(b.id, invalid.name, invalid.role, canonicalJson(invalid), canonicalSha256(invalid))
      db.prepare('UPDATE agent_profiles SET head_version = 2 WHERE id = ?').run(b.id)
      expect(expectForgeError(() => profiles.get(b.id), 'INTERNAL').details).toMatchObject({ reason: 'invalid_definition' })
      expectForgeError(() => profiles.list(), 'INTERNAL')
    })
  })

  it('archives, unarchives and refuses edits while archived', () => {
    withTempContext((context) => {
      const { profiles } = harness(context)
      const created = profiles.create(definition())
      expect(profiles.archive(created.id).status).toBe('archived')
      expect(profiles.list()).toHaveLength(0)
      expect(profiles.list({ includeArchived: true })).toHaveLength(1)
      expectForgeError(() => profiles.update(created.id, { name: 'X' }), 'CONFLICT')
      expect(profiles.unarchive(created.id).status).toBe('active')
    })
  })

  it('seeds built-ins idempotently; they cannot be edited or deleted, only duplicated', () => {
    withTempContext((context) => {
      const { profiles } = harness(context)
      const first = profiles.seedBuiltIns()
      expect(first.created.length).toBe(builtInProfileSeeds().length)
      const second = profiles.seedBuiltIns()
      expect(second).toEqual({ created: [], updated: [], unchanged: first.created })
      expect(context.database.db.prepare('SELECT COUNT(*) AS count FROM agent_profile_versions').get()).toEqual({
        count: first.created.length,
      })

      const backend = profiles.get('builtin:backend')
      expect(backend.builtIn).toBe(true)
      expectForgeError(() => profiles.update(backend.id, { name: 'Mine' }), 'PERMISSION_DENIED')
      expectForgeError(() => profiles.delete(backend.id), 'PERMISSION_DENIED')

      const copy = profiles.duplicate(backend.id, { name: 'My Backend' })
      expect(copy).toMatchObject({ builtIn: false, version: 1, name: 'My Backend', role: 'backend' })
      expect(copy.id).not.toBe(backend.id)
      expect(profiles.update(copy.id, { maxConcurrentInstances: 4 }).version).toBe(2)
      expect(profiles.get(backend.id).version).toBe(1)
    })
  })

  it('appends a new built-in version when the code definition changes, preserving the old one and archive status', () => {
    withTempContext((context) => {
      let seeds = builtInProfileSeeds().slice(0, 1)
      const service = new AgentProfileService({
        database: context.database,
        repositories: context.repositories,
        builtInSeeds: () => seeds,
      })
      service.seedBuiltIns()
      const id = seeds[0].id
      const original = service.getVersion(id, 1)
      service.archive(id)
      seeds = [{ id, definition: { ...seeds[0].definition, specialization: 'Changed in code' } }]
      expect(service.seedBuiltIns()).toEqual({ created: [], updated: [id], unchanged: [] })
      expect(service.get(id)).toMatchObject({ version: 2, specialization: 'Changed in code', status: 'archived' })
      expect(service.getVersion(id, 1).specialization).toBe(original.specialization)
    })
  })

  it('deletes unreferenced user profiles but refuses referenced ones', () => {
    withTempContext((context) => {
      const h = harness(context)
      const unused = h.profiles.create(definition({ name: 'Unused' }))
      h.profiles.delete(unused.id)
      expectForgeError(() => h.profiles.get(unused.id), 'NOT_FOUND')

      const used = h.profiles.create(definition({ name: 'Used' }))
      const task = h.task('Implement payments API')
      h.assignments.assignManual(task.id, used.id)
      expectForgeError(() => h.profiles.delete(used.id), 'CONFLICT')
      // Even bypassing the service, the composite FK keeps referenced versions.
      expect(() => context.repositories.agentProfiles.delete(used.id)).toThrow()
      expect(h.profiles.getVersion(used.id, 1)).toBeTruthy()
    })
  })
})
