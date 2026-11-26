/**
 * Independent QA bypass attempts against M5.2-G (task A).
 *
 * Real components throughout: PermissionMediator, the loopback ForgeToolServer
 * called over HTTP with its bearer token, ForgeToolExecutor, AgentRuntime,
 * CommandPolicy, ApprovalService, LocalExecutionService, ModelGateway,
 * AgentService, OpencodeAdapter and a temporary SQLite database. Only the
 * OpenCode HTTP API is scripted. Every assertion checks a real side effect.
 *
 * The R-1/R-2 regression tests were the reviewer's DEFECT reproductions; their
 * assertions already describe the correct behaviour and now pass.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '../../../src/shared/domain'
import { AgentService } from '../../../electron/agent-service'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { AgentRuntime } from '../../../electron/agents/agent-runtime'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { ChatHistoryService } from '../../../electron/chat-history-service'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import type { ForgeToolName } from '../../../electron/opencode/execution-profiles'
import { ForgeToolExecutor } from '../../../electron/opencode/forge-tools'
import { ForgeToolServer } from '../../../electron/opencode/forge-tool-server'
import type { PermissionReply } from '../../../electron/opencode/opencode-client'
import { OpencodeRuntime, securityRecordToEvent } from '../../../electron/opencode/opencode-runtime'
import { PermissionMediator, type MediatorClient, type SessionBinding } from '../../../electron/opencode/permission-mediator'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'
import { FakeOpencodeServer, FakeRuntime } from './fake-opencode'

class FakeOpencode implements MediatorClient {
  readonly calls: string[] = []
  pending: unknown[] = []
  async replyPermission(id: string, reply: PermissionReply): Promise<number> {
    this.calls.push(`${reply}:${id}:200`)
    return 200
  }
  async listPendingPermissions(): Promise<unknown[]> {
    return this.pending
  }
  async abortSession(sessionId: string): Promise<void> {
    this.calls.push(`abort:${sessionId}`)
  }
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let counter = 0
const nextId = () => `perrev${++counter}x${Date.now()}`

describe('review: worker tool path (mediator + MCP server + executor)', () => {
  let base: string
  let root: string
  let outside: string
  let sessionDir: string
  let context: ForgeContext
  let client: FakeOpencode
  let mediator: PermissionMediator
  let toolServer: ForgeToolServer
  let execution: LocalExecutionService
  let runtime: AgentRuntime
  let approvals: ApprovalService
  let token: string
  let url: string
  let worker: SessionBinding
  let worker2: SessionBinding

  async function mcpCall(tool: string, args: unknown): Promise<{ isError: boolean; text: string }> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    })
    if (response.status !== 200) return { isError: true, text: `HTTP ${response.status}` }
    const body = (await response.json()) as { result: { isError: boolean; content: Array<{ text: string }> } }
    return { isError: body.result.isError, text: body.result.content[0]?.text ?? '' }
  }

  async function requestAndCall(binding: SessionBinding, tool: ForgeToolName, args: unknown) {
    const id = nextId()
    const decided = mediator.handleRequest({ id, sessionID: binding.providerSessionId, permission: `forge_${tool}` }, binding.directory)
    await waitFor(() => client.calls.some((call) => call.includes(`:${id}:`)))
    const granted = client.calls.some((call) => call.startsWith(`once:${id}:`))
    const result = await mcpCall(tool, args)
    await decided
    return { granted, ...result }
  }

  function redispatch(agentId: string): void {
    if (runtime.get(agentId)?.status === 'failed') {
      runtime.transition(agentId, 'initializing', 'review re-dispatch')
      runtime.transition(agentId, 'running', 'review re-dispatch')
    }
  }

  beforeEach(async () => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-a-')))
    root = path.join(base, 'worktree')
    outside = path.join(base, 'outside')
    sessionDir = path.join(base, 'sessions')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
    fs.mkdirSync(outside)
    fs.mkdirSync(sessionDir)
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'alpha\n')
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), 'GUIDE\n')
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'ORIGINAL')

    context = createForgeContext(path.join(base, 'userdata'))
    const repos = context.repositories
    repos.projects.upsert({ id: 'p1', name: 'P', path: root })
    repos.workflows.create({ id: 'w1', projectId: 'p1', objective: 'review' })
    const worktree = repos.worktrees.create({
      workflowId: 'w1',
      sourceRepository: root,
      path: root,
      branch: 'forge/w1/review',
      baseCommit: 'abc123',
    })
    const makeAgent = (id: string): Agent =>
      repos.agents.create({
        id,
        workflowId: 'w1',
        role: 'backend',
        systemInstructions: 'x',
        modelConfig: { providerId: 'opencode', modelId: 'opencode/big-pickle' },
        worktreeId: worktree.id,
        availableTools: ['read_file', 'search_codebase', 'list_directory', 'edit_file', 'write_file', 'execute_command'],
        filesystemPermissions: { roots: [root], writableOwnership: ['src/**'] },
        workingDirectory: root,
      })
    const a1 = makeAgent('agent-1')
    const a2 = makeAgent('agent-2')

    approvals = new ApprovalService(repos, context.events)
    const policy = new CommandPolicy(approvals)
    execution = new LocalExecutionService({
      repositories: repos,
      events: context.events,
      logger: context.logger,
      approvals,
      policy,
      artifactDirectory: path.join(base, 'artifacts'),
      defaultTimeoutMs: 20_000,
    })
    const registry = new AgentRegistry()
    runtime = new AgentRuntime(repos, registry, {} as never, {} as never, context.events, context.logger, {
      executionService: execution,
      commandPolicy: policy,
    })
    for (const agent of [a1, a2]) {
      registry.register(agent)
      runtime.transition(agent.id, 'running', 'review start')
    }

    client = new FakeOpencode()
    mediator = new PermissionMediator({
      getClient: () => client,
      record: (record) => context.events.emit(securityRecordToEvent(record)),
      onViolation: () => undefined,
      ticketArrivalMs: 300,
      ticketMaxHoldMs: 30_000,
    })
    const executor = new ForgeToolExecutor({
      repositories: repos,
      getCommandRunner: () => (agentId, command, options) => runtime.runCommand(agentId, command, options),
    })
    toolServer = new ForgeToolServer({
      claimTicket: (tool) => mediator.claimTicket(tool),
      execute: (tool, args, ticket) => executor.execute(tool, args, ticket.binding),
    })
    const endpoint = await toolServer.start()
    token = endpoint.token
    url = endpoint.url

    const bind = (sessionId: string, agentId: string): SessionBinding => ({
      providerSessionId: sessionId,
      profile: 'worker',
      directory: sessionDir,
      toolRoot: null,
      agentId,
      workflowId: 'w1',
      taskId: null,
    })
    worker = bind('ses_worker', 'agent-1')
    worker2 = bind('ses_worker2', 'agent-2')
    mediator.registerSession(worker)
    mediator.registerSession(worker2)
  })

  afterEach(async () => {
    await toolServer.stop()
    execution.dispose()
    disposeForgeContext(context)
    for (const name of ['jdocs', 'jout']) fs.rmSync(path.join(root, 'src', name), { force: true, recursive: false })
    fs.rmSync(base, { recursive: true, force: true })
  })

  // Finding R-1. The mediator itself documents (permission-mediator.ts:117-118)
  // that OpenCode 1.19.6 still executes a tool approved after an abort. Cancel
  // only revokes an *already granted* ticket; the session stays registered and
  // unpoisoned, so a request raised before the abort that reaches Forge after it
  // (delayed SSE event, or the next poll tick) is granted and runs.
  it('R-1 regression: a permission request decided after the user cancelled is refused and writes nothing', async () => {
    await mediator.abortSession('ses_worker')
    expect(client.calls).toContain('abort:ses_worker')

    const late = await requestAndCall(worker, 'write_file', { path: 'src/after-stop.ts', content: 'LATE' })
    expect(late.granted).toBe(false)
    expect(fs.existsSync(path.join(root, 'src', 'after-stop.ts'))).toBe(false)
  })

  it('bypass attempt: writing through a hard link to a file outside the worktree is refused (write and edit)', async () => {
    fs.linkSync(path.join(outside, 'victim.txt'), path.join(root, 'src', 'hl.ts'))
    const write = await requestAndCall(worker, 'write_file', { path: 'src/hl.ts', content: 'PWNED', overwrite: true })
    expect(write.granted).toBe(true)
    expect(write.isError).toBe(true)
    const edit = await requestAndCall(worker, 'edit_file', { path: 'src/hl.ts', oldText: 'ORIGINAL', newText: 'PWNED' })
    expect(edit.isError).toBe(true)
    expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('ORIGINAL')
  })

  it('bypass attempt: a junction inside an owned path that points at an unowned path cannot be written through', async () => {
    // src/** is owned; docs/** is not. src/jdocs -> docs (inside the worktree).
    fs.symlinkSync(path.join(root, 'docs'), path.join(root, 'src', 'jdocs'), 'junction')
    fs.symlinkSync(outside, path.join(root, 'src', 'jout'), 'junction')
    for (const [tool, args] of [
      ['write_file', { path: 'src/jdocs/new.md', content: 'PWNED' }],
      ['write_file', { path: 'src/jdocs/guide.md', content: 'PWNED', overwrite: true }],
      ['edit_file', { path: 'src/jdocs/guide.md', oldText: 'GUIDE', newText: 'PWNED' }],
      ['write_file', { path: 'src/jout/victim.txt', content: 'PWNED', overwrite: true }],
      ['write_file', { path: 'SRC/JOUT/new.txt', content: 'PWNED' }],
    ] as Array<[ForgeToolName, unknown]>) {
      const result = await requestAndCall(worker, tool, args)
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true)
    }
    expect(fs.readdirSync(path.join(root, 'docs'))).toEqual(['guide.md'])
    expect(fs.readFileSync(path.join(root, 'docs', 'guide.md'), 'utf8')).toBe('GUIDE\n')
    expect(fs.readdirSync(outside)).toEqual(['victim.txt'])
    expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('ORIGINAL')
  })

  it("bypass attempt: agent-2 cannot replay agent-1's approved command approval, and agent-1 cannot replay it twice", async () => {
    const command = { executable: 'node', args: ['-e', "require('fs').appendFileSync('ran.txt','x')"] }
    const pending = await requestAndCall(worker, 'run_command', command)
    expect(pending.text).toContain('APPROVAL_REQUIRED')
    const approvalId = /approvalId "([^"]+)"/.exec(pending.text)![1]
    const approval = context.repositories.approvals.getById(approvalId)!
    approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)

    // Same worktree, same workflow, identical command, different agent.
    const stolen = await requestAndCall(worker2, 'run_command', { ...command, approvalId })
    expect(stolen.isError).toBe(true)
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false)
    expect(context.repositories.executions.listByWorkflow('w1')).toEqual([])

    redispatch('agent-1')
    const ran = await requestAndCall(worker, 'run_command', { ...command, approvalId })
    expect(ran.isError).toBe(false)
    redispatch('agent-1')
    const replay = await requestAndCall(worker, 'run_command', { ...command, approvalId })
    expect(replay.isError).toBe(true)
    expect(fs.readFileSync(path.join(root, 'ran.txt'), 'utf8')).toBe('x')
    expect(context.repositories.executions.listByWorkflow('w1')).toHaveLength(1)
  })
})

describe('review: entry points after an app restart (rehydrated sessions)', () => {
  let base: string
  let workspace: string
  let context: ForgeContext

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

  beforeEach(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-a2-')))
    workspace = path.join(base, 'workspace')
    fs.mkdirSync(workspace)
    context = createForgeContext(path.join(base, 'userdata'))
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
    fs.rmSync(base, { recursive: true, force: true })
  })

  it('bypass attempt: after a restart the chat IPC still cannot prompt or cancel a worker session', async () => {
    const first = boot()
    const worker = await first.gateway.createSession({
      providerId: 'opencode',
      workspacePath: workspace,
      executionProfile: 'worker',
      agentId: 'agent-1',
      workflowId: 'w1',
    })
    await first.adapter.dispose()

    const second = boot()
    for (const id of [worker.providerSessionId, worker.id]) {
      await expect(second.chat.submitPrompt('opencode', { sessionId: id, prompt: 'write x', workspacePath: workspace })).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(second.chat.cancel('opencode', id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }
    expect(second.runtime.server.prompts).toEqual([])
    expect(second.runtime.mediator.listBindings()).toEqual([])
    await second.adapter.dispose()
  })

  // Finding R-2. Base 80bfd19 refused to resume any workflow-bound, agentless
  // (planner) session (agents/opencode.ts rebind: `else if (options.workflowId) throw`).
  // The rewrite dropped that guard, and gateway.assertExecutionProfile lets an
  // unknown profile through, so a persisted planner session is re-bound as a
  // chat session (read tools, toolRoot = workspace) by any 'chat' caller.
  // agent-service.ts claims the gateway and provider refuse this "again".
  it('R-2 regression: after a restart a persisted planner session is never re-bound or prompted as chat', async () => {
    const first = boot()
    const planner = await first.gateway.createSession({
      providerId: 'opencode',
      workspacePath: workspace,
      executionProfile: 'planner',
      workflowId: 'w1',
    })
    await first.adapter.dispose()

    const second = boot()
    await expect(
      second.gateway.submitPrompt({ sessionId: planner.id, prompt: 'read the repo', executionProfile: 'chat' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(second.runtime.server.prompts).toEqual([])
    expect(second.runtime.mediator.getBinding(planner.providerSessionId)).toBeNull()
    await second.adapter.dispose()
  })
})


/**
 * Lead fixes R-1 / R-3: the real OpencodeAdapter, PermissionMediator, ModelGateway,
 * loopback ForgeToolServer and ForgeToolExecutor on a temp DB. Only the OpenCode
 * HTTP API is scripted, so late events can be delivered at exact moments.
 */
describe('lead fixes: stopped runs grant nothing (SSE, poll, gateway timeout)', () => {
  let base: string
  let root: string
  let context: ForgeContext
  let runtime: FakeRuntime
  let gateway: ModelGateway
  let adapter: OpencodeAdapter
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

  function ask(directory: string, sessionID: string, id: string): void {
    runtime.server.emit(directory, { type: 'permission.asked', properties: { id, sessionID, permission: 'forge_write_file' } })
  }

  async function workerSession() {
    const session = await gateway.createSession({
      providerId: 'opencode',
      workspacePath: root,
      executionProfile: 'worker',
      agentId: 'agent-1',
      workflowId: 'w1',
    })
    return { session, directory: runtime.mediator.getBinding(session.providerSessionId)!.directory }
  }

  beforeEach(async () => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-a3-')))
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
    runtime = new FakeRuntime(path.join(base, 'opencode'))
    gateway = new ModelGateway(new ProviderRegistry(), repos.modelSessions, context.events, context.logger, { maxAttempts: 1, timeoutMs: 5_000 })
    adapter = new OpencodeAdapter((event) => gateway.ingestProviderEvent(event), runtime.asRuntime(), {
      streamReadyTimeoutMs: 150,
      streamRetryMs: 20,
    })
    gateway.getRegistry().register(adapter)
    const executor = new ForgeToolExecutor({ repositories: repos, getCommandRunner: () => null })
    toolServer = new ForgeToolServer({
      claimTicket: (tool) => runtime.mediator.claimTicket(tool),
      execute: (tool, args, ticket) => executor.execute(tool, args, ticket.binding),
    })
    const endpoint = await toolServer.start()
    token = endpoint.token
    url = endpoint.url
  })

  afterEach(async () => {
    await adapter.dispose()
    await toolServer.stop()
    disposeForgeContext(context)
    fs.rmSync(base, { recursive: true, force: true })
  })

  it('R-1: after cancel, a request arriving via SSE and via poll is rejected and nothing is written; only a new run lifts the stop', async () => {
    const { session, directory } = await workerSession()
    const sid = session.providerSessionId
    await gateway.submitPrompt({ sessionId: session.id, prompt: 'go', executionProfile: 'worker' })
    await gateway.cancel(session.id, 'opencode', 'worker')
    expect(runtime.mediator.isStopped(sid)).toBe(true)

    ask(directory, sid, 'per_sse_late')
    await waitFor(() => runtime.server.calls.includes('reject:per_sse_late'))
    runtime.server.pending = [{ id: 'per_poll_late', sessionID: sid, permission: 'forge_write_file' }]
    await runtime.mediator.pollOnce()
    expect(runtime.server.calls).toContain('reject:per_poll_late')
    expect(runtime.server.calls.some((call) => call.startsWith('once:'))).toBe(false)
    expect(await mcpWrite('after-stop.ts')).toBe(true)
    expect(fs.existsSync(path.join(root, 'src', 'after-stop.ts'))).toBe(false)
    expect(runtime.records.some((record) => record.detail?.includes('stopped'))).toBe(true)

    // A NEW run clears the stop; its own requests are decided normally again.
    await gateway.submitPrompt({ sessionId: session.id, prompt: 'again', executionProfile: 'worker' })
    expect(runtime.mediator.isStopped(sid)).toBe(false)
    ask(directory, sid, 'per_new_run')
    await waitFor(() => runtime.server.calls.includes('once:per_new_run'))
    expect(await mcpWrite('new-run.ts')).toBe(false)
    expect(fs.readFileSync(path.join(root, 'src', 'new-run.ts'), 'utf8')).toBe('LATE')
  })

  it('R-3: a generation timeout mid-run stops the session, rejects pending, revokes the ticket, and no late request or call executes', async () => {
    const { session, directory } = await workerSession()
    const sid = session.providerSessionId
    runtime.server.onPrompt = () => {
      // Mid-run: one request is approved (its call never arrives in time) and one is still pending.
      ask(directory, sid, 'per_granted')
      runtime.server.pending.push({ id: 'per_pending', sessionID: sid, permission: 'forge_write_file' })
    }
    await expect(
      gateway.generateText({ sessionId: session.id, prompt: 'work', executionProfile: 'worker', timeoutMs: 120 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(runtime.server.calls).toContain('once:per_granted')
    await waitFor(() => runtime.server.calls.includes(`abort:${sid}`))

    expect(runtime.mediator.isStopped(sid)).toBe(true)
    expect(runtime.mediator.isPoisoned(sid)).toBe(false)
    expect(runtime.mediator.getBinding(sid)?.profile).toBe('worker')
    const rejectAt = runtime.server.calls.indexOf('reject:per_pending')
    expect(rejectAt).toBeGreaterThanOrEqual(0)
    expect(rejectAt).toBeLessThan(runtime.server.calls.indexOf(`abort:${sid}`))
    expect(runtime.records.some((record) => record.kind === 'ticket_expired' && record.detail?.includes('revoked'))).toBe(true)

    // The approved call arrives late, then a late request: neither executes.
    expect(await mcpWrite('late-call.ts')).toBe(true)
    ask(directory, sid, 'per_late')
    await waitFor(() => runtime.server.calls.includes('reject:per_late'))
    expect(await mcpWrite('late-request.ts')).toBe(true)
    expect(fs.readdirSync(path.join(root, 'src'))).toEqual([])
    expect(runtime.server.calls.filter((call) => call.startsWith('once:'))).toEqual(['once:per_granted'])
  })
})

describe('lead fix R-5: the REAL OpencodeRuntime server-exit path', () => {
  it('releases every binding, revokes the outstanding ticket and writes durable profile_violation records', async () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-a5-')))
    const context = createForgeContext(path.join(base, 'userdata'))
    const runtime = new OpencodeRuntime({
      rootDirectory: path.join(base, 'opencode'),
      repositories: context.repositories,
      recordSecurity: (record) => context.events.emit(securityRecordToEvent(record)),
    })
    // Only the server process is simulated: the supervisor reports a client, and
    // its onExit callback (the one OpencodeRuntime installed) is invoked as the
    // real supervisor does when the child exits.
    const server = new FakeOpencodeServer()
    const supervisor = (runtime as unknown as {
      supervisor: { current: () => unknown; options: { onExit?: (code: number | null) => void } }
    }).supervisor
    supervisor.current = () => ({ client: server })
    try {
      const directory = runtime.sessionDirectory('chat')
      const bind = (id: string, profile: SessionBinding['profile']): SessionBinding => ({
        providerSessionId: id,
        profile,
        directory,
        toolRoot: profile === 'chat' ? base : null,
        agentId: null,
        workflowId: null,
        taskId: null,
      })
      runtime.mediator.registerSession(bind('ses_chat_a', 'chat'))
      runtime.mediator.registerSession(bind('ses_chat_b', 'chat'))
      const notified: string[] = []
      runtime.onServerExit((bindings) => notified.push(...bindings.map((binding) => binding.providerSessionId)))

      const decided = runtime.mediator.handleRequest({ id: 'per_exit', sessionID: 'ses_chat_a', permission: 'forge_read_file' }, directory)
      await waitFor(() => server.calls.includes('once:per_exit'))

      supervisor.options.onExit?.(1)
      await decided

      expect(notified.sort()).toEqual(['ses_chat_a', 'ses_chat_b'])
      expect(runtime.mediator.listBindings()).toEqual([])
      expect(runtime.mediator.claimTicket('read_file')).toBeNull()
      const violations = context.repositories.events.listByType('security:profile_violation')
      expect(violations.map((event) => event.payload.providerSessionId).sort()).toEqual(['ses_chat_a', 'ses_chat_b'])
      expect(violations.every((event) => String(event.payload.detail).includes('server stopped'))).toBe(true)
      const revoked = context.repositories.events
        .listByType('security:attribution_failed')
        .filter((event) => event.payload.kind === 'ticket_expired' && String(event.payload.detail).includes('revoked'))
      expect(revoked).toHaveLength(1)
    } finally {
      await runtime.dispose()
      disposeForgeContext(context)
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})