/**
 * Regression tests from the independent QA review of task D1, copied from the
 * reviewer's tests/review/d1-profiles.review.test.ts. The reviewer asserted
 * the EXPECTED (correct) behaviour, so the assertions are unchanged; only the
 * import paths were adapted. All tests use temporary databases.
 */
import { describe, expect, it } from 'vitest'
import { AgentProfileDefinitionSchema, canonicalJson, type AssignmentPolicy } from '../../../../src/shared/domain'
import { canonicalSha256 } from '../../../../electron/persistence/repositories'
import { withTempContext } from '../../../helpers'
import { definition, harness } from './helpers'

const automatic = (allowedProfileIds: string[]): AssignmentPolicy => ({
  mode: 'automatic',
  allowedProfileIds,
  requireRoleMatch: false,
  maxAutoAssignmentsPerProfile: 10,
})

describe('D1 review findings', () => {
  it('[MAJOR R1] a readOnly profile must not be granted run_command (shell can mutate the worktree)', () => {
    const readOnlyWithShell = definition({
      toolPermissions: ['read_file', 'run_command'],
      filesystem: { writableGlobs: [], readOnly: true },
    })
    // Expected: rejected (or readOnly semantics explicitly cover run_command).
    expect(AgentProfileDefinitionSchema.safeParse(readOnlyWithShell).success).toBe(false)
  })

  it('[MINOR R2] a stored workflow policy of mode "manual" must not be bypassed by an ad-hoc policy argument', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Add payments IPC handler', { role: 'backend' })
      // The user explicitly disables automatic assignment for this workflow.
      h.assignments.setPolicy(h.workflowId, { ...automatic([profile.id]), mode: 'manual' })
      // A caller passes its own, unpersisted policy.
      h.assignments.autoAssign(h.workflowId, automatic([profile.id]))
      // Expected: the user-defined workflow policy wins; nothing is auto-assigned.
      expect(h.assignments.getActiveAssignment(task.id)).toBeNull()
    })
  })

  it('[MINOR R3] assignment history rows must not be deletable (append-only audit trail)', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      h.assignments.assignManual(task.id, profile.id)
      h.assignments.revoke(task.id, 'audit me')
      // Expected: a guard (trigger) blocks DELETE like it blocks UPDATE.
      expect(() => context.database.db.prepare('DELETE FROM task_assignments').run()).toThrow()
    })
  })

  it('[MINOR R4] a profile version whose stored definition no longer matches its definition_hash must not be snapshotted', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      // Out-of-band row: cross-field-invalid definition (readOnly + write_file) and a hash
      // that does not match it. INSERT is not blocked by the UPDATE-only trigger.
      const tampered = { ...definition(), toolPermissions: ['read_file', 'write_file'], filesystem: { writableGlobs: [], readOnly: true } }
      context.database.db
        .prepare(
          'INSERT INTO agent_profile_versions (profile_id, version, name, role, definition, definition_hash, created_at) VALUES (?, 2, ?, ?, ?, ?, 0)'
        )
        .run(profile.id, tampered.name, tampered.role, canonicalJson(tampered), canonicalSha256(definition()))
      context.database.db.prepare('UPDATE agent_profiles SET head_version = 2 WHERE id = ?').run(profile.id)
      const task = h.task('Implement payments API')
      // Expected: integrity/cross-field validation on read refuses to freeze this version.
      expect(() => h.assignments.assignManual(task.id, profile.id)).toThrow()
    })
  })
})
