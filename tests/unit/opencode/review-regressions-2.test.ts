/**
 * Independent QA re-review of 6743f3f (fixes for R-1..R-5).
 *
 * Real OpencodeAdapter, PermissionMediator, ModelGateway, AgentService,
 * loopback ForgeToolServer and ForgeToolExecutor on a temporary SQLite DB.
 * Only the OpenCode HTTP API is scripted (FakeRuntime/FakeOpencodeServer).
 *
 * The N-1 regression test was the reviewer's RESIDUAL reproduction (it failed
 * on 6743f3f); its assertions describe the correct behaviour and now pass.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentService } from '../../../electron/agent-service'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { ChatHistoryService } from '../../../electron/chat-history-service'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { ForgeToolExecutor } from '../../../electron/opencode/forge-tools'
import { ForgeToolServer } from '../../../electron/opencode/forge-tool-server'
import { FakeRuntime } from './fake-opencode'

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let base: string
let root: string
let context: ForgeContext

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rereview-a-')))
  root = path.join(base, 'worktree')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  context = createForgeContext(path.join(base, 'userdata'))
  const repos = context.repositories
  repos.projects.upsert({ id: 'p1', name: 'P', path: root })
  repos.workflows.create({ id: 'w1', projectId: 'p1', objective: 'x' })
  const worktree = repos.worktrees.create({ workflowId: 'w1', sourceRepository: root, path: root, branch: 'forge/w1/x', baseCommit: 'abc' })
  repos.agents.create({
    id: 'agent-1',
    workflowId: 'w1',
    role: 'backend',
    systemInstructions: 'x',
    modelConfig: { providerId: 'opencode', modelId: 'opencode/big-pickle' },
    worktreeId: worktree.id,
    availableTools: ['read_file', 'write_file'],
    filesystemPermissions: { roots: [root], writableOwnership: ['src/**'] },
    workingDirectory: root,
  })
})

afterEach(() => {
  disposeForgeContext(context)
  fs.rmSync(base, { recursive: true, force: true })
})

function boot() {
  const runtime = new FakeRuntime(path.join(base, 'opencode'))
  const gateway = new ModelGateway(new ProviderRegistry(), context.repositories.modelSessions, context.events, context.logger, {
    maxAttempts: 1,
    timeoutMs: 5_000,
  })
  const adapter = new OpencodeAdapter((event) => gateway.ingestProviderEvent(event), runtime.asRuntime(), {
    streamReadyTimeoutMs: 150,
    streamRetryMs: 20,
  })
  gateway.getRegistry().register(adapter)
  const chat = new AgentService(() => null, gateway, new ChatHistoryService(context.repositories.chatHistory))
  return { runtime, gateway, adapter, chat }
}

describe('re-review: the stopped state is lifted only by a run that actually starts', () => {
  let toolServer: ForgeToolServer
  let token: string
  let url: string

  async function mcpWrite(file: string): Promise<boolean> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'write_file', arguments: { path: `src/${file}`, content: 'LATE' } },
      }),
    })
    const body = (await response.json()) as { result: { isError: boolean } }
    return body.result.isError
  }

  afterEach(async () => {
    await toolServer?.stop()
  })

  // Re-review finding N-1. agents/opencode.ts:532 calls mediator.resumeSession()
  // BEFORE promptAsync. If the prompt is never accepted, no new run exists, yet the
  // stop is lifted, so a late request from the cancelled run is granted again.
  it('N-1 regression: a re-prompt that fails to send does not lift the stop; a late request from the cancelled run stays refused', async () => {
    const { runtime, gateway, adapter } = boot()
    const executor = new ForgeToolExecutor({ repositories: context.repositories, getCommandRunner: () => null })
    toolServer = new ForgeToolServer({
      claimTicket: (tool) => runtime.mediator.claimTicket(tool),
      execute: (tool, args, ticket) => executor.execute(tool, args, ticket.binding),
    })
    const endpoint = await toolServer.start()
    token = endpoint.token
    url = endpoint.url
    try {
      const session = await gateway.createSession({
        providerId: 'opencode',
        workspacePath: root,
        executionProfile: 'worker',
        agentId: 'agent-1',
        workflowId: 'w1',
      })
      const sid = session.providerSessionId
      const directory = runtime.mediator.getBinding(sid)!.directory
      await gateway.submitPrompt({ sessionId: session.id, prompt: 'go', executionProfile: 'worker' })
      await gateway.cancel(session.id, 'opencode', 'worker')
      expect(runtime.mediator.isStopped(sid)).toBe(true)

      // The next prompt is refused by the server (network error, 5xx, quota...).
      runtime.server.promptAsync = async () => {
        throw new Error('HTTP 503')
      }
      await expect(gateway.submitPrompt({ sessionId: session.id, prompt: 'again', executionProfile: 'worker' })).rejects.toBeTruthy()

      // No run is in flight. A request raised by the cancelled run arrives late.
      runtime.server.emit(directory, { type: 'permission.asked', properties: { id: 'per_late_old_run', sessionID: sid, permission: 'forge_write_file' } })
      await waitFor(() => runtime.server.calls.some((call) => call.endsWith(':per_late_old_run')))
      expect(runtime.server.calls).not.toContain('once:per_late_old_run')
      expect(await mcpWrite('late.ts')).toBe(true)
      expect(fs.existsSync(path.join(root, 'src', 'late.ts'))).toBe(false)
    } finally {
      await adapter.dispose()
    }
  })
})

describe('re-review: the R-2 guard does not refuse legitimate sessions after a restart', () => {
  it('a chat session created through the chat IPC is still resumed as chat after a restart', async () => {
    const first = boot()
    const chat = await first.chat.createSession('opencode', { workspacePath: root })
    await first.adapter.dispose()

    const second = boot()
    await second.chat.submitPrompt('opencode', { sessionId: chat.id, prompt: 'hello again', workspacePath: root })
    expect(second.runtime.server.prompts).toEqual([expect.objectContaining({ sessionId: chat.id, text: 'hello again' })])
    expect(second.runtime.mediator.getBinding(chat.id)).toMatchObject({ profile: 'chat', toolRoot: root, agentId: null, workflowId: null })
    await second.adapter.dispose()
  })

  it('a worker session (workflow + agent) is still resumed as worker after a restart, and never as chat or planner', async () => {
    const first = boot()
    const worker = await first.gateway.createSession({
      providerId: 'opencode',
      workspacePath: root,
      executionProfile: 'worker',
      agentId: 'agent-1',
      workflowId: 'w1',
    })
    await first.adapter.dispose()

    const second = boot()
    for (const wrong of ['chat', 'planner'] as const) {
      await expect(second.gateway.submitPrompt({ sessionId: worker.id, prompt: 'x', executionProfile: wrong })).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
    }
    expect(second.runtime.server.prompts).toEqual([])
    await second.gateway.submitPrompt({ sessionId: worker.id, prompt: 'continue', executionProfile: 'worker' })
    expect(second.runtime.server.prompts).toHaveLength(1)
    expect(second.runtime.mediator.getBinding(worker.providerSessionId)).toMatchObject({ profile: 'worker', agentId: 'agent-1' })
    await second.adapter.dispose()
  })

  it('a planner session is refused as planner too after a restart (never resumable), with nothing sent', async () => {
    const first = boot()
    const planner = await first.gateway.createSession({ providerId: 'opencode', workspacePath: root, executionProfile: 'planner', workflowId: 'w1' })
    await first.adapter.dispose()

    const second = boot()
    for (const profile of ['planner', 'chat', 'worker'] as const) {
      await expect(second.gateway.submitPrompt({ sessionId: planner.id, prompt: 'x', executionProfile: profile })).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
    }
    expect(second.runtime.server.prompts).toEqual([])
    expect(second.runtime.mediator.listBindings()).toEqual([])
    await second.adapter.dispose()
  })
})

