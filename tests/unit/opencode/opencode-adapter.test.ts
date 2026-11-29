/**
 * OpencodeAdapter and entry-point security (M5.2-G audit regressions).
 *
 * The OpenCode HTTP API is scripted (FakeOpencodeServer); the adapter, the
 * permission mediator, the model gateway, the chat service and the planning
 * engine are the real implementations.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import { ProjectContextSchema, type ProjectContext } from '../../../src/shared/domain'
import { AgentService } from '../../../electron/agent-service'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { ChatHistoryService } from '../../../electron/chat-history-service'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { DEFAULT_PLANNING_CONFIG } from '../../../electron/planning/planning-config'
import { PlanningEngine } from '../../../electron/planning/planning-engine'
import { FakeRuntime } from './fake-opencode'

let base: string
let workspace: string
let runtime: FakeRuntime
let adapter: OpencodeAdapter
let events: AgentEvent[]

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function errorsFor(sessionId: string): string[] {
  return events.flatMap((event) => (event.type === 'error' && event.sessionId === sessionId ? [event.error] : []))
}

function toolPart(sessionID: string, tool: string, callID: string) {
  return {
    type: 'message.part.updated',
    properties: { sessionID, part: { type: 'tool', tool, callID, sessionID, state: { status: 'pending', input: {} } } },
  }
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-adapter-')))
  workspace = path.join(base, 'workspace')
  fs.mkdirSync(workspace)
  fs.writeFileSync(path.join(workspace, 'a.ts'), 'alpha')
  runtime = new FakeRuntime(path.join(base, 'opencode'))
  events = []
  adapter = new OpencodeAdapter((event) => events.push(event), runtime.asRuntime(), {
    streamReadyTimeoutMs: 150,
    streamRetryMs: 20,
  })
})

afterEach(async () => {
  await adapter.dispose()
  fs.rmSync(base, { recursive: true, force: true })
})

it('keeps missing and incomplete provider prices unknown', async () => {
  runtime.server.listProviders = async () => ({
    all: [{ id: 'opencode', models: {
      absent: {},
      incomplete: { cost: { input: 0 } },
      invalid: { cost: { input: -1, output: 0 } },
      free: { cost: { input: 0, output: 0 } },
      paid: { cost: { input: 1, output: 2 } },
      cache: { cost: { input: 0, output: 0, cache: { read: 1 } } },
    } }],
  })
  const models = Object.fromEntries((await adapter.listModels()).map((model) => [model.id, model]))
  for (const id of ['absent', 'incomplete', 'invalid']) {
    expect(models['opencode/' + id]).toMatchObject({ pricing: 'unknown', isFree: false })
    expect(models['opencode/' + id].cost).toBeUndefined()
  }
  expect(models['opencode/free']).toMatchObject({ pricing: 'free', isFree: true, cost: { input: 0, output: 0 } })
  expect(models['opencode/paid']).toMatchObject({ pricing: 'paid', isFree: false })
  expect(models['opencode/cache']).toMatchObject({ pricing: 'paid', isFree: false })
})

describe('OpencodeAdapter: execution profile binding', () => {
  it('refuses a prompt that names no execution profile and sends nothing', async () => {
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'chat' })
    await expect(adapter.submitPrompt({ sessionId: session.id, prompt: 'hi', workspacePath: workspace })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    expect(runtime.server.prompts).toEqual([])
  })

  it('refuses to prompt a session bound to another profile, records it, and sends nothing', async () => {
    const worker = await adapter.createSession({ workspacePath: workspace, executionProfile: 'worker', agentId: 'agent-1' })
    const planner = await adapter.createSession({ workspacePath: workspace, executionProfile: 'planner' })
    for (const [sessionId, wrong] of [
      [worker.id, 'chat'],
      [worker.id, 'planner'],
      [planner.id, 'chat'],
      [planner.id, 'worker'],
    ] as const) {
      await expect(
        adapter.submitPrompt({ sessionId, prompt: 'write a file', workspacePath: workspace, executionProfile: wrong, agentId: 'agent-1' })
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }
    expect(runtime.server.prompts).toEqual([])
    expect(runtime.records.filter((record) => record.kind === 'profile_mismatch')).toHaveLength(4)
  })

  it('never resumes a planner session, never resumes an agent session as chat, and resumes chat as chat', async () => {
    await expect(
      adapter.submitPrompt({ sessionId: 'ses_old_planner', prompt: 'p', workspacePath: workspace, executionProfile: 'planner' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      adapter.submitPrompt({ sessionId: 'ses_old_agent', prompt: 'p', workspacePath: workspace, executionProfile: 'chat', agentId: 'agent-1' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    // Workflow-bound without an agent = a persisted planner session: never resumed as chat.
    await expect(
      adapter.submitPrompt({ sessionId: 'ses_old_wf', prompt: 'p', workspacePath: workspace, executionProfile: 'chat', workflowId: 'w1' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(runtime.mediator.listBindings()).toEqual([])
    expect(runtime.server.prompts).toEqual([])

    await adapter.submitPrompt({ sessionId: 'ses_old_chat', prompt: 'p', workspacePath: workspace, executionProfile: 'chat' })
    expect(runtime.mediator.getBinding('ses_old_chat')).toMatchObject({ profile: 'chat', toolRoot: workspace, agentId: null })
    expect(runtime.server.prompts).toHaveLength(1)
  })
})

describe('OpencodeAdapter: planner deny-all', () => {
  it('fails the run on a tool invocation the server refused by rule, aborts it, and refuses further prompts', async () => {
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'planner' })
    const directory = runtime.mediator.getBinding(session.id)!.directory
    await adapter.submitPrompt({ sessionId: session.id, prompt: 'plan', workspacePath: workspace, executionProfile: 'planner' })

    // `read` is denied by server rule: OpenCode raises no permission request for it.
    runtime.server.emit(directory, toolPart(session.id, 'read', 'call_1'))
    await waitFor(() => runtime.server.calls.includes(`abort:${session.id}`))
    expect(runtime.mediator.isPoisoned(session.id)).toBe(true)
    expect(errorsFor(session.id).some((error) => error.includes('Security policy'))).toBe(true)
    expect(runtime.records.map((record) => record.kind)).toContain('profile_violation')

    await expect(
      adapter.submitPrompt({ sessionId: session.id, prompt: 'again', workspacePath: workspace, executionProfile: 'planner' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(runtime.server.prompts).toHaveLength(1)
    expect(fs.readdirSync(workspace)).toEqual(['a.ts'])
  })

  it('in a worker session a native tool attempt is recorded but is not a violation', async () => {
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'worker', agentId: 'agent-1' })
    const directory = runtime.mediator.getBinding(session.id)!.directory
    await adapter.submitPrompt({ sessionId: session.id, prompt: 'go', workspacePath: workspace, executionProfile: 'worker', agentId: 'agent-1' })
    runtime.server.emit(directory, toolPart(session.id, 'bash', 'call_1'))
    runtime.server.emit(directory, toolPart(session.id, 'bash', 'call_1'))
    runtime.server.emit(directory, toolPart(session.id, 'forge_write_file', 'call_2'))
    expect(runtime.records.filter((record) => record.kind === 'native_tool_rejected')).toHaveLength(1)
    expect(runtime.mediator.isPoisoned(session.id)).toBe(false)
  })

  it('cancelling a planner run releases its binding for good', async () => {
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'planner' })
    await adapter.cancel(session.id)
    expect(runtime.server.calls).toContain(`abort:${session.id}`)
    expect(runtime.mediator.getBinding(session.id)).toBeNull()
  })
})

describe('OpencodeAdapter: event stream and server failures fail closed', () => {
  it('never sends a prompt while the event stream is not live', async () => {
    runtime.server.streamOpens = false
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'chat' })
    await expect(
      adapter.submitPrompt({ sessionId: session.id, prompt: 'hi', workspacePath: workspace, executionProfile: 'chat' })
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(runtime.server.prompts).toEqual([])
  })

  it('an SSE drop mid-run fails that run: error emitted, pending requests rejected before the abort', async () => {
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'chat' })
    const idle = await adapter.createSession({ workspacePath: workspace, executionProfile: 'chat' })
    const directory = runtime.mediator.getBinding(session.id)!.directory
    await adapter.submitPrompt({ sessionId: session.id, prompt: 'hi', workspacePath: workspace, executionProfile: 'chat' })
    runtime.server.pending = [{ id: 'per_pending1', sessionID: session.id, permission: 'forge_read_file' }]

    runtime.server.drop(directory)
    await waitFor(() => runtime.server.calls.includes(`abort:${session.id}`))
    const rejectAt = runtime.server.calls.indexOf('reject:per_pending1')
    expect(rejectAt).toBeGreaterThanOrEqual(0)
    expect(rejectAt).toBeLessThan(runtime.server.calls.indexOf(`abort:${session.id}`))
    expect(runtime.server.calls.some((call) => call.startsWith('once:'))).toBe(false)
    expect(errorsFor(session.id).some((error) => error.includes('interrupted'))).toBe(true)
    // A session with no run in flight is not disturbed.
    expect(errorsFor(idle.id)).toEqual([])
    // The stream reconnects for later runs.
    await waitFor(() => runtime.server.hasStream(directory))
  })

  it('server exit releases every binding and fails every session', async () => {
    const chat = await adapter.createSession({ workspacePath: workspace, executionProfile: 'chat' })
    const worker = await adapter.createSession({ workspacePath: workspace, executionProfile: 'worker', agentId: 'agent-1' })
    runtime.simulateServerExit()
    expect(runtime.mediator.listBindings()).toEqual([])
    expect(runtime.mediator.claimTicket('read_file')).toBeNull()
    expect(errorsFor(chat.id)).toHaveLength(1)
    expect(errorsFor(worker.id)).toHaveLength(1)
  })
})

describe('entry points cannot cross execution profiles', () => {
  let context: ForgeContext
  let gateway: ModelGateway
  let chatService: AgentService

  beforeEach(() => {
    context = createForgeContext(path.join(base, 'userdata'))
    gateway = new ModelGateway(new ProviderRegistry(), context.repositories.modelSessions, context.events, context.logger, {
      maxAttempts: 1,
      timeoutMs: 5_000,
    })
    // Same composition as main.ts: provider events flow into the gateway.
    adapter = new OpencodeAdapter(
      (event) => {
        events.push(event)
        gateway.ingestProviderEvent(event)
      },
      runtime.asRuntime(),
      { streamReadyTimeoutMs: 150, streamRetryMs: 20 }
    )
    gateway.getRegistry().register(adapter)
    chatService = new AgentService(() => null, gateway, new ChatHistoryService(context.repositories.chatHistory))
    context.repositories.projects.upsert({ id: 'p1', name: 'P', path: workspace })
    context.repositories.workflows.create({ id: 'w1', projectId: 'p1', objective: 'x' })
    context.repositories.agents.create({
      id: 'agent-1',
      workflowId: 'w1',
      role: 'backend',
      systemInstructions: 'x',
      modelConfig: { providerId: 'opencode', modelId: 'opencode/big-pickle' },
      availableTools: ['read_file', 'write_file'],
      filesystemPermissions: { roots: [workspace], writableOwnership: ['**'] },
      workingDirectory: workspace,
    })
  })

  afterEach(() => {
    disposeForgeContext(context)
  })

  it('the chat IPC service cannot prompt or cancel a worker or planner session', async () => {
    const worker = await gateway.createSession({
      providerId: 'opencode',
      workspacePath: workspace,
      executionProfile: 'worker',
      agentId: 'agent-1',
      workflowId: 'w1',
    })
    const planner = await gateway.createSession({ providerId: 'opencode', workspacePath: workspace, executionProfile: 'planner' })
    for (const id of [worker.providerSessionId, worker.id, planner.providerSessionId, planner.id]) {
      await expect(chatService.submitPrompt('opencode', { sessionId: id, prompt: 'write x', workspacePath: workspace })).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(chatService.cancel('opencode', id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }
    expect(runtime.server.prompts).toEqual([])
    expect(runtime.server.calls.some((call) => call.startsWith('abort:'))).toBe(false)

    const chat = await chatService.createSession('opencode', { workspacePath: workspace })
    await chatService.submitPrompt('opencode', { sessionId: chat.id, prompt: 'hello', workspacePath: workspace })
    expect(runtime.server.prompts).toEqual([expect.objectContaining({ sessionId: chat.id, text: 'hello' })])
    expect(runtime.mediator.getBinding(chat.id)?.profile).toBe('chat')
  })

  it('the gateway refuses a caller whose profile differs from the session it created', async () => {
    const chat = await gateway.createSession({ providerId: 'opencode', workspacePath: workspace, executionProfile: 'chat' })
    await expect(gateway.submitPrompt({ sessionId: chat.id, prompt: 'x', executionProfile: 'worker' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await expect(gateway.generateText({ sessionId: chat.id, prompt: 'x', executionProfile: 'planner' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    expect(runtime.server.prompts).toEqual([])
  })

  it('the planning engine refuses a non-planner session before any prompt is sent', async () => {
    const chat = await gateway.createSession({ providerId: 'opencode', workspacePath: workspace, executionProfile: 'chat' })
    const engine = new PlanningEngine({ contextBuilder: { build: () => projectContext('p1') }, gateway })
    await expect(
      engine.plan({ goal: 'Plan it', projectId: 'p1', workflowId: 'w1', sessionId: chat.id })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED', stage: 'generation_failed' })
    expect(runtime.server.prompts).toEqual([])
  })

  it('a planning run fails when the model invokes any tool, and the session is aborted', async () => {
    const planner = await gateway.createSession({ providerId: 'opencode', workspacePath: workspace, executionProfile: 'planner' })
    const directory = runtime.mediator.getBinding(planner.providerSessionId)!.directory
    runtime.server.onPrompt = (sessionId) => {
      queueMicrotask(() => runtime.server.emit(directory, toolPart(sessionId, 'bash', 'call_1')))
    }
    const engine = new PlanningEngine({ contextBuilder: { build: () => projectContext('p1') }, gateway })
    const started = Date.now()
    await expect(
      engine.plan({ goal: 'Plan it', projectId: 'p1', workflowId: 'w1', sessionId: planner.id, timeoutMs: 20_000 })
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', stage: 'generation_failed' })
    // Failed by the security violation itself, not by waiting for a timeout.
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(runtime.server.calls).toContain(`abort:${planner.providerSessionId}`)
    expect(runtime.mediator.isPoisoned(planner.providerSessionId)).toBe(true)
    expect(fs.readdirSync(workspace)).toEqual(['a.ts'])
  })
})

function projectContext(projectId: string): ProjectContext {
  const content = '# Demo'
  const bytes = Buffer.byteLength(content, 'utf8')
  return ProjectContextSchema.parse({
    projectId,
    projectName: 'Demo',
    repoRemote: null,
    defaultBranch: 'main',
    root: '.',
    manifest: [{ path: 'README.md', extension: '.md', sizeBytes: bytes, depth: 1, directory: '', selectedForExcerpt: true }],
    excerpts: [{ path: 'README.md', reason: 'docs', content, bytes, truncated: false, untrusted: true }],
    diagnostics: {
      gitignoreLoaded: false,
      gitignoreInvalid: false,
      gitignoreTruncated: false,
      ignoredByGitignore: 0,
      excludedByName: 0,
      excludedAsBinary: 0,
      excludedAsSecret: 0,
      excludedAsLarge: 0,
      symlinksSkipped: 0,
      inaccessiblePaths: [],
      traversalTruncated: false,
      depthLimited: false,
    },
    bounds: {
      maxDepth: DEFAULT_PLANNING_CONFIG.maxContextDepth,
      maxFiles: DEFAULT_PLANNING_CONFIG.maxContextFiles,
      maxExcerptFiles: DEFAULT_PLANNING_CONFIG.maxContextExcerptFiles,
      maxExcerptBytes: DEFAULT_PLANNING_CONFIG.maxContextExcerptBytes,
      maxTotalBytes: DEFAULT_PLANNING_CONFIG.maxContextTotalBytes,
      usedBytes: bytes,
      totalTruncated: false,
    },
  })
}
