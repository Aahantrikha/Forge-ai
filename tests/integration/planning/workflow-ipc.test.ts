import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IpcChannels } from '../../../src/shared/ipc'
import { decodeIpcError, encodeIpcError } from '../../../src/shared/ipc-errors'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type {
  AgentMessagePage,
  AgentProfile,
  AgentProfileVersionSummary,
  AssignmentCandidate,
  AssignmentPolicy,
  AutoAssignResult,
  CreatePlanCommandResult,
  ForgeEvent,
  PlanReadModel,
  ProjectView,
  TaskAssignment,
} from '../../../src/shared/domain'
import { assignmentEventToDraft } from '../../../electron/orchestration/assignment-event-bridge'
import { sanitizeRemote } from '../../../electron/orchestration/git-repository'
import { scrubText, toPublicForgeError } from '../../../electron/ipc/forge-errors'
import { IpcArgs, IpcValidationError } from '../../../electron/ipc/validation'
import { WORKFLOW_IPC_CHANNELS } from '../../../electron/ipc/workflow-ipc'
import { PIPELINE_IPC_CHANNELS } from '../../../electron/ipc/pipeline-ipc'
import { Harness, git, plannerOutput, type IpcInvokeError } from './harness'

const GOAL = 'Ship a payments feature'

async function expectIpcError(promise: Promise<unknown>, code: string): Promise<IpcInvokeError> {
  try {
    await promise
  } catch (error) {
    expect((error as IpcInvokeError).code).toBe(code)
    return error as IpcInvokeError
  }
  throw new Error(`expected ${code}`)
}

const userDefinition = {
  name: 'Payments backend',
  role: 'backend',
  specialization: 'Payments',
  systemInstructions: 'Implement payment services.',
  skills: ['typescript'],
  model: null,
  toolPermissions: ['read_file', 'write_file'],
  filesystem: { writableGlobs: ['electron/**'], readOnly: false },
  budgets: { tokenBudget: 50_000, timeoutMs: 300_000, maxRetries: 1 },
  maxConcurrentInstances: 1,
}

let h: Harness
let forgeEvents: ForgeEvent[]

beforeEach(() => {
  h = new Harness()
  forgeEvents = []
  h.context.events.on('*', (event) => forgeEvents.push(event))
})

afterEach(async () => {
  await h.dispose()
})

describe('IPC wiring (BC-5)', () => {
  it('every M5.2-H channel is whitelisted, validated, bridged in preload and registered via main', () => {
    const root = path.resolve(__dirname, '../../..')
    const preload = fs.readFileSync(path.join(root, 'electron', 'preload.ts'), 'utf8')
    const main = fs.readFileSync(path.join(root, 'electron', 'main.ts'), 'utf8')
    const keyOf = (channel: string) => Object.entries(IpcChannels).find(([, value]) => value === channel)![0]
    for (const channel of WORKFLOW_IPC_CHANNELS) {
      const key = keyOf(channel)
      expect(Object.keys(IpcArgs)).toContain(key)
      expect(preload).toContain(`IpcChannels.${key}`)
      expect(h.handlers.has(channel)).toBe(true)
    }
    expect(main).toContain('registerWorkflowIpc(rendererIpc')
    // No generic passthrough was added to the preload.
    expect(preload).not.toMatch(/invoke:\s*\(channel/)
    expect(preload).not.toContain('exposeInMainWorld(\'ipcRenderer\'')
    expect(WORKFLOW_IPC_CHANNELS).toHaveLength(31)
    expect(WORKFLOW_IPC_CHANNELS).toContain('forge:message:list-page')
    for (const name of ['create-plan', 'cancel-planning', 'list', 'get', 'get-plan', 'approve-plan', 'reject-plan', 'start-execution', 'pause', 'resume', 'cancel', 'renew-execution-approval']) {
      expect(WORKFLOW_IPC_CHANNELS).toContain(`forge:workflow:${name}`)
    }
  })

  it('task W: W channels are disjoint from the B+C set, whitelisted and validated; without the pipeline dispatch stays disabled', async () => {
    const workflowChannels = new Set<string>(WORKFLOW_IPC_CHANNELS)
    for (const channel of PIPELINE_IPC_CHANNELS) {
      expect(workflowChannels.has(channel)).toBe(false)
      const key = Object.entries(IpcChannels).find(([, value]) => value === channel)![0]
      expect(Object.keys(IpcArgs)).toContain(key)
    }
    expect(PIPELINE_IPC_CHANNELS).toHaveLength(18)
    // This harness composes B+C WITHOUT createScheduler: the zero-capacity scheduler and an honest flag.
    expect(h.services.control.dispatchEnabled).toBe(false)
    const projectId = await h.registerProject()
    h.respondWith(plannerOutput(GOAL))
    const created = await h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
    expect((await h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: created.workflowId })).dispatchEnabled).toBe(false)
  })

  it('project:register takes no arguments; the path comes only from the main-process picker', async () => {
    await expectIpcError(h.invoke(IpcChannels.projectRegister, h.repo), 'INVALID_ARGUMENT')
    expect(h.counts().workflows).toBe(0)
    h.pickedDirectory = null
    expect(await h.invoke(IpcChannels.projectRegister)).toBeNull()
    expect(await h.invoke<ProjectView[]>(IpcChannels.projectList)).toEqual([])

    git(h.repo, 'remote', 'add', 'origin', 'https://user:ghp_secretsecret123@github.com/acme/demo.git?x=1')
    h.pickedDirectory = h.repo
    const project = await h.invoke<ProjectView>(IpcChannels.projectRegister)
    // NIT-1: no filesystem path crosses to the renderer.
    expect(project).toEqual({
      id: expect.any(String),
      name: 'repo',
      defaultBranch: 'main',
      repoRemote: 'https://github.com/acme/demo.git',
      lastOpenedAt: expect.any(Number),
    })
    expect(JSON.stringify(await h.invoke(IpcChannels.projectList))).not.toContain(h.base.slice(3))
    // Registering the same repository again is idempotent.
    expect((await h.invoke<ProjectView>(IpcChannels.projectRegister)).id).toBe(project.id)

    h.pickedDirectory = path.join(h.repo, 'src')
    await expectIpcError(h.invoke(IpcChannels.projectRegister), 'INVALID_ARGUMENT')
  })

  it('errors cross the boundary as sanitized ForgeErrors (no paths, no secrets, no internals)', () => {
    const internal = toPublicForgeError(new ForgeErrorImpl('INTERNAL', 'db exploded at C:\\Users\\me\\forge.db', { filePath: 'C:\\x' }))
    expect(internal).toEqual({ code: 'INTERNAL', message: 'An internal error occurred.' })
    const raw = toPublicForgeError(new Error('boom /home/me/secret'))
    expect(raw).toEqual({ code: 'INTERNAL', message: 'An internal error occurred.' })
    const conflict = toPublicForgeError(
      new ForgeErrorImpl('CONFLICT', 'Cannot open C:\\Users\\me\\repo\\x.json with token=abcd1234efgh', {
        workflowId: 'w1',
        filePath: 'C:\\Users\\me\\repo',
        args: ['-C', 'C:\\x'],
      })
    )
    expect(conflict.code).toBe('CONFLICT')
    expect(conflict.message).not.toContain('C:\\Users')
    expect(conflict.message).not.toContain('abcd1234efgh')
    expect(conflict.details).toEqual({ workflowId: 'w1' })
    expect(scrubText('see \\\\server\\share\\a and /var/lib/forge/x.db', 200)).toBe('see <path> and <path>')
    const validation = toPublicForgeError(new IpcValidationError('ch', IpcArgs.workflowCreatePlan.safeParse([{ projectId: 'p', goal: 'g', path: 'x' }]).error))
    expect(validation.code).toBe('INVALID_ARGUMENT')
    expect(JSON.stringify(validation.details)).toContain('unrecognized_keys')
    // Round trip through the codec used by main and preload.
    expect(decodeIpcError(new Error(`Error invoking remote method 'x': ${encodeIpcError(conflict).message}`))).toEqual(conflict)
    expect(decodeIpcError(new Error('plain'))).toBeNull()
  })

  it('strips credentials from stored remotes', () => {
    expect(sanitizeRemote('https://u:p@host.example/a.git#frag')).toBe('https://host.example/a.git')
    expect(sanitizeRemote('git@github.com:acme/demo.git')).toBe('github.com:acme/demo.git')
    expect(sanitizeRemote('bad\nremote')).toBeNull()
  })
})

describe('profiles, assignments and their typed events', () => {
  it('seeds built-in profiles idempotently at startup and publishes profile events', async () => {
    const profiles = await h.invoke<AgentProfile[]>(IpcChannels.profileList, undefined)
    expect(profiles.map((profile) => profile.id)).toEqual(expect.arrayContaining(['builtin:backend', 'builtin:frontend', 'builtin:qa']))
    const seedEvents = h.context.database.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'profile:version_created'").get() as { n: number }
    expect(seedEvents.n).toBe(profiles.length)
    // A second seeding (next app start) changes nothing.
    expect(h.services.profiles.seedBuiltIns()).toMatchObject({ created: [], updated: [] })
  })

  it('profile CRUD over IPC: create, update (new version), duplicate, archive, versions, strict payloads', async () => {
    const created = await h.invoke<AgentProfile>(IpcChannels.profileCreate, { definition: userDefinition })
    expect(created).toMatchObject({ version: 1, builtIn: false, status: 'active' })
    await expectIpcError(h.invoke(IpcChannels.profileCreate, { definition: { ...userDefinition, toolPermissions: ['bash'] } }), 'INVALID_ARGUMENT')
    await expectIpcError(h.invoke(IpcChannels.profileCreate, { definition: userDefinition, builtIn: true }), 'INVALID_ARGUMENT')

    const updated = await h.invoke<AgentProfile>(IpcChannels.profileUpdate, { profileId: created.id, patch: { specialization: 'Payments v2' } })
    expect(updated.version).toBe(2)
    await expectIpcError(h.invoke(IpcChannels.profileUpdate, { profileId: created.id, patch: { builtIn: true } }), 'INVALID_ARGUMENT')
    await expectIpcError(h.invoke(IpcChannels.profileUpdate, { profileId: 'builtin:backend', patch: { name: 'Mine' } }), 'PERMISSION_DENIED')

    const v1 = await h.invoke<AgentProfile>(IpcChannels.profileGet, { profileId: created.id, version: 1 })
    expect(v1.specialization).toBe('Payments')
    const versions = await h.invoke<AgentProfileVersionSummary[]>(IpcChannels.profileVersions, { profileId: created.id })
    expect(versions.map((version) => version.version)).toEqual([1, 2])

    const copy = await h.invoke<AgentProfile>(IpcChannels.profileDuplicate, { profileId: 'builtin:qa', name: 'My QA' })
    expect(copy).toMatchObject({ name: 'My QA', builtIn: false, role: 'qa' })

    const archived = await h.invoke<AgentProfile>(IpcChannels.profileArchive, { profileId: created.id })
    expect(archived.status).toBe('archived')
    const types = forgeEvents.map((event) => event.type)
    expect(types).toEqual(expect.arrayContaining(['profile:version_created', 'profile:status_changed']))
    const status = forgeEvents.find((event) => event.type === 'profile:status_changed')!
    expect(status).toMatchObject({ workflowId: null, payload: { profileId: created.id, status: 'archived' } })
    // Profile events never carry instructions.
    expect(JSON.stringify(forgeEvents)).not.toContain('Implement payment services.')
  })

  describe('with a plan awaiting approval', () => {
    let created: CreatePlanCommandResult
    let plan: PlanReadModel

    beforeEach(async () => {
      const projectId = await h.registerProject()
      h.respondWith(plannerOutput(GOAL))
      created = await h.invoke<CreatePlanCommandResult>(IpcChannels.workflowCreatePlan, { projectId, goal: GOAL })
      plan = await h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: created.workflowId })
      forgeEvents.length = 0
    })

    it('lists persisted task messages and rejects cross-workflow task queries', async () => {
      const task = plan.tasks[0]
      const createAgent = (id: string, assignedTaskId: string) => h.context.repositories.agents.create({
        id,
        workflowId: created.workflowId,
        role: id,
        systemInstructions: '',
        modelConfig: { providerId: 'opencode', modelId: 'test' },
        assignedTaskId,
        workingDirectory: h.repo,
      })
      const sender = createAgent('agent-sender', task.id)
      const receiver = createAgent('agent-receiver', task.id)
      const posted = h.context.repositories.messages.create({
        workflowId: created.workflowId,
        taskId: task.id,
        senderId: sender.id,
        receiverId: receiver.id,
        type: 'handoff',
        content: 'Review the parser output before continuing.',
      })
      expect(await h.invoke(IpcChannels.messageList, { workflowId: created.workflowId, taskId: task.id })).toEqual([posted])
      await expectIpcError(h.invoke(IpcChannels.messageList, { workflowId: created.workflowId, taskId: 'task-from-another-workflow' }), 'NOT_FOUND')
    })

    it('pages workflow messages in stable chronological slices and caps the requested page size', async () => {
      const taskId = plan.tasks[0].id
      const persisted = Array.from({ length: 4 }, (_, index) => h.context.repositories.messages.create({
        workflowId: created.workflowId,
        taskId,
        senderId: 'agent-sender',
        receiverId: null,
        type: 'status',
        content: `status-${index}`,
      }))

      const latest = await h.invoke<AgentMessagePage>(IpcChannels.messageListPage, { workflowId: created.workflowId, limit: 2 })
      expect(latest.messages.map((message) => message.id)).toEqual(persisted.slice(2).map((message) => message.id))
      expect(latest.hasMore).toBe(true)
      expect(latest.nextCursor).not.toBeNull()

      const older = await h.invoke<AgentMessagePage>(IpcChannels.messageListPage, {
        workflowId: created.workflowId,
        beforeCursor: latest.nextCursor!,
        limit: 2,
      })
      expect(older.messages.map((message) => message.id)).toEqual(persisted.slice(0, 2).map((message) => message.id))
      expect(older).toMatchObject({ hasMore: false, nextCursor: null })
      await expectIpcError(h.invoke(IpcChannels.messageListPage, { workflowId: 'missing-workflow' }), 'NOT_FOUND')
      await expectIpcError(h.invoke(IpcChannels.messageListPage, { workflowId: created.workflowId, limit: 51 }), 'INVALID_ARGUMENT')
    })

    it('suggest / accept-suggestion / assign-manual / revoke / list map onto typed assignment events', async () => {
      const [api] = plan.tasks
      const suggestions = await h.invoke<AssignmentCandidate[]>(IpcChannels.assignmentSuggest, { taskId: api.id, limit: 3 })
      expect(suggestions[0]).toMatchObject({ profileId: 'builtin:backend' })
      expect(h.counts().assignments).toBe(0) // suggesting never assigns

      const accepted = await h.invoke<TaskAssignment>(IpcChannels.assignmentAcceptSuggestion, {
        taskId: api.id,
        profileId: suggestions[0].profileId,
        version: suggestions[0].version,
      })
      expect(accepted).toMatchObject({ mode: 'assisted', source: 'ai_suggestion_accepted', actor: 'user', suggestedRole: 'backend' })
      const apiScopedQa = h.services.profiles.duplicate('builtin:qa', { name: 'QA' })
      h.services.profiles.update(apiScopedQa.id, { filesystem: { writableGlobs: ['electron/api/**'], readOnly: false } })
      await expectIpcError(
        h.invoke(IpcChannels.assignmentAssignManual, { taskId: api.id, profileId: apiScopedQa.id, actor: 'policy' }),
        'INVALID_ARGUMENT'
      )
      const manual = await h.invoke<TaskAssignment>(IpcChannels.assignmentAssignManual, { taskId: api.id, profileId: apiScopedQa.id, rationale: 'qa first' })
      expect(manual).toMatchObject({ mode: 'manual', actor: 'user', profileId: apiScopedQa.id })

      const created = forgeEvents.filter((event) => event.type === 'assignment:created')
      expect(created).toHaveLength(2)
      expect(created[1]).toMatchObject({
        workflowId: plan.workflow.id,
        taskId: api.id,
        payload: { assignmentId: manual.id, profileId: apiScopedQa.id, profileVersion: 2, mode: 'manual', source: 'user', supersededAssignmentId: accepted.id },
      })

      const revoked = await h.invoke<TaskAssignment>(IpcChannels.assignmentRevoke, { taskId: api.id, reason: 'wrong profile' })
      expect(revoked.status).toBe('revoked')
      expect(forgeEvents.find((event) => event.type === 'assignment:revoked')).toMatchObject({
        taskId: api.id,
        payload: { assignmentId: manual.id, taskId: api.id },
      })
      const history = await h.invoke<TaskAssignment[]>(IpcChannels.assignmentList, { workflowId: plan.workflow.id })
      expect(history.map((entry) => entry.status).sort()).toEqual(['revoked', 'superseded'])
      expect(await h.invoke<TaskAssignment[]>(IpcChannels.assignmentList, { workflowId: plan.workflow.id, activeOnly: true })).toEqual([])
      // Events are persisted before they are observed.
      for (const event of forgeEvents) expect(h.context.repositories.events.getById(event.eventId)).not.toBeNull()
    })

    it('auto-assign uses the STORED policy; policy changes go through set-policy validated against stored profiles', async () => {
      // auto-assign accepts only workflowId (+ optional narrowing), never a policy.
      await expectIpcError(
        h.invoke(IpcChannels.assignmentAutoAssign, { workflowId: plan.workflow.id, policy: { mode: 'automatic' } }),
        'INVALID_ARGUMENT'
      )
      // Default stored policy is manual-only: nothing is assigned.
      const none = await h.invoke<AutoAssignResult>(IpcChannels.assignmentAutoAssign, { workflowId: plan.workflow.id })
      expect(none.assigned).toEqual([])
      expect(none.unassigned).toHaveLength(3)

      const policy: AssignmentPolicy = {
        mode: 'automatic',
        allowedProfileIds: ['builtin:backend', 'builtin:frontend', 'builtin:qa'],
        requireRoleMatch: true,
        maxAutoAssignmentsPerProfile: 5,
      }
      await expectIpcError(
        h.invoke(IpcChannels.assignmentSetPolicy, { workflowId: plan.workflow.id, policy: { ...policy, allowedProfileIds: ['ghost-profile'] } }),
        'INVALID_ARGUMENT'
      )
      await expectIpcError(h.invoke(IpcChannels.assignmentSetPolicy, { workflowId: plan.workflow.id, policy, actor: 'policy' }), 'INVALID_ARGUMENT')
      const stored = await h.invoke<AssignmentPolicy>(IpcChannels.assignmentSetPolicy, { workflowId: plan.workflow.id, policy })
      expect(stored).toEqual(policy)
      expect(await h.invoke<AssignmentPolicy>(IpcChannels.assignmentGetPolicy, { workflowId: plan.workflow.id })).toEqual(policy)
      expect(forgeEvents.find((event) => event.type === 'assignment:policy_updated')).toMatchObject({
        workflowId: plan.workflow.id,
        payload: { scope: 'workflow', actor: 'user', policy },
      })

      // Narrowing may only restrict (and must name stored profiles).
      await expectIpcError(
        h.invoke(IpcChannels.assignmentAutoAssign, { workflowId: plan.workflow.id, narrowing: { allowedProfileIds: ['ghost-profile'] } }),
        'INVALID_ARGUMENT'
      )
      const narrowed = await h.invoke<AutoAssignResult>(IpcChannels.assignmentAutoAssign, {
        workflowId: plan.workflow.id,
        narrowing: { allowedProfileIds: ['builtin:backend'] },
      })
      expect(narrowed.assigned.map((assignment) => assignment.profileId)).toEqual(['builtin:backend'])

      const rest = await h.invoke<AutoAssignResult>(IpcChannels.assignmentAutoAssign, { workflowId: plan.workflow.id })
      expect(rest.assigned.map((assignment) => assignment.profileId).sort()).toEqual(['builtin:frontend', 'builtin:qa'])
      expect(rest.assigned.every((assignment) => assignment.mode === 'automatic' && assignment.actor === 'policy')).toBe(true)
      const after = await h.invoke<PlanReadModel>(IpcChannels.workflowGetPlan, { workflowId: plan.workflow.id })
      expect(after.unassignedTaskIds).toEqual([])
      // Assignment never approves or starts anything.
      expect(after.approved).toBe(false)
      expect(after.workflow.status).toBe('awaiting_approval')
      expect(h.counts().dispatch).toBe(0)
    })

    it('a global policy (workflowId null) is published with scope global', async () => {
      const policy: AssignmentPolicy = { mode: 'assisted', allowedProfileIds: [], requireRoleMatch: false, maxAutoAssignmentsPerProfile: 1 }
      await h.invoke(IpcChannels.assignmentSetPolicy, { workflowId: null, policy })
      expect(forgeEvents.find((event) => event.type === 'assignment:policy_updated')).toMatchObject({ workflowId: null, payload: { scope: 'global' } })
      await expectIpcError(h.invoke(IpcChannels.assignmentGetPolicy, { workflowId: 'missing' }), 'NOT_FOUND')
    })
  })

  it('maps every AssignmentEvent variant onto a valid typed event draft', () => {
    const hash = 'f'.repeat(64)
    const drafts = [
      assignmentEventToDraft({ type: 'assignment:created', workflowId: 'w', taskId: 't', assignmentId: 'a', profileId: 'p', profileVersion: 1, mode: 'manual', source: 'user', snapshotHash: hash, supersededAssignmentId: null }),
      assignmentEventToDraft({ type: 'assignment:revoked', workflowId: 'w', taskId: 't', assignmentId: 'a', reason: 'r' }),
      assignmentEventToDraft({ type: 'policy:updated', workflowId: null, actor: 'user', policy: { mode: 'manual', allowedProfileIds: [], requireRoleMatch: true, maxAutoAssignmentsPerProfile: 1 } }),
      assignmentEventToDraft({ type: 'profile:version_created', profileId: 'p', version: 2, definitionHash: hash, builtIn: false }),
      assignmentEventToDraft({ type: 'profile:status_changed', profileId: 'p', status: 'active' }),
    ]
    expect(drafts.map((draft) => draft.type)).toEqual([
      'assignment:created',
      'assignment:revoked',
      'assignment:policy_updated',
      'profile:version_created',
      'profile:status_changed',
    ])
    // Payloads are validated at the shared event boundary (EventRepository.append).
    h.context.repositories.projects.upsert({ id: 'pp', name: 'P', path: path.join(h.base, 'x') })
    h.context.repositories.workflows.create({ id: 'w', projectId: 'pp', objective: 'o' })
    h.context.repositories.tasks.create({ id: 't', workflowId: 'w', objective: 'o', taskType: 'coding' })
    for (const draft of drafts) expect(() => h.context.repositories.events.append(draft)).not.toThrow()
    expect(() => h.context.repositories.events.append({ ...drafts[0], payload: { ...drafts[0].payload, extra: 'x' } })).toThrow()
  })
})
