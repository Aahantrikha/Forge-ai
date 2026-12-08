/**
 * Task W IPC contract (W-3) and wiring units: every W channel is whitelisted,
 * validated, bridged in preload with the UI's namespace/method and registered
 * in main; the request shapes the renderer client sends pass main's strict
 * schemas; the renderer cannot pass paths / actors / bindings; approving
 * actions require a native confirmation; approval routing skips F's quiet
 * verifier approvals; worker activity is bounded + redacted; FORGE_USER_DATA_DIR
 * isolation; default-model settings; PipelineCoordinator idempotency.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import type { Approval, ForgeEvent, ProjectView, VerificationProfileView } from '../../../src/shared/domain'
import { IpcChannels } from '../../../src/shared/ipc'
import { AgentActivityRouter } from '../../../electron/ipc/agent-activity'
import { isQuietVerifierApproval, registerApprovalPrompts } from '../../../electron/ipc/approval-routing'
import { DefaultModelSettings } from '../../../electron/ipc/default-model-settings'
import { PIPELINE_IPC_CHANNELS, sanitizeReport } from '../../../electron/ipc/pipeline-ipc'
import { resolveUserDataOverride, USER_DATA_ENV } from '../../../electron/ipc/user-data'
import { IpcArgs } from '../../../electron/ipc/validation'
import { PipelineCoordinator } from '../../../electron/orchestration/pipeline-coordinator'
import { PipelineHarness, plannerOutput } from './pipeline-harness'

const root = path.resolve(__dirname, '../../..')
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')
const keyOf = (channel: string) => Object.entries(IpcChannels).find(([, value]) => value === channel)?.[0]

async function loadClient(bridge: unknown) {
  vi.resetModules()
  vi.stubGlobal('window', { forgeAI: bridge })
  return import('../../../src/app/forge-client')
}

describe('W-3 channel wiring', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('every W channel of the UI table exists in IpcChannels, IpcArgs, preload (same namespace + method) and main', async () => {
    const { W_CHANNELS } = await loadClient({})
    const preload = read('electron/preload.ts')
    const main = read('electron/main.ts')
    expect(main).toContain('registerPipelineIpc(rendererIpc')
    for (const [channel, [namespace, method]] of Object.entries(W_CHANNELS)) {
      const key = keyOf(channel)
      expect(key, channel).toBeDefined()
      expect(Object.keys(IpcArgs), channel).toContain(key)
      expect(PIPELINE_IPC_CHANNELS as readonly string[], channel).toContain(channel)
      const block = new RegExp(`\\n  ${namespace}: \\{([\\s\\S]*?)\\n  \\},`).exec(preload)?.[1] ?? ''
      expect(block, `${namespace} namespace in preload`).not.toBe('')
      expect(block, channel).toMatch(new RegExp(`\\b${method}: \\([^)]*\\) => invokeForge\\(IpcChannels\\.${key}\\b`))
    }
    // Every registered W channel is part of the UI table too (nothing hidden from the client).
    expect(new Set(PIPELINE_IPC_CHANNELS)).toEqual(new Set(Object.keys(W_CHANNELS)))
    expect(preload).not.toMatch(/invoke:\s*\(channel/)
    // The renderer-visible whitelist reported by main includes the W channels.
    for (const channel of PIPELINE_IPC_CHANNELS) expect(Object.values(IpcChannels)).toContain(channel)
  })

  it('the request shapes forge-client sends are accepted by main\'s strict schemas', async () => {
    const calls: Array<{ namespace: string; method: string; args: unknown[] }> = []
    const responses: Record<string, unknown> = {
      'verification.getProfile': { profile: { id: 'vp', version: 2, status: 'pending_approval', commands: [] }, approved: false, proposed: [] },
    }
    const handler = (namespace: string) =>
      new Proxy(
        {},
        {
          get: (_target, method: string) =>
            async (...args: unknown[]) => {
              calls.push({ namespace, method, args })
              return responses[`${namespace}.${method}`] ?? {}
            },
        }
      )
    const bridge = Object.fromEntries(['verification', 'task', 'integration', 'merge', 'approval', 'report', 'settings'].map((ns) => [ns, handler(ns)]))
    const { forgeClient, W_CHANNELS } = await loadClient(bridge)
    await forgeClient.getVerificationProfile('p1')
    await forgeClient.saveVerificationProfile('p1', [{ name: 'tests', executable: 'node', args: ['check.js'], timeoutMs: 30_000 }])
    await forgeClient.approveVerificationProfile('p1', 'vp')
    await forgeClient.getTaskDetail('t1')
    await forgeClient.getTaskDiff('t1')
    await forgeClient.getTaskDiff('t1', 'a1')
    await forgeClient.getTaskLogs({ taskId: 't1', limit: 200 })
    await forgeClient.getTaskLogs({ taskId: 't1', cursor: 17, limit: 200 })
    await forgeClient.retryTask('t1')
    await forgeClient.getIntegration('w1')
    await forgeClient.getIntegrationDiff('w1')
    await forgeClient.reintegrate('w1')
    await forgeClient.getMerge('w1')
    await forgeClient.approveMerge('w1')
    await forgeClient.executeMerge('w1')
    await forgeClient.rejectMerge('w1', 'not now')
    await forgeClient.approvalHistory()
    await forgeClient.approvalHistory('w1')
    await forgeClient.getReport('w1')
    await forgeClient.getDefaultModel()
    await forgeClient.setDefaultModel({ providerId: 'opencode', modelId: 'opencode/x' })

    const covered = new Set<string>()
    for (const call of calls) {
      const channel = Object.entries(W_CHANNELS).find(([, [ns, method]]) => ns === call.namespace && method === call.method)?.[0]
      expect(channel, `${call.namespace}.${call.method}`).toBeDefined()
      covered.add(channel!)
      const schema = IpcArgs[keyOf(channel!) as keyof typeof IpcArgs]
      const result = schema.safeParse(call.args)
      expect(result.success, `${channel} ${JSON.stringify(call.args)}`).toBe(true)
    }
    expect(covered).toEqual(new Set(Object.keys(W_CHANNELS)))
  })

  it('strict schemas: unknown keys (paths, actors, branches, shas, bindings) and malformed values are rejected', () => {
    const rejected: Array<[keyof typeof IpcArgs, unknown[]]> = [
      ['verificationGetProfile', [{ projectId: 'p', path: 'C:\\repo' }]],
      ['verificationSaveProfile', [{ projectId: 'p', commands: [{ command: 'node', args: [], timeoutMs: 1000 }], requestedBy: 'user' }]],
      ['verificationSaveProfile', [{ projectId: 'p', commands: [{ command: 'node', args: [], timeoutMs: 1000, cwd: 'C:\\' }] }]],
      ['verificationSaveProfile', [{ projectId: 'p', commands: [] }]],
      ['verificationApproveProfile', [{ projectId: 'p', version: 1, actor: 'user' }]],
      ['verificationApproveProfile', [{ projectId: 'p', profileId: 'x' }]],
      ['taskGetDiff', [{ taskId: 't', path: '/etc/passwd' }]],
      ['taskGetLogs', [{ taskId: 't', cursor: '../x' }]],
      ['taskGetLogs', [{ taskId: 't', limit: 10 }]],
      ['taskRetry', [{ taskId: 't', force: true }]],
      ['integrationReintegrate', [{ workflowId: 'w', actor: 'user' }]],
      ['mergeApprove', [{ workflowId: 'w', targetBranch: 'main' }]],
      ['mergeApprove', [{ workflowId: 'w', binding: { repoPath: 'C:\\x' } }]],
      ['mergeExecute', [{ workflowId: 'w', mergeApprovalId: 'm' }]],
      ['mergeReject', [{ workflowId: 'w' }]],
      ['approvalHistory', [{ workflowId: 'w', decidedBy: 'user' }]],
      ['reportGet', [{ workflowId: 'w', outputPath: 'C:\\x' }]],
      ['settingsGetDefaultModel', [{}]],
      ['settingsSetDefaultModel', [{ providerId: 'p', modelId: 'm', substitute: true }]],
    ]
    for (const [key, args] of rejected) expect(IpcArgs[key].safeParse(args).success, `${key} ${JSON.stringify(args)}`).toBe(false)
  })
})

describe('W-3 handlers over the production composition', () => {
  let h: PipelineHarness
  beforeEach(async () => {
    h = await PipelineHarness.create()
  })
  afterEach(async () => {
    await h.dispose()
  })

  it('invalid arguments map to INVALID_ARGUMENT; unknown ids to NOT_FOUND; nothing is changed', async () => {
    await h.expectIpcError(h.invoke(IpcChannels.mergeApprove, { workflowId: 'w', targetBranch: 'main' }), 'INVALID_ARGUMENT')
    await h.expectIpcError(h.invoke(IpcChannels.taskGetDetail, { taskId: 'missing' }), 'NOT_FOUND')
    await h.expectIpcError(h.invoke(IpcChannels.reportGet, { workflowId: 'missing' }), 'NOT_FOUND')
    await h.expectIpcError(h.invoke(IpcChannels.verificationGetProfile, { projectId: 'missing' }), 'NOT_FOUND')
    expect(await h.invoke(IpcChannels.approvalHistory, {})).toEqual([])
    expect(h.confirmations).toEqual([])
  })

  it('verification profile: save needs a workflow anchor, approval needs the native confirmation (declined => still pending)', async () => {
    const project = await h.invoke<ProjectView>(IpcChannels.projectRegister)
    const commands = [{ command: 'node', args: ['check.js'], timeoutMs: 30_000 }]
    const noAnchor = await h.expectIpcError(h.invoke(IpcChannels.verificationSaveProfile, { projectId: project.id, commands }), 'CONFLICT')
    expect(noAnchor.details).toMatchObject({ reason: 'no_workflow' })
    h.plannerText = plannerOutput('Anchor', [{ id: 'one', title: 'One', fileOwnership: ['src/one/**'] }])
    await h.invoke(IpcChannels.workflowCreatePlan, { projectId: project.id, goal: 'Anchor' })
    // Shell executables / git / publishing are refused by F's validation.
    await h.expectIpcError(h.invoke(IpcChannels.verificationSaveProfile, { projectId: project.id, commands: [{ command: 'powershell', args: ['-c', 'x'], timeoutMs: 1000 }] }), 'PERMISSION_DENIED')
    await h.expectIpcError(h.invoke(IpcChannels.verificationSaveProfile, { projectId: project.id, commands: [{ command: 'npm', args: ['publish'], timeoutMs: 1000 }] }), 'PERMISSION_DENIED')
    const saved = await h.invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, { projectId: project.id, commands })
    expect(saved).toMatchObject({ version: 1, status: 'pending_approval', requestedBy: 'user' })

    h.confirmAnswer = false
    expect(await h.invoke(IpcChannels.verificationApproveProfile, { projectId: project.id, version: 1 })).toEqual({ approved: false, version: 1, reason: 'user_declined' })
    expect(h.confirmations.at(-1)).toMatchObject({ kind: 'approve_verification_profile' })
    expect(h.confirmations.at(-1)!.detail).toContain('1. "node" "check.js"')
    expect(h.confirmations.at(-1)!.detail).toMatch(/Commands sha256: [0-9a-f]{16}/)
    expect(await h.invoke(IpcChannels.verificationGetProfile, { projectId: project.id })).toMatchObject({ approved: false, profile: { status: 'pending_approval' } })
    expect(h.stack.services.verificationProfiles.getApproved(project.id)).toBeNull()

    h.confirmAnswer = true
    expect(await h.invoke(IpcChannels.verificationApproveProfile, { projectId: project.id, version: 1 })).toEqual({ approved: true, version: 1 })
    const approved = h.stack.services.verificationProfiles.getApproved(project.id)!
    // The decision is attributed to the user by main and bound to the command hash.
    expect(h.repos.approvals.getById(approved.approvalId)).toMatchObject({ status: 'approved', decidedBy: 'user', actionPayloadHash: approved.commandsHash })
    await h.expectIpcError(h.invoke(IpcChannels.verificationApproveProfile, { projectId: project.id, version: 1 }), 'CONFLICT')
    await h.expectIpcError(h.invoke(IpcChannels.verificationApproveProfile, { projectId: project.id, version: 9 }), 'NOT_FOUND')
  })

  it('default model: refused unless in the live model list; persisted across restarts', async () => {
    await h.expectIpcError(h.invoke(IpcChannels.settingsSetDefaultModel, { providerId: 'scripted', modelId: 'scripted/nope' }), 'INVALID_ARGUMENT')
    await h.expectIpcError(h.invoke(IpcChannels.settingsSetDefaultModel, { providerId: 'ghost', modelId: 'ghost/x' }), 'INVALID_ARGUMENT')
    await h.expectIpcError(h.invoke(IpcChannels.settingsSetDefaultModel, { providerId: 'scripted', modelId: 'unqualified' }), 'INVALID_ARGUMENT')
    expect(await h.invoke(IpcChannels.settingsGetDefaultModel)).toEqual({ providerId: 'opencode', modelId: 'opencode/big-pickle' })
    expect(await h.invoke(IpcChannels.settingsSetDefaultModel, { providerId: 'scripted', modelId: 'scripted/model-b' })).toEqual({ providerId: 'scripted', modelId: 'scripted/model-b' })
    await h.restart()
    expect(await h.invoke(IpcChannels.settingsGetDefaultModel)).toEqual({ providerId: 'scripted', modelId: 'scripted/model-b' })
  })

  it('task retry is refused when not allowed (not failed / unknown) and never changes state', async () => {
    const project = await h.invoke<ProjectView>(IpcChannels.projectRegister)
    h.plannerText = plannerOutput('Retry', [{ id: 'one', title: 'One', fileOwnership: ['src/one/**'] }])
    const created = await h.invoke<{ taskIds: string[] }>(IpcChannels.workflowCreatePlan, { projectId: project.id, goal: 'Retry' })
    const refused = await h.expectIpcError(h.invoke(IpcChannels.taskRetry, { taskId: created.taskIds[0] }), 'CONFLICT')
    expect(refused.details).toMatchObject({ reason: 'not_failed' })
    await h.expectIpcError(h.invoke(IpcChannels.taskRetry, { taskId: 'missing' }), 'NOT_FOUND')
    expect(h.confirmations).toEqual([])
  })

  it('pages only the requested task and attempt through more than 1000 mixed workflow events', async () => {
    const project = await h.invoke<ProjectView>(IpcChannels.projectRegister)
    h.plannerText = plannerOutput('Log pages', [
      { id: 'target', title: 'Target', fileOwnership: ['src/target/**'] },
      { id: 'sibling', title: 'Sibling', fileOwnership: ['src/sibling/**'] },
    ])
    const created = await h.invoke<{ workflowId: string; taskIds: string[] }>(IpcChannels.workflowCreatePlan, {
      projectId: project.id,
      goal: 'Log pages',
    })
    const [taskId, siblingId] = created.taskIds
    const allTaskLines: string[] = []
    const attemptLines: string[] = []
    for (let i = 0; i < 1005; i += 1) {
      const sibling = i % 5 >= 3
      const attempt = i % 5 !== 2
      const line = `line-${i}`
      h.repos.events.append({
        workflowId: created.workflowId,
        taskId: sibling ? siblingId : taskId,
        type: 'execution:output',
        correlationId: attempt ? 'attempt-a' : 'attempt-b',
        payload: { chunk: line },
      })
      if (!sibling) {
        allTaskLines.push(line)
        if (attempt) attemptLines.push(line)
      }
    }
    expect(allTaskLines).toHaveLength(603)
    expect(attemptLines).toHaveLength(402)
    const wholeWorkflowRead = vi.spyOn(h.repos.events, 'listByWorkflow').mockImplementation(() => {
      throw new Error('Task log IPC must not load the entire workflow')
    })

    type Page = { entries: Array<{ text: string }>; nextCursor: string | null }
    const readAll = async (attemptId?: string) => {
      const lines: string[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const page = await h.invoke<Page>(IpcChannels.taskGetLogs, {
          taskId,
          ...(attemptId ? { attemptId } : {}),
          ...(cursor ? { cursor } : {}),
        })
        expect(page.entries.length).toBeLessThanOrEqual(200)
        lines.push(...page.entries.map((entry) => entry.text))
        cursor = page.nextCursor
        pages += 1
      } while (cursor)
      return { lines, pages }
    }
    const taskPages = await readAll()
    expect(taskPages.pages).toBe(4)
    expect(taskPages.lines.filter((line) => line.startsWith('line-'))).toEqual(allTaskLines)

    const getAttempt = vi.spyOn(h.repos.dispatch, 'getById').mockImplementation((id) =>
      id === 'attempt-a' ? { id, taskId } as never : id === 'other-task-attempt' ? { id, taskId: siblingId } as never : null
    )
    expect(await readAll('attempt-a')).toEqual({ lines: attemptLines, pages: 3 })
    await h.expectIpcError(h.invoke(IpcChannels.taskGetLogs, { taskId, attemptId: 'other-task-attempt' }), 'NOT_FOUND')
    getAttempt.mockRestore()
    wholeWorkflowRead.mockRestore()

    const db = h.stack.context.database.db
    const taskPlan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM events WHERE workflow_id = ? AND task_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?')
      .all(created.workflowId, taskId, -1, 201) as Array<{ detail: string }>
    const attemptPlan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM events WHERE workflow_id = ? AND task_id = ? AND correlation_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?')
      .all(created.workflowId, taskId, 'attempt-a', -1, 201) as Array<{ detail: string }>
    expect(taskPlan.map((row) => row.detail).join(' ')).toContain('idx_events_workflow_task_sequence')
    expect(attemptPlan.map((row) => row.detail).join(' ')).toContain('idx_events_workflow_task_attempt_sequence')
  })
})

describe('approval routing (main-owned native prompt)', () => {
  function approval(overrides: Partial<Approval>): Approval {
    return {
      id: 'a1',
      workflowId: 'w',
      taskId: 't',
      agentId: 'agent-1',
      actionType: 'command_execution',
      requestedAction: 'Execute command: node -v',
      reason: 'r',
      affectedFiles: [],
      proposedCommand: 'node -v',
      impact: 'i',
      actionPayloadHash: 'h',
      proposedPatchRef: null,
      status: 'pending',
      requestedBy: 'agent-1',
      decidedBy: null,
      decisionNote: null,
      expiresAt: null,
      createdAt: 1,
      updatedAt: 1,
      decidedAt: null,
      ...overrides,
    } as Approval
  }

  it('prompts for agent command approvals, skips quiet verifier approvals, and decides only still-pending approvals', async () => {
    const listeners: Array<(event: ForgeEvent) => void> = []
    const store = new Map<string, Approval>([
      ['a1', approval({ id: 'a1' })],
      ['v1', approval({ id: 'v1', requestedBy: 'verifier:vp@v1', agentId: 'verifier-agent' })],
      ['a2', approval({ id: 'a2' })],
    ])
    const prompted: string[] = []
    const decided: Array<[string, string]> = []
    let resolveA2!: (value: 'approved') => void
    registerApprovalPrompts({
      events: { on: (_type, listener) => (listeners.push(listener), () => undefined) },
      approvals: { getById: (id) => store.get(id) ?? null },
      prompt: (item) => {
        prompted.push(item.id)
        return item.id === 'a2' ? new Promise((resolve) => (resolveA2 = resolve)) : Promise.resolve('rejected')
      },
      decide: (item, decision) => decided.push([item.id, decision]),
    })
    const emit = (id: string) => listeners.forEach((listener) => listener({ type: 'approval:required', correlationId: id, payload: { approvalId: id } } as unknown as ForgeEvent))
    emit('a1')
    emit('v1')
    emit('a2')
    emit('a2') // duplicate while the dialog is open: one prompt only
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(prompted).toEqual(['a1', 'a2'])
    expect(decided).toEqual([['a1', 'rejected']])
    // a2 was cancelled while its dialog was open: the late answer is ignored.
    store.set('a2', approval({ id: 'a2', status: 'cancelled' }))
    resolveA2('approved')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(decided).toEqual([['a1', 'rejected']])
    expect(isQuietVerifierApproval({ requestedBy: 'verifier:x' })).toBe(true)
    expect(isQuietVerifierApproval({ requestedBy: 'agent-verifier:x' })).toBe(false)
  })

  it('discards an open native dialog response when shutdown disposes approval routing', async () => {
    let emit!: (event: ForgeEvent) => void
    let resolveDialog!: (decision: 'approved') => void
    const store = vi.fn(() => approval({ id: 'pending' }))
    const decide = vi.fn()
    const unsubscribe = vi.fn()
    const onError = vi.fn()
    const dispose = registerApprovalPrompts({
      events: { on: (_type, listener) => { emit = listener; return unsubscribe } },
      approvals: { getById: store },
      prompt: () => new Promise((resolve) => { resolveDialog = resolve }),
      decide,
      onError,
    })
    const event = { type: 'approval:required', correlationId: 'pending', payload: {} } as unknown as ForgeEvent
    emit(event)
    expect(store).toHaveBeenCalledOnce()
    dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
    store.mockImplementation(() => { throw new Error('SQLite has closed') })
    resolveDialog('approved')
    // An event already captured for delivery can reach the disposed listener too.
    emit(event)
    await new Promise((resolve) => setImmediate(resolve))
    expect(store).toHaveBeenCalledOnce()
    expect(decide).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('main.ts routes approval:required only through registerApprovalPrompts (no renderer decide channel)', () => {
    const main = read('electron/main.ts')
    expect(main).toContain('registerApprovalPrompts({')
    expect(main).not.toMatch(/forge\.events\.on\('approval:required'/)
    expect(Object.values(IpcChannels).some((channel) => /approval:(decide|approve)/.test(channel))).toBe(false)
  })
})

describe('worker activity routing', () => {
  it('drops planner and internal (reviewer) output, forwards worker events bounded + redacted, chat to chat', () => {
    vi.useFakeTimers()
    try {
      const activity: ForgeEvent[] = []
      const chat: AgentEvent[] = []
      const router = new AgentActivityRouter({
        sendActivity: (event) => activity.push(event),
        sendChat: (event) => chat.push(event),
        isInternalSession: (id) => id === 'reviewer-session',
        maxPerWindow: 5,
        flushMs: 100,
      })
      const worker = { providerId: 'opencode', agentId: 'agent-1', workflowId: 'w1', taskId: 't1', sessionId: 'worker-session' }
      expect(router.route({ type: 'text_delta', sessionId: 'planner', messageId: 'm', delta: 'PLAN SECRET', providerId: 'opencode', workflowId: 'w1' })).toBe('planner_dropped')
      expect(router.route({ type: 'text_delta', sessionId: 'reviewer-session', messageId: 'm', delta: 'REVIEW RAW', providerId: 'opencode' })).toBe('internal_dropped')
      expect(router.route({ type: 'text_delta', sessionId: 'chat-1', messageId: 'm', delta: 'hi', providerId: 'opencode' })).toBe('chat')
      expect(chat).toHaveLength(1)
      for (let index = 0; index < 50; index += 1) router.route({ ...worker, type: 'text_delta', messageId: 'm', delta: `chunk ${index} token=supersecretvalue123 ` })
      expect(activity).toHaveLength(0) // coalesced
      vi.advanceTimersByTime(150)
      expect(activity).toHaveLength(1)
      expect(activity[0]).toMatchObject({ type: 'agent:activity', workflowId: 'w1', taskId: 't1', agentId: 'agent-1', sequence: 0, payload: { kind: 'output' } })
      expect(String(activity[0].payload.text).length).toBeLessThanOrEqual(500)
      expect(String(activity[0].payload.text)).not.toContain('supersecretvalue123')
      router.route({ ...worker, type: 'tool_activity', activity: { id: 'x', toolType: 'edit_file', title: 'write C:\\Users\\me\\repo\\a.ts', status: 'completed', startedAt: 1 } })
      expect(String(activity.at(-1)!.payload.text)).toContain('<path>')
      expect(String(activity.at(-1)!.payload.text)).not.toContain('C:\\Users')
      for (let index = 0; index < 20; index += 1) router.route({ ...worker, type: 'error', error: `boom ${index}` })
      expect(activity.length).toBeLessThanOrEqual(5) // rate-limited per window
      expect(JSON.stringify(activity)).not.toMatch(/PLAN SECRET|REVIEW RAW/)
      router.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('W-6 FORGE_USER_DATA_DIR isolation', () => {
  it('accepts only an absolute directory (created), refuses relative / empty values, null when unset', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-w6-'))
    try {
      const target = path.join(base, 'nested', 'profile')
      expect(resolveUserDataOverride({ [USER_DATA_ENV]: target })).toBe(path.resolve(target))
      expect(fs.statSync(target).isDirectory()).toBe(true)
      expect(resolveUserDataOverride({})).toBeNull()
      expect(() => resolveUserDataOverride({ [USER_DATA_ENV]: 'relative/dir' })).toThrow(/absolute/)
      expect(() => resolveUserDataOverride({ [USER_DATA_ENV]: '   ' })).toThrow(/absolute/)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('main.ts applies the override before anything reads userData or opens the database', () => {
    const main = read('electron/main.ts')
    const setPath = main.indexOf("app.setPath('userData', userDataOverride)")
    expect(setPath).toBeGreaterThan(0)
    for (const later of ["app.getPath('userData')", 'createForgeContext(userDataPath)', 'new OpencodeRuntime(']) {
      expect(main.indexOf(later), later).toBeGreaterThan(setPath)
    }
    const lock = main.indexOf('app.requestSingleInstanceLock()')
    expect(lock).toBeGreaterThan(main.indexOf("app.setPath('userData'"))
    expect(lock).toBeLessThan(main.indexOf("app.getPath('userData')"))
  })
})

describe('default model settings', () => {
  it('liveRef reflects the current setting; unavailable models are never stored', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-dm-'))
    try {
      const catalog = { listModels: async () => [{ providerId: 'p', models: [{ id: 'p/a', name: 'a', providerId: 'p', isFree: true, cost: { input: 0, output: 0 } }] }] }
      const settings = new DefaultModelSettings(base, catalog, { providerId: 'p', modelId: 'p/default' })
      const live = settings.liveRef()
      expect({ ...live }).toEqual({ providerId: 'p', modelId: 'p/default' })
      expect(settings.isUserSet).toBe(false)
      await expect(settings.set({ providerId: 'p', modelId: 'p/missing' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await settings.set({ providerId: 'p', modelId: 'p/a' })
      expect({ ...live }).toEqual({ providerId: 'p', modelId: 'p/a' })
      expect(new DefaultModelSettings(base, catalog).get()).toEqual({ providerId: 'p', modelId: 'p/a' })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('delivery report sanitization', () => {
  it('strips local paths from the report crossing to the renderer', () => {
    const json = sanitizeReport({
      project: { id: 'p', name: 'Demo', path: 'C:\\Users\\me\\repo' },
      merge: { mergeCommitSha: 'a', worktreePath: 'C:\\Users\\me\\repo' },
      mergeApprovals: [{ binding: { repoPath: 'C:\\Users\\me\\repo', targetBranch: 'main' } }],
      tasks: [{ failureReason: 'failed at C:\\Users\\me\\repo\\x.ts' }],
    })
    expect(JSON.stringify(json)).not.toContain('C:\\\\Users')
    expect(json).toMatchObject({ project: { path: '(local repository)' }, merge: { worktreePath: '(local worktree)' }, mergeApprovals: [{ binding: { targetBranch: 'main' } }] })
  })
})

describe('PipelineCoordinator', () => {
  function fakeRepos(state: { taskStatus: string; runs: Array<{ attemptId: string; status: string; failureClass: string | null; createdAt: number; profileId?: string | null }>; workflowStatus: string; checks?: Array<{ kind: string; status: string; executionId: string | null; details: { error?: string } }> }) {
    const attempt = { id: 'att-1', taskId: 't1', workflowId: 'w1', state: 'succeeded' }
    return {
      tasks: { getById: () => ({ id: 't1', workflowId: 'w1', status: state.taskStatus }), listByWorkflow: () => [{ id: 't1', workflowId: 'w1', status: state.taskStatus }] },
      workflows: { getById: () => ({ id: 'w1', projectId: 'p1', status: state.workflowStatus }), list: () => [{ id: 'w1', projectId: 'p1', status: state.workflowStatus }] },
      dispatch: { latestForTask: () => attempt },
      verification: { listRunsByTask: () => state.runs, listChecks: () => state.checks ?? [] },
      integration: { latestRun: () => null },
      projects: {},
    }
  }

  it('is idempotent, serializes per workflow and re-drives a crashed (running) verification only on startup', async () => {
    const state = { taskStatus: 'review', workflowStatus: 'executing', runs: [] as Array<{ attemptId: string; status: string; failureClass: string | null; createdAt: number }> }
    const listeners: Array<(event: ForgeEvent) => void> = []
    let active = 0
    let maxActive = 0
    const verifyAttempt = vi.fn(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 20))
      active -= 1
      state.runs.push({ attemptId: 'att-1', status: 'passed', failureClass: null, createdAt: Date.now() })
      state.taskStatus = 'completed'
      return { runId: 'r', status: 'passed', passed: true, failureClass: null, reason: null, diffHash: null, taskStatus: 'completed', retryScheduled: false } as never
    })
    const emitted: string[] = []
    const coordinator = new PipelineCoordinator({
      repositories: fakeRepos(state) as never,
      events: { on: (_type, listener) => (listeners.push(listener), () => undefined), emit: (draft) => (emitted.push(draft.type), {} as ForgeEvent) },
      verification: { verifyAttempt },
      integration: { integrate: vi.fn(), reintegrate: vi.fn() },
      profiles: { getApproved: () => ({ id: 'test-profile' }) },
    })
    coordinator.start() // redrive: schedules the task in review once
    const review = { type: 'task:updated', workflowId: 'w1', taskId: 't1', payload: { status: 'review' } } as unknown as ForgeEvent
    listeners.forEach((listener) => listener(review))
    listeners.forEach((listener) => listener(review))
    await coordinator.whenIdle()
    expect(verifyAttempt).toHaveBeenCalledTimes(1)
    expect(maxActive).toBe(1)
    expect(emitted).toEqual(['verification:completed'])

    // A 'running' run left by a crashed process: only a re-drive verifies again.
    state.taskStatus = 'review'
    state.runs = [{ attemptId: 'att-1', status: 'running', failureClass: null, createdAt: 1 }]
    expect(coordinator.verificationDue('t1', 'event')).toBeNull()
    expect(coordinator.verificationDue('t1', 'redrive')?.id).toBe('att-1')
    state.runs = [{ attemptId: 'att-1', status: 'running', failureClass: null, createdAt: 1, profileId: 'approved-profile' }]
    expect(coordinator.verificationDue('t1', 'redrive')).toBeNull() // command may have started
    // Holds that need a human are never retried automatically.
    state.runs = [{ attemptId: 'att-1', status: 'blocked', failureClass: 'unscannable_content', createdAt: 1 }]
    expect(coordinator.verificationDue('t1', 'redrive')).toBeNull()
    state.runs = [{ attemptId: 'att-1', status: 'blocked', failureClass: 'command_failed', createdAt: 1, profileId: 'old-profile' }]
    state.checks = [{ kind: 'command', status: 'passed', executionId: 'execution-1', details: {} }, { kind: 'command', status: 'error', executionId: null, details: { error: 'PERMISSION_DENIED: outside worktree' } }]
    expect(coordinator.verificationDue('t1', 'redrive')).toBeNull()
    state.checks = [{ kind: 'command', status: 'error', executionId: null, details: { error: 'PERMISSION_DENIED: outside worktree' } }]
    expect(coordinator.verificationDue('t1', 'redrive')?.id).toBe('att-1')
    state.runs = [{ attemptId: 'att-1', status: 'error', failureClass: 'internal_error', createdAt: 1 }]
    expect(coordinator.verificationDue('t1', 'redrive')?.id).toBe('att-1')
    state.runs = [{ attemptId: 'att-1', status: 'error', failureClass: 'internal_error', createdAt: 1, profileId: 'approved-profile' }]
    expect(coordinator.verificationDue('t1', 'redrive')).toBeNull() // no automatic command replay
    state.runs = [1, 2, 3].map((n) => ({ attemptId: 'att-1', status: 'error', failureClass: 'internal_error', createdAt: n }))
    expect(coordinator.verificationDue('t1', 'redrive')).toBeNull() // bounded automatic re-runs
    expect(await coordinator.dispose()).toBe(true)
  })

  it('does not redrive an invalid review by replaying approved commands', async () => {
    const state = { taskStatus: 'review', workflowStatus: 'executing', runs: [] as Array<{ attemptId: string; status: string; failureClass: string | null; createdAt: number }> }
    const verifyAttempt = vi.fn(async (attemptId: string) => {
      const failed = state.runs.length === 0
      state.runs.push({ attemptId, status: failed ? 'error' : 'passed', failureClass: failed ? 'review_invalid' : null, createdAt: Date.now() + state.runs.length, profileId: 'approved-profile' })
      if (!failed) state.taskStatus = 'completed'
      return {
        runId: `run-${state.runs.length}`, status: failed ? 'error' : 'passed', passed: !failed,
        failureClass: failed ? 'review_invalid' : null, reason: failed ? 'no final answer' : null,
        diffHash: 'same-head', taskStatus: state.taskStatus, retryScheduled: false,
      } as never
    })
    const coordinator = new PipelineCoordinator({
      repositories: fakeRepos(state) as never,
      events: { on: () => () => undefined, emit: () => ({} as ForgeEvent) },
      verification: { verifyAttempt },
      integration: { integrate: vi.fn(), reintegrate: vi.fn() },
      profiles: { getApproved: () => ({ id: 'test-profile' }) },
      maxAutoVerificationRuns: 3,
    })
    coordinator.start()
    await coordinator.whenIdle()
    expect(verifyAttempt).toHaveBeenCalledTimes(1)
    expect(coordinator.verificationDue('t1', 'redrive')).toBeNull()
    expect(state.runs.map((run) => run.status)).toEqual(['error'])
    expect(await coordinator.dispose()).toBe(true)
  })
})
