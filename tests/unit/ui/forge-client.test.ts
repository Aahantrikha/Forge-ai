import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

async function loadClient(bridge?: unknown) {
  vi.resetModules()
  if (bridge === undefined) vi.stubGlobal('window', undefined)
  else vi.stubGlobal('window', { forgeAI: bridge })
  return import('../../../src/app/forge-client')
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('forgeClient without the Electron bridge', () => {
  it('reports unavailability and rejects with NOT_AVAILABLE instead of faking data', async () => {
    const { forgeClient } = await loadClient()
    expect(forgeClient.bridgeAvailable()).toBe(false)
    expect(forgeClient.isAvailable('forge:report:get')).toBe(false)
    await expect(forgeClient.getReport('w1')).rejects.toMatchObject({ code: 'NOT_AVAILABLE' })
    await expect(forgeClient.listProjects()).rejects.toMatchObject({ code: 'NOT_AVAILABLE' })
    expect(forgeClient.onForgeEvent(() => undefined)).toBeTypeOf('function')
  })
})

describe('forgeClient with a B+C-only bridge (no task-W namespaces)', () => {
  it('forwards bounded workflow message-page requests through the typed bridge', async () => {
    const page = { messages: [], nextCursor: 12, hasMore: true }
    const bridge = { messages: { listPage: vi.fn(async () => page) } }
    const { forgeClient } = await loadClient(bridge)

    await expect(forgeClient.listMessagePage({ workflowId: 'w1', limit: 50 })).resolves.toEqual(page)
    expect(bridge.messages.listPage).toHaveBeenCalledWith({ workflowId: 'w1', limit: 50 })
  })

  it('routes B+C calls to the bridge with exactly the contract request shapes', async () => {
    const bridge = {
      workflow: {
        approvePlan: vi.fn(async () => ({ approved: false, reason: 'user_declined' })),
        createPlan: vi.fn(async () => ({ workflowId: 'w1' })),
        startExecution: vi.fn(async () => ({ started: false, reason: 'user_declined' })),
        renewExecutionApproval: vi.fn(async () => ({ workflowId: 'w1', executionApproved: true })),
        rejectPlan: vi.fn(async () => ({})),
        list: vi.fn(async () => []),
        pause: vi.fn(async () => ({})),
      },
      assignment: { autoAssign: vi.fn(async () => ({})), revoke: vi.fn(async () => ({})), setPolicy: vi.fn(async () => ({})) },
      profile: { list: vi.fn(async () => []) },
      project: { register: vi.fn(async () => null) },
    }
    const { forgeClient } = await loadClient(bridge)
    expect(forgeClient.bridgeAvailable()).toBe(true)

    // Approve: the renderer only forwards the fingerprint; main decides (G-3).
    const result = await forgeClient.approvePlan('w1', 'f'.repeat(64))
    expect(bridge.workflow.approvePlan).toHaveBeenCalledWith({ workflowId: 'w1', planFingerprint: 'f'.repeat(64) })
    expect(result).toEqual({ approved: false, reason: 'user_declined' })

    await forgeClient.createPlan({ projectId: 'p1', goal: 'Ship it' })
    expect(bridge.workflow.createPlan).toHaveBeenCalledWith({ projectId: 'p1', goal: 'Ship it' })
    await forgeClient.startExecution('w1')
    expect(bridge.workflow.startExecution).toHaveBeenCalledWith({ workflowId: 'w1' })
    await forgeClient.renewExecutionApproval('w1')
    expect(bridge.workflow.renewExecutionApproval).toHaveBeenCalledWith({ workflowId: 'w1' })
    await forgeClient.rejectPlan('w1', 'bad plan')
    expect(bridge.workflow.rejectPlan).toHaveBeenCalledWith({ workflowId: 'w1', reason: 'bad plan' })
    await forgeClient.listWorkflows('p1')
    expect(bridge.workflow.list).toHaveBeenCalledWith({ projectId: 'p1' })
    await forgeClient.pauseWorkflow('w1')
    expect(bridge.workflow.pause).toHaveBeenCalledWith({ workflowId: 'w1' })
    await forgeClient.autoAssign('w1')
    expect(bridge.assignment.autoAssign).toHaveBeenCalledWith({ workflowId: 'w1' })
    await forgeClient.revokeAssignment('t1', 'wrong agent')
    expect(bridge.assignment.revoke).toHaveBeenCalledWith({ taskId: 't1', reason: 'wrong agent' })
    await forgeClient.setPolicy(null, { mode: 'manual', allowedProfileIds: [], requireRoleMatch: true, maxAutoAssignmentsPerProfile: 1 })
    expect(bridge.assignment.setPolicy).toHaveBeenCalledWith({
      workflowId: null,
      policy: { mode: 'manual', allowedProfileIds: [], requireRoleMatch: true, maxAutoAssignmentsPerProfile: 1 },
    })
    await forgeClient.listProfiles()
    expect(bridge.profile.list).toHaveBeenCalledWith({ includeArchived: true })
    expect(await forgeClient.registerProject()).toBeNull()
  })

  it('marks every W channel unavailable and rejects their calls', async () => {
    const { forgeClient, W_CHANNELS } = await loadClient({ workflow: {} })
    for (const channel of Object.keys(W_CHANNELS) as Array<keyof typeof W_CHANNELS>) expect(forgeClient.isAvailable(channel)).toBe(false)
    await expect(forgeClient.approveMerge('w1')).rejects.toMatchObject({ code: 'NOT_AVAILABLE', channel: 'forge:merge:approve' })
    await expect(forgeClient.getTaskDetail('t1')).rejects.toMatchObject({ code: 'NOT_AVAILABLE' })
  })
})

describe('forgeClient with task-W namespaces present', () => {
  it('maps W channels onto bridge methods and normalizes the responses', async () => {
    const bridge = {
      merge: {
        approve: vi.fn(async () => ({ approved: false, reason: 'user_declined' })),
        execute: vi.fn(async () => ({ mergeCommitSha: 'x' })),
        reject: vi.fn(async () => ({})),
        get: vi.fn(async () => ({ merge: null })),
      },
      task: { getLogs: vi.fn(async () => ({ entries: ['a'], nextCursor: null })), retry: vi.fn(async () => ({})) },
      report: { get: vi.fn(async () => ({ markdown: '# Done', json: { ok: true } })) },
      settings: { getDefaultModel: vi.fn(async () => ({ providerId: 'p', modelId: 'm' })), setDefaultModel: vi.fn(async (m: unknown) => m) },
      verification: {
        // W contract: approve takes { projectId, version }; the client resolves the version and re-reads the state from main.
        getProfile: vi
          .fn()
          .mockResolvedValueOnce({ profile: { id: 'v', version: 3, status: 'pending_approval', commands: [] }, approved: false, proposed: [] })
          .mockResolvedValueOnce({ profile: { id: 'v', version: 3, status: 'approved', commands: [] }, approved: true, proposed: [] }),
        approveProfile: vi.fn(async () => ({ approved: true, version: 3 })),
      },
    }
    const { forgeClient } = await loadClient(bridge)
    expect(forgeClient.isAvailable('forge:merge:approve')).toBe(true)
    expect(forgeClient.isAvailable('forge:integration:get')).toBe(false)

    expect(await forgeClient.approveMerge('w1')).toEqual({ approved: false, reason: 'user_declined' })
    expect(bridge.merge.approve).toHaveBeenCalledWith({ workflowId: 'w1' })
    await forgeClient.executeMerge('w1')
    expect(bridge.merge.execute).toHaveBeenCalledWith({ workflowId: 'w1' })
    await forgeClient.rejectMerge('w1', 'not now')
    expect(bridge.merge.reject).toHaveBeenCalledWith({ workflowId: 'w1', reason: 'not now' })
    expect(await forgeClient.getMerge('w1')).toBeNull()
    expect((await forgeClient.getTaskLogs({ taskId: 't1', limit: 200 })).entries[0].text).toBe('a')
    // W contract: { taskId, attemptId?, cursor? } — the page size is fixed by main.
    expect(bridge.task.getLogs).toHaveBeenCalledWith({ taskId: 't1' })
    await forgeClient.getTaskLogs({ taskId: 't1', cursor: 42 })
    expect(bridge.task.getLogs).toHaveBeenLastCalledWith({ taskId: 't1', cursor: '42' })
    await forgeClient.retryTask('t1')
    expect(bridge.task.retry).toHaveBeenCalledWith({ taskId: 't1' })
    expect(await forgeClient.getReport('w1')).toEqual({ markdown: '# Done', json: { ok: true } })
    expect(await forgeClient.getDefaultModel()).toEqual({ providerId: 'p', modelId: 'm' })
    expect(await forgeClient.setDefaultModel({ providerId: 'p', modelId: 'n' })).toEqual({ providerId: 'p', modelId: 'n' })
    expect((await forgeClient.approveVerificationProfile('proj', 'v')).profile?.status).toBe('approved')
    expect(bridge.verification.approveProfile).toHaveBeenCalledWith({ projectId: 'proj', version: 3 })
  })
})

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
}

describe('renderer source guarantees for the Agent Workspace', () => {
  const root = join(__dirname, '..', '..', '..')
  const files = [...walk(join(root, 'src', 'views', 'agents')), ...walk(join(root, 'src', 'components', 'agents')), ...walk(join(root, 'src', 'app'))].filter((file) =>
    /\.(ts|tsx)$/.test(file)
  )

  it('never renders raw HTML (no dangerouslySetInnerHTML / innerHTML)', () => {
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(source, relative(root, file)).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\s*=/)
    }
  })

  it('only forge-client.ts touches the preload bridge', () => {
    for (const file of files) {
      if (file.endsWith('forge-client.ts') || file.endsWith('agents.ts') || file.endsWith('navigation.ts')) continue
      const source = readFileSync(file, 'utf8')
      expect(source, relative(root, file)).not.toMatch(/forgeApi|window\.forgeAI|shared\/bridge/)
    }
  })

  it('neither screens nor src/app/** construct an approval result locally (approvals come from main)', () => {
    const scanned = files.filter((f) => f.includes(join('src', 'views', 'agents')) || f.includes(join('src', 'app')) || f.includes(join('src', 'components', 'agents')))
    expect(scanned.some((f) => f.endsWith('forge-client.ts'))).toBe(true)
    for (const file of scanned) {
      const source = readFileSync(file, 'utf8')
      expect(source, relative(root, file)).not.toMatch(/approved:\s*true\b|executionApproved:\s*true\b|status:\s*'approved'|started:\s*true\b/)
    }
  })
})
