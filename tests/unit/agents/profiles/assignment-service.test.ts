import { describe, expect, it } from 'vitest'
import { TaskAssignmentSchema, canonicalJson, type AssignmentPolicy } from '../../../../src/shared/domain'
import { canonicalSha256, hashProfileSnapshot } from '../../../../electron/persistence/repositories'
import { AssignmentService, createAssignmentLookup } from '../../../../electron/agents/profiles/assignment-service'
import { computeEffectivePermissions } from '../../../../electron/agents/profiles/effective-permissions'
import { isWritableUnderNarrowing } from '../../../../electron/opencode/forge-tools'
import { ExecutionStartApprovals } from '../../../../electron/orchestration/execution-start-gate'
import { withTempContext } from '../../../helpers'
import { definition, expectForgeError, harness, type Harness } from './helpers'

function auto(h: Harness, policy: AssignmentPolicy) {
  h.assignments.setPolicy(h.workflowId, policy)
  return h.assignments.autoAssign(h.workflowId)
}

function automatic(overrides: Partial<AssignmentPolicy> = {}): AssignmentPolicy {
  return { mode: 'automatic', allowedProfileIds: [], requireRoleMatch: false, maxAutoAssignmentsPerProfile: 10, ...overrides }
}

describe('AssignmentService — manual', () => {
  it('creates an active manual assignment with a frozen, hashed snapshot of the exact version', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API', { role: 'backend' })
      const assignment = h.assignments.assignManual(task.id, profile.id)

      expect(TaskAssignmentSchema.safeParse(assignment).success).toBe(true)
      expect(assignment).toMatchObject({
        taskId: task.id,
        workflowId: h.workflowId,
        profileId: profile.id,
        profileVersion: 1,
        mode: 'manual',
        source: 'user',
        actor: 'user',
        status: 'active',
        suggestedRole: 'backend',
        supersededAt: null,
      })
      expect(assignment.profileSnapshot.profile).toEqual(h.profiles.getVersion(profile.id, 1))
      expect(assignment.profileSnapshot.hash).toBe(canonicalSha256(assignment.profileSnapshot.profile))
      expect(h.events).toContainEqual(
        expect.objectContaining({ type: 'assignment:created', assignmentId: assignment.id, snapshotHash: assignment.profileSnapshot.hash })
      )
    })
  })

  it('keeps the snapshot and hash stable after the profile is edited and archived', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      const assignment = h.assignments.assignManual(task.id, profile.id)
      const storedSnapshot = (
        context.database.db.prepare('SELECT profile_snapshot FROM task_assignments WHERE id = ?').get(assignment.id) as {
          profile_snapshot: string
        }
      ).profile_snapshot

      h.profiles.update(profile.id, { systemInstructions: 'Totally different', maxConcurrentInstances: 8 })
      h.profiles.archive(profile.id)

      const reread = h.assignments.getActiveAssignment(task.id)!
      expect(reread.profileVersion).toBe(1)
      expect(reread.profileSnapshot).toEqual(assignment.profileSnapshot)
      expect(reread.profileSnapshot.profile.status).toBe('active')
      expect(canonicalJson(reread.profileSnapshot.profile)).toBe(storedSnapshot)
      expect(hashProfileSnapshot(reread.profileSnapshot.profile)).toBe(assignment.profileSnapshot.hash)
    })
  })

  it('detects tampered snapshots on read', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      h.assignments.assignManual(task.id, profile.id)
      // The guard trigger forbids even this; drop it to simulate out-of-band tampering.
      context.database.db.exec('DROP TRIGGER trg_task_assignments_immutable')
      context.database.db
        .prepare("UPDATE task_assignments SET profile_snapshot = replace(profile_snapshot, '\"maxConcurrentInstances\":2', '\"maxConcurrentInstances\":8')")
        .run()
      expectForgeError(() => h.assignments.getActiveAssignment(task.id), 'INTERNAL')
    })
  })

  it('supersedes on re-assignment and preserves full history; exactly one active', () => {
    withTempContext((context) => {
      const h = harness(context)
      const a = h.profiles.create(definition({ name: 'A' }))
      const b = h.profiles.create(definition({ name: 'B' }))
      const task = h.task('Implement payments API')
      const first = h.assignments.assignManual(task.id, a.id)
      // Same profile/version/mode is refused explicitly (review N2); nothing is dropped silently.
      const conflict = expectForgeError(() => h.assignments.assignManual(task.id, a.id, 'user', { rationale: 'again' }), 'CONFLICT')
      expect(conflict.details).toMatchObject({ assignmentId: first.id })
      expect(h.assignments.getHistory(task.id)).toHaveLength(1)
      const second = h.assignments.assignManual(task.id, b.id, 'user', { rationale: 'B is better suited.' })

      const history = h.assignments.getHistory(task.id)
      expect(history.map((entry) => [entry.id, entry.status])).toEqual([
        [first.id, 'superseded'],
        [second.id, 'active'],
      ])
      expect(history[0]).toMatchObject({ supersededBy: second.id, profileId: a.id })
      expect(history[0].supersededAt).not.toBeNull()
      expect(history[0].profileSnapshot).toEqual(first.profileSnapshot)
      expect(second.rationale).toBe('B is better suited.')
      expect(h.assignments.listAssignments(h.workflowId)).toHaveLength(2)
      expect(h.assignments.listAssignments(h.workflowId, { activeOnly: true })).toEqual([second])
    })
  })

  it('pins a specific older version when requested', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      h.profiles.update(profile.id, { specialization: 'v2' })
      const task = h.task('Implement payments API')
      const assignment = h.assignments.assignManual(task.id, profile.id, 'user', { version: 1 })
      expect(assignment.profileVersion).toBe(1)
      expect(assignment.profileSnapshot.profile.specialization).toBe(definition().specialization)
      expectForgeError(() => h.assignments.assignManual(task.id, profile.id, 'user', { version: 9 }), 'NOT_FOUND')
    })
  })

  it('refuses assignment for running, completed and otherwise non-assignable tasks', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      for (const status of ['running', 'completed', 'failed', 'cancelled', 'assigned', 'review'] as const) {
        const task = h.task(`Task ${status}`)
        context.repositories.tasks.update(task.id, { status })
        expectForgeError(() => h.assignments.assignManual(task.id, profile.id), 'CONFLICT')
        expect(h.assignments.getHistory(task.id)).toHaveLength(0)
      }
      const ready = h.task('Ready task')
      context.repositories.tasks.update(ready.id, { status: 'ready' })
      expect(h.assignments.assignManual(ready.id, profile.id).status).toBe('active')
    })
  })

  it('refuses revocation and re-assignment once the task is running', () => {
    withTempContext((context) => {
      const h = harness(context)
      const a = h.profiles.create(definition({ name: 'A' }))
      const b = h.profiles.create(definition({ name: 'B' }))
      const task = h.task('Implement payments API')
      const assignment = h.assignments.assignManual(task.id, a.id)
      context.repositories.tasks.update(task.id, { status: 'running' })
      expectForgeError(() => h.assignments.assignManual(task.id, b.id), 'CONFLICT')
      expectForgeError(() => h.assignments.revoke(task.id, 'changed mind'), 'CONFLICT')
      expect(h.assignments.getActiveAssignment(task.id)?.id).toBe(assignment.id)
    })
  })

  it('refuses assignment when the workflow is not awaiting_approval/executing/paused', () => {
    withTempContext((context) => {
      const h = harness(context, { workflowStatus: 'planning' })
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      expectForgeError(() => h.assignments.assignManual(task.id, profile.id), 'CONFLICT')
      for (const status of ['executing', 'paused'] as const) {
        context.repositories.workflows.update(h.workflowId, { status })
        expect(h.assignments.assignManual(task.id, profile.id).status).toBe('active')
        h.assignments.revoke(task.id, 'reset')
      }
      for (const status of ['completed', 'cancelled', 'failed', 'integration_review'] as const) {
        context.repositories.workflows.update(h.workflowId, { status })
        expectForgeError(() => h.assignments.assignManual(task.id, profile.id), 'CONFLICT')
      }
    })
  })

  it('refuses archived profiles, unknown profiles and invalid actors', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      expectForgeError(() => h.assignments.assignManual(task.id, 'missing'), 'NOT_FOUND')
      expectForgeError(() => h.assignments.assignManual(task.id, profile.id, ''), 'INVALID_ARGUMENT')
      expectForgeError(() => h.assignments.assignManual('missing-task', profile.id), 'NOT_FOUND')
      h.profiles.archive(profile.id)
      expectForgeError(() => h.assignments.assignManual(task.id, profile.id), 'CONFLICT')
    })
  })

  it('revokes with a recorded reason and keeps the row', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      const assignment = h.assignments.assignManual(task.id, profile.id)
      expectForgeError(() => h.assignments.revoke(task.id, '   '), 'INVALID_ARGUMENT')
      const revoked = h.assignments.revoke(task.id, 'Wrong specialist')
      expect(revoked).toMatchObject({ id: assignment.id, status: 'revoked', statusReason: 'user: Wrong specialist' })
      expect(h.assignments.getActiveAssignment(task.id)).toBeNull()
      expect(h.assignments.getHistory(task.id)).toHaveLength(1)
      expectForgeError(() => h.assignments.revoke(task.id, 'again'), 'NOT_FOUND')
      expect(h.events).toContainEqual(expect.objectContaining({ type: 'assignment:revoked', assignmentId: assignment.id }))
    })
  })
})

describe('AssignmentService — writable scope preflight', () => {
  it('accepts compatible and unrestricted scopes without broadening task ownership', () => {
    withTempContext((context) => {
      const h = harness(context)
      const compatible = h.profiles.create(definition({ filesystem: { writableGlobs: ['src/backend/**'], readOnly: false } }))
      const unrestricted = h.profiles.create(definition({ name: 'Unrestricted writer', filesystem: { writableGlobs: [], readOnly: false } }))
      const task = h.task('Implement the docs page', { fileOwnership: ['docs/**'] })
      const compatibleTask = h.task('Implement backend handler', { fileOwnership: ['src/backend/**'] })

      const compatibleAssignment = h.assignments.assignManual(compatibleTask.id, compatible.id)
      const unrestrictedAssignment = h.assignments.assignManual(task.id, unrestricted.id)
      expect(computeEffectivePermissions(compatibleAssignment.profileSnapshot.profile, compatibleTask).writableOwnership).toEqual([
        'src/backend/**',
      ])
      expect(computeEffectivePermissions(unrestrictedAssignment.profileSnapshot.profile, task).writableOwnership).toEqual(['docs/**'])
    })
  })

  it('accepts a real but unrepresentable glob overlap and leaves both runtime constraints intact', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition({ filesystem: { writableGlobs: ['electron/api/**'], readOnly: false } }))
      const task = h.task('Implement typed Electron handlers', { fileOwnership: ['electron/**/*.ts'] })

      const assignment = h.assignments.assignManual(task.id, profile.id)
      const permissions = computeEffectivePermissions(assignment.profileSnapshot.profile, task)
      expect(permissions.writableScopeConflict).toBeNull()
      expect(permissions.writableOwnership).toEqual(['electron/**/*.ts'])
      expect(permissions.narrowing.writableGlobSets).toEqual([['electron/**/*.ts'], ['electron/api/**']])
      expect(isWritableUnderNarrowing('electron/api/handler.ts', permissions.narrowing)).toBe(true)
      expect(isWritableUnderNarrowing('electron/auth/handler.ts', permissions.narrowing)).toBe(false)
    })
  })

  it('rejects disjoint scoped assignments before writing assignment history or emitting events', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition({ filesystem: { writableGlobs: ['electron/**'], readOnly: false } }))
      const task = h.task('Implement the docs page', { fileOwnership: ['docs/**'] })

      const error = expectForgeError(() => h.assignments.assignManual(task.id, profile.id), 'INVALID_ARGUMENT')
      expect(error.details).toMatchObject({ taskId: task.id, profileId: profile.id })
      expect(h.assignments.getHistory(task.id)).toEqual([])
      expect(h.events.some((event) => event.type === 'assignment:created' && event.taskId === task.id)).toBe(false)
    })
  })

  it('rejects a malformed-only nonempty profile scope before assignment persistence', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const malformed = { ...profile, filesystem: { ...profile.filesystem, writableGlobs: ['../outside/**'] } }
      const repository = context.repositories.agentProfiles
      const getById = repository.getById.bind(repository)
      repository.getById = (profileId) => (profileId === profile.id ? malformed : getById(profileId))
      const task = h.task('Implement the docs page', { fileOwnership: ['docs/**'] })

      const error = expectForgeError(() => h.assignments.assignManual(task.id, profile.id), 'INVALID_ARGUMENT')
      expect(error.details?.scopeConflict).toContain('invalid writable globs')
      expect(h.assignments.getHistory(task.id)).toEqual([])
      expect(h.events.some((event) => event.type === 'assignment:created' && event.taskId === task.id)).toBe(false)
    })
  })

  it('keeps read-only assignments non-writable and does not invent a writable intersection', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition({
        toolPermissions: ['read_file'],
        filesystem: { writableGlobs: [], readOnly: true },
      }))
      const task = h.task('Review the docs page', { taskType: 'review', fileOwnership: ['docs/**'] })

      const assignment = h.assignments.assignManual(task.id, profile.id)
      const permissions = computeEffectivePermissions(assignment.profileSnapshot.profile, task)
      expect(permissions.readOnly).toBe(true)
      expect(permissions.writableOwnership).toEqual([])
      expect(permissions.forgeTools).not.toContain('write_file')
      expect(permissions.writableScopeConflict).toBeNull()
    })
  })

  it('blocks a legacy incompatible assignment before execution-start approval', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition({ filesystem: { writableGlobs: ['electron/**'], readOnly: false } }))
      const task = h.task('Implement the docs page', { fileOwnership: ['docs/**'] })
      context.repositories.taskAssignments.insert({
        id: 'legacy-incompatible-assignment',
        workflowId: h.workflowId,
        taskId: task.id,
        profile,
        mode: 'manual',
        source: 'user',
        actor: 'user',
        rationale: 'Preflight regression fixture.',
        suggestedRole: 'backend',
      })
      const approvals = new ExecutionStartApprovals({
        database: context.database,
        repositories: context.repositories,
        events: context.events,
        review: {
          loadCurrentPlan: () => ({ workflow: {} as never, artifact: {} as never, plan: {} as never, fingerprint: 'fingerprint' }),
        },
      })

      const error = expectForgeError(() => approvals.currentBinding(h.workflowId), 'CONFLICT')
      expect(error.details).toMatchObject({ taskId: task.id, profileId: profile.id })
      expect(approvals.isApproved(h.workflowId)).toBe(false)
      expect(context.repositories.approvals.listByWorkflow(h.workflowId)).toEqual([])
    })
  })

  it('removes incompatible candidates from suggestions and automatic assignment', () => {
    withTempContext((context) => {
      const h = harness(context)
      h.profiles.seedBuiltIns()
      const compatible = h.profiles.create(definition({
        name: 'Docs writer',
        filesystem: { writableGlobs: ['docs/**'], readOnly: false },
      }))
      const incompatible = h.profiles.create(definition({
        name: 'Electron writer',
        filesystem: { writableGlobs: ['electron/**'], readOnly: false },
      }))
      const task = h.task('Implement docs/hello.md', { role: 'backend', fileOwnership: ['docs/**'] })

      const suggestions = h.assignments.suggest(task.id).map((candidate) => candidate.profileId)
      expect(suggestions).toContain(compatible.id)
      expect(suggestions).not.toContain(incompatible.id)
      const result = auto(h, automatic({ allowedProfileIds: [incompatible.id, compatible.id] }))
      expect(result.assigned.map((assignment) => assignment.profileId)).toEqual([compatible.id])
      expect(result.unassigned).toEqual([])
    })
  })
})

describe('AssignmentService — database invariants', () => {
  it('enforces one active assignment per task at the SQL level', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      const assignment = h.assignments.assignManual(task.id, profile.id)
      expect(() =>
        context.repositories.taskAssignments.insert({
          id: 'second-active',
          workflowId: h.workflowId,
          taskId: task.id,
          profile: assignment.profileSnapshot.profile,
          mode: 'automatic',
          source: 'policy',
          actor: 'policy',
          rationale: 'bypass',
          suggestedRole: null,
        })
      ).toThrow(/UNIQUE/)
    })
  })

  it('forbids rewriting assignment rows or reactivating ended ones', () => {
    withTempContext((context) => {
      const h = harness(context)
      const a = h.profiles.create(definition({ name: 'A' }))
      const b = h.profiles.create(definition({ name: 'B' }))
      const task = h.task('Implement payments API')
      const first = h.assignments.assignManual(task.id, a.id)
      const db = context.database.db
      expect(() => db.prepare("UPDATE task_assignments SET rationale = 'x' WHERE id = ?").run(first.id)).toThrow(/immutable/)
      expect(() => db.prepare("UPDATE task_assignments SET profile_snapshot = '{}' WHERE id = ?").run(first.id)).toThrow(/immutable/)
      h.assignments.assignManual(task.id, b.id)
      expect(() =>
        db.prepare("UPDATE task_assignments SET status = 'active', superseded_at = NULL WHERE id = ?").run(first.id)
      ).toThrow()
      expect(() =>
        db.prepare("UPDATE task_assignments SET mode = 'manual', source = 'policy' WHERE id = ?").run(first.id)
      ).toThrow()
    })
  })
})

describe('AssignmentService — assisted', () => {
  it('ranks deterministically by role match, keyword overlap and write scope, with reasons', () => {
    withTempContext((context) => {
      const h = harness(context)
      h.profiles.seedBuiltIns()
      const payments = h.profiles.create(definition())
      const task = h.task('Add payments IPC handler', {
        role: 'backend',
        description: 'Wire the payments service through electron IPC',
        fileOwnership: ['electron/payments/**'],
      })
      const first = h.assignments.suggest(task.id)
      const second = h.assignments.suggest(task.id)
      expect(second).toEqual(first)
      expect(first[0].profileId).toBe(payments.id)
      expect(first[1].profileId).toBe('builtin:backend')
      expect(first[0].reasons.join(' ')).toMatch(/suggested role/)
      expect(first[0].reasons.join(' ')).toMatch(/payments/)
      const architect = first.find((candidate) => candidate.profileId === 'builtin:architect')!
      expect(architect.reasons.join(' ')).toMatch(/read-only/)
      expect(architect.score).toBeLessThan(first[0].score)
      expect(h.assignments.suggest(task.id, { limit: 2 })).toHaveLength(2)
      // Suggesting never assigns.
      expect(h.assignments.getActiveAssignment(task.id)).toBeNull()
    })
  })

  it('records acceptance as assisted / ai_suggestion_accepted with the suggestion rationale', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Add payments IPC handler', { role: 'backend' })
      const [top] = h.assignments.suggest(task.id)
      const accepted = h.assignments.acceptSuggestion(task.id, top.profileId, 'user', { version: top.version })
      expect(accepted).toMatchObject({ mode: 'assisted', source: 'ai_suggestion_accepted', profileId: profile.id, actor: 'user' })
      expect(accepted.rationale).toMatch(/User accepted suggestion/)
    })
  })

  it('rejects accepting archived/unknown profiles or a stale suggested version', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Add payments IPC handler')
      expectForgeError(() => h.assignments.acceptSuggestion(task.id, 'nope'), 'CONFLICT')
      const [top] = h.assignments.suggest(task.id)
      h.profiles.update(profile.id, { specialization: 'changed' })
      expectForgeError(() => h.assignments.acceptSuggestion(task.id, top.profileId, 'user', { version: top.version }), 'CONFLICT')
      h.profiles.archive(profile.id)
      expectForgeError(() => h.assignments.acceptSuggestion(task.id, profile.id), 'CONFLICT')
    })
  })
})

describe('AssignmentService — automatic within policy', () => {
  it('never replaces an existing manual (or any active) assignment', () => {
    withTempContext((context) => {
      const h = harness(context)
      const userPick = h.profiles.create(definition({ name: 'User pick' }))
      const policyPick = h.profiles.create(definition({ name: 'Policy pick', specialization: 'payments payments ipc' }))
      const manualTask = h.task('Add payments IPC handler', { role: 'backend' })
      const assistedTask = h.task('Add payments refunds', { role: 'backend' })
      const freeTask = h.task('Add payments receipts', { role: 'backend' })
      const manual = h.assignments.assignManual(manualTask.id, userPick.id)
      const assisted = h.assignments.acceptSuggestion(assistedTask.id, userPick.id)

      const result = auto(h, automatic({ allowedProfileIds: [policyPick.id] }))
      expect(result.assigned.map((entry) => entry.taskId)).toEqual([freeTask.id])
      expect(result.skipped.map((entry) => entry.taskId).sort()).toEqual([manualTask.id, assistedTask.id].sort())
      expect(result.skipped[0].reasons[0]).toMatch(/never replaces/)
      expect(h.assignments.getActiveAssignment(manualTask.id)).toEqual(manual)
      expect(h.assignments.getActiveAssignment(assistedTask.id)).toEqual(assisted)
      expect(h.assignments.getHistory(manualTask.id)).toHaveLength(1)

      // Running it again changes nothing.
      const again = auto(h, automatic({ allowedProfileIds: [policyPick.id] }))
      expect(again.assigned).toHaveLength(0)
      expect(again.skipped).toHaveLength(3)
    })
  })

  it('assigns only allow-listed profiles and records why', () => {
    withTempContext((context) => {
      const h = harness(context)
      h.profiles.seedBuiltIns()
      const allowed = h.profiles.create(definition({ name: 'Allowed', specialization: 'generic work', skills: [] }))
      h.profiles.create(definition({ name: 'Better but not allowed' }))
      const task = h.task('Add payments IPC handler', { role: 'backend' })
      const result = auto(h, automatic({ allowedProfileIds: [allowed.id] }))
      expect(result.assigned).toHaveLength(1)
      expect(result.assigned[0]).toMatchObject({
        taskId: task.id,
        profileId: allowed.id,
        mode: 'automatic',
        source: 'policy',
        actor: 'policy',
        suggestedRole: 'backend',
      })
      expect(result.assigned[0].rationale).toMatch(/Automatic assignment within the stored workflow policy/)
      expect(result.assigned[0].rationale).toContain(`allowedProfileIds [${allowed.id}]`)
      expect(result.assigned[0].rationale).toMatch(/Allowed/)
    })
  })

  it('returns unassigned tasks with reasons for empty allow-lists, disabled modes and missing profiles', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Add payments IPC handler', { role: 'backend' })

      let result = auto(h, automatic())
      expect(result.unassigned).toEqual([{ taskId: task.id, reasons: ['Assignment policy allow-list is empty.'] }])

      result = auto(h, automatic({ mode: 'manual', allowedProfileIds: [profile.id] }))
      expect(result.unassigned[0].reasons[0]).toMatch(/automatic assignment is disabled/)
      result = auto(h, automatic({ mode: 'assisted', allowedProfileIds: [profile.id] }))
      expect(result.unassigned[0].reasons[0]).toMatch(/automatic assignment is disabled/)

      result = auto(h, automatic({ allowedProfileIds: ['ghost'] }))
      expect(result.unassigned[0].reasons).toContain('Allowed profile "ghost" does not exist.')

      h.profiles.archive(profile.id)
      result = auto(h, automatic({ allowedProfileIds: [profile.id] }))
      expect(result.unassigned[0].reasons[0]).toMatch(/archived/)
      expect(h.assignments.getHistory(task.id)).toHaveLength(0)
    })
  })

  it('defaults to the manual-only policy, then stored global and workflow policies', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Add payments IPC handler', { role: 'backend' })
      expect(h.assignments.autoAssign(h.workflowId).assigned).toHaveLength(0)

      h.assignments.setPolicy(null, automatic({ allowedProfileIds: [profile.id], requireRoleMatch: true }))
      h.assignments.setPolicy(h.workflowId, automatic({ mode: 'manual', allowedProfileIds: [profile.id] }))
      expect(h.assignments.getEffectivePolicy(h.workflowId).mode).toBe('manual')
      expect(h.assignments.autoAssign(h.workflowId).assigned).toHaveLength(0)

      context.repositories.taskAssignments.deletePolicy(h.workflowId)
      expect(h.assignments.autoAssign(h.workflowId).assigned.map((entry) => entry.taskId)).toEqual([task.id])
      expectForgeError(() => h.assignments.setPolicy(null, { mode: 'automatic' }), 'INVALID_ARGUMENT')
    })
  })

  it('honours requireRoleMatch against the planner suggestion', () => {
    withTempContext((context) => {
      const h = harness(context)
      const backend = h.profiles.create(definition({ name: 'Backend' }))
      const qa = h.profiles.create(
        definition({ name: 'QA', role: 'qa', filesystem: { writableGlobs: ['tests/**'], readOnly: false } })
      )
      const backendTask = h.task('Add payments IPC handler', { role: 'backend' })
      const qaTask = h.task('Test payments', { role: 'qa', taskType: 'testing' })
      const noRoleTask = h.task('Mystery task')
      const designTask = h.task('Design payments', { role: 'architect', taskType: 'planning' })

      const result = auto(h, automatic({ allowedProfileIds: [backend.id, qa.id], requireRoleMatch: true })
      )
      const byTask = new Map(result.assigned.map((entry) => [entry.taskId, entry.profileId]))
      expect(byTask.get(backendTask.id)).toBe(backend.id)
      expect(byTask.get(qaTask.id)).toBe(qa.id)
      const unassigned = new Map(result.unassigned.map((entry) => [entry.taskId, entry.reasons.join(' ')]))
      expect(unassigned.get(noRoleTask.id)).toMatch(/no planner-suggested role/)
      expect(unassigned.get(designTask.id)).toMatch(/does not match suggested role "architect"/)
    })
  })

  it('caps automatic assignments per profile', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      h.task('Task one')
      h.task('Task two')
      h.task('Task three')
      const result = auto(h, automatic({ allowedProfileIds: [profile.id], maxAutoAssignmentsPerProfile: 2 })
      )
      expect(result.assigned).toHaveLength(2)
      expect(result.unassigned).toHaveLength(1)
      expect(result.unassigned[0].reasons[0]).toMatch(/policy cap of 2/)
    })
  })

  it('does not re-fill a task whose assignment was revoked, nor touch non-assignable tasks', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const revokedTask = h.task('Revoked task')
      const runningTask = h.task('Running task')
      h.assignments.assignManual(revokedTask.id, profile.id)
      h.assignments.revoke(revokedTask.id, 'Not this one')
      context.repositories.tasks.update(runningTask.id, { status: 'running' })
      const result = auto(h, automatic({ allowedProfileIds: [profile.id] }))
      expect(result.assigned).toHaveLength(0)
      const reasons = new Map(result.unassigned.map((entry) => [entry.taskId, entry.reasons.join(' ')]))
      expect(reasons.get(revokedTask.id)).toMatch(/revoked; a manual decision is required/)
      expect(reasons.get(runningTask.id)).toMatch(/status "running"/)
    })
  })

  it('refuses to run in a workflow that does not accept assignments', () => {
    withTempContext((context) => {
      const h = harness(context, { workflowStatus: 'planning' })
      const profile = h.profiles.create(definition())
      h.task('Task one')
      expectForgeError(() => auto(h, automatic({ allowedProfileIds: [profile.id] })), 'CONFLICT')
    })
  })

  it('ignores ranker output that invents profiles or versions', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Task one')
      const rogue = new AssignmentService({
        database: context.database,
        repositories: context.repositories,
        ranker: {
          rank: () => [
            { profileId: 'invented', version: 1, name: 'x', role: 'backend', score: 999, reasons: [] },
            { profileId: profile.id, version: 42, name: 'x', role: 'backend', score: 998, reasons: [] },
          ],
        },
      })
      expect(rogue.suggest(task.id)).toEqual([])
      h.assignments.setPolicy(h.workflowId, automatic({ allowedProfileIds: [profile.id] }))
      const result = rogue.autoAssign(h.workflowId)
      expect(result.assigned).toHaveLength(0)
      expect(result.unassigned[0].reasons[0]).toMatch(/no eligible candidate/)
    })
  })
})

describe('AssignmentService — stored policy is authoritative (review R2)', () => {
  it('a caller narrowing can never widen the stored policy', () => {
    withTempContext((context) => {
      const h = harness(context)
      const a = h.profiles.create(definition({ name: 'A' }))
      const b = h.profiles.create(definition({ name: 'B', specialization: 'payments payments ipc electron' }))
      const task = h.task('Add payments IPC handler', { role: 'backend' })

      // Stored manual mode cannot be lifted to automatic.
      h.assignments.setPolicy(h.workflowId, automatic({ mode: 'manual', allowedProfileIds: [a.id, b.id] }))
      expect(h.assignments.autoAssign(h.workflowId, { mode: 'automatic' }).assigned).toHaveLength(0)

      // Allow-list is intersected: an id outside the stored list is ignored.
      h.assignments.setPolicy(h.workflowId, automatic({ allowedProfileIds: [a.id] }))
      const widened = h.assignments.autoAssign(h.workflowId, { allowedProfileIds: [a.id, b.id] })
      expect(widened.assigned.map((entry) => entry.profileId)).toEqual([a.id])
      expect(widened.assigned[0].rationale).toContain('(narrowed by caller)')
      expect(widened.assigned[0].rationale).toContain(`allowedProfileIds [${a.id}]`)
      h.assignments.revoke(task.id, 'reset')
    })
  })

  it('a caller narrowing can restrict the stored policy', () => {
    withTempContext((context) => {
      const h = harness(context)
      const a = h.profiles.create(definition({ name: 'A' }))
      const b = h.profiles.create(definition({ name: 'B' }))
      h.task('One', { role: 'qa' })
      h.task('Two', { role: 'backend' })
      h.assignments.setPolicy(h.workflowId, automatic({ allowedProfileIds: [a.id, b.id], maxAutoAssignmentsPerProfile: 5 }))

      expect(h.assignments.autoAssign(h.workflowId, { mode: 'manual' }).assigned).toHaveLength(0)
      expect(h.assignments.autoAssign(h.workflowId, { allowedProfileIds: [] }).assigned).toHaveLength(0)
      const roleMatched = h.assignments.autoAssign(h.workflowId, {
        allowedProfileIds: [b.id],
        requireRoleMatch: true,
        maxAutoAssignmentsPerProfile: 1,
      })
      expect(roleMatched.assigned.map((entry) => entry.profileId)).toEqual([b.id])
      expect(roleMatched.unassigned.map((entry) => entry.reasons.join(' ')).join(' ')).toMatch(/does not match suggested role "qa"/)
      expectForgeError(() => h.assignments.autoAssign(h.workflowId, { mode: 'yolo' } as never), 'INVALID_ARGUMENT')
      expectForgeError(() => h.assignments.autoAssign(h.workflowId, { extra: 1 } as never), 'INVALID_ARGUMENT')
    })
  })

  it('setPolicy persists and emits an audit event', () => {
    withTempContext((context) => {
      const h = harness(context)
      const a = h.profiles.create(definition())
      const stored = h.assignments.setPolicy(h.workflowId, automatic({ allowedProfileIds: [a.id] }), 'lead')
      expect(h.assignments.getEffectivePolicy(h.workflowId)).toEqual(stored)
      expect(h.events).toContainEqual({ type: 'policy:updated', workflowId: h.workflowId, actor: 'lead', policy: stored })
    })
  })
})

describe('AssignmentService — durable history (review R3)', () => {
  it('blocks DELETE of assignment rows and deletion of tasks/workflows that have history', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Implement payments API')
      const assignment = h.assignments.assignManual(task.id, profile.id)
      h.assignments.revoke(task.id, 'audit me')
      expect(() => context.database.db.prepare('DELETE FROM task_assignments WHERE id = ?').run(assignment.id)).toThrow(/append-only/)
      expect(() => context.repositories.tasks.delete(task.id)).toThrow(/FOREIGN KEY/)
      expect(() => context.repositories.workflows.delete(h.workflowId)).toThrow(/FOREIGN KEY/)
      expect(h.assignments.getHistory(task.id)).toHaveLength(1)
    })
  })
})

describe('suggestedRole vs assignment', () => {
  it('keeps the planner suggestion separate: it is recorded for audit but never selects a profile', () => {
    withTempContext((context) => {
      const h = harness(context)
      h.profiles.seedBuiltIns()
      const task = h.task('Add payments IPC handler', { role: 'backend' })
      expect(h.assignments.getActiveAssignment(task.id)).toBeNull()
      const qa = h.assignments.assignManual(task.id, 'builtin:qa')
      expect(qa.profileSnapshot.profile.role).toBe('qa')
      expect(qa.suggestedRole).toBe('backend')
      expect(context.repositories.tasks.getById(task.id)).toMatchObject({ assignedAgentId: null, status: 'pending' })
    })
  })
})

describe('AssignmentLookup adapter', () => {
  it('exposes exactly the frozen snapshot fields, or null', () => {
    withTempContext((context) => {
      const h = harness(context)
      const profile = h.profiles.create(definition())
      const task = h.task('Task one')
      const lookup = createAssignmentLookup(context.repositories.taskAssignments)
      expect(lookup.getActiveAssignment(task.id)).toBeNull()
      const assignment = h.assignments.assignManual(task.id, profile.id)
      h.profiles.update(profile.id, { budgets: { tokenBudget: 5, timeoutMs: 5_000, maxRetries: 0 } })
      expect(lookup.getActiveAssignment(task.id)).toEqual({
        assignmentId: assignment.id,
        profileId: profile.id,
        profileVersion: 1,
        maxConcurrentInstances: 2,
        budgets: { tokenBudget: 200_000, timeoutMs: 900_000, maxRetries: 2 },
      })
      h.assignments.revoke(task.id, 'done')
      expect(lookup.getActiveAssignment(task.id)).toBeNull()
    })
  })
})
