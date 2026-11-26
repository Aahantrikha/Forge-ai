/**
 * M5.2-G security matrix, end to end inside Forge's main process.
 *
 * Everything below the OpenCode HTTP boundary is real: the permission
 * mediator, the loopback MCP tool server (called over HTTP with its bearer
 * token, exactly as OpenCode calls it), the Forge tool executor, AgentRuntime,
 * CommandPolicy, ApprovalService, LocalExecutionService and a temporary
 * SQLite database. Only the OpenCode server's permission API is faked, so each
 * failure mode can be produced deterministically.
 *
 * Every refusal is asserted against a real side effect: file contents, the
 * execution records table, approvals, and durable security events.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent, EventType, ForgeEvent } from '../../../src/shared/domain'
import { AgentRegistry } from '../../../electron/agents/agent-registry'
import { AgentRuntime } from '../../../electron/agents/agent-runtime'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { LocalExecutionService } from '../../../electron/execution/local-execution-service'
import type { ForgeToolName } from '../../../electron/opencode/execution-profiles'
import { ForgeToolExecutor } from '../../../electron/opencode/forge-tools'
import { ForgeToolServer } from '../../../electron/opencode/forge-tool-server'
import type { PermissionReply } from '../../../electron/opencode/opencode-client'
import { securityRecordToEvent } from '../../../electron/opencode/opencode-runtime'
import {
  PermissionMediator,
  type MediatorClient,
  type SessionBinding,
} from '../../../electron/opencode/permission-mediator'
import { ApprovalService } from '../../../electron/security/approval-service'
import { CommandPolicy } from '../../../electron/security/command-policy'

const SECURITY_TYPES: EventType[] = [
  'security:tool_rejected',
  'security:attribution_failed',
  'security:mediator_failure',
  'security:profile_violation',
]
/** Planted in every permission request; must never reach a durable record. */
const PROMPT_SECRET = 'PROMPT-SECRET-7f3a'

class FakeOpencode implements MediatorClient {
  readonly calls: string[] = []
  pending: unknown[] = []
  replyStatus: (id: string, reply: PermissionReply) => number = () => 200

  async replyPermission(id: string, reply: PermissionReply): Promise<number> {
    const status = this.replyStatus(id, reply)
    this.calls.push(`${reply}:${id}:${status}`)
    return status
  }

  async listPendingPermissions(): Promise<unknown[]> {
    return this.pending
  }

  async abortSession(sessionId: string): Promise<void> {
    this.calls.push(`abort:${sessionId}`)
  }
}

interface Harness {
  base: string
  root: string
  outside: string
  sessionDir: string
  context: ForgeContext
  client: FakeOpencode
  mediator: PermissionMediator
  toolServer: ForgeToolServer
  token: string
  url: string
  agent: Agent
  runtime: AgentRuntime
  approvals: ApprovalService
  violations: string[]
  bindings: Record<'planner' | 'chat' | 'worker', SessionBinding>
}

let h: Harness
let counter = 0

function nextId(): string {
  counter += 1
  return `per${counter}x${Date.now()}`
}

function ask(sessionID: string, permission: string, id = nextId()) {
  return { id, sessionID, permission, patterns: [PROMPT_SECRET], metadata: { prompt: PROMPT_SECRET } }
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Calls the Forge tool server over HTTP exactly as OpenCode does. */
async function mcpCall(tool: string, args: unknown, token = h.token): Promise<{ isError: boolean; text: string; status: number }> {
  const response = await fetch(h.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  })
  if (response.status !== 200) return { isError: true, text: '', status: response.status }
  const body = (await response.json()) as { result: { isError: boolean; content: Array<{ text: string }> } }
  return { isError: body.result.isError, text: body.result.content[0]?.text ?? '', status: 200 }
}

/**
 * Drives one Forge tool call through the full path: a permission request for
 * `forge_<tool>`, the mediator's decision, then the MCP call. Returns the tool
 * result and whether the mediator granted the request.
 */
async function requestAndCall(
  binding: SessionBinding,
  tool: ForgeToolName,
  args: unknown
): Promise<{ granted: boolean; isError: boolean; text: string }> {
  const request = ask(binding.providerSessionId, `forge_${tool}`)
  const decided = h.mediator.handleRequest(request, binding.directory)
  await waitFor(() => h.client.calls.some((call) => call.includes(`:${request.id}:`)))
  const granted = h.client.calls.some((call) => call.startsWith(`once:${request.id}:200`))
  const result = await mcpCall(tool, args)
  await decided
  return { granted, ...result }
}

function securityEvents(): ForgeEvent[] {
  return SECURITY_TYPES.flatMap((type) => h.context.repositories.events.listByType(type))
}

function kinds(): string[] {
  return securityEvents().map((event) => `${event.type}/${String(event.payload.kind)}`)
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) out[path.relative(dir, full)] = '<link>'
      else if (entry.isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

/** AgentRuntime fails an agent on any command error; a re-dispatch makes it usable again. */
function redispatch(): void {
  const current = h.runtime.get(h.agent.id)
  if (current?.status === 'failed') {
    h.runtime.transition(h.agent.id, 'initializing', 'test re-dispatch')
    h.runtime.transition(h.agent.id, 'running', 'test re-dispatch')
  }
}

beforeEach(async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-secmatrix-')))
  const root = path.join(base, 'worktree')
  const outside = path.join(base, 'outside')
  const sessionDir = path.join(base, 'sessions')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(outside)
  fs.mkdirSync(sessionDir)
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'alpha\n')
  fs.writeFileSync(path.join(root, 'README.md'), 'readme\n')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET')

  const context = createForgeContext(path.join(base, 'userdata'))
  const repos = context.repositories
  repos.projects.upsert({ id: 'p1', name: 'P', path: root })
  repos.workflows.create({ id: 'w1', projectId: 'p1', objective: 'matrix' })
  const worktree = repos.worktrees.create({
    workflowId: 'w1',
    sourceRepository: root,
    path: root,
    branch: 'forge/w1/backend',
    baseCommit: 'abc123',
  })
  const created = repos.agents.create({
    id: 'agent-1',
    workflowId: 'w1',
    role: 'backend',
    systemInstructions: 'x',
    modelConfig: { providerId: 'opencode', modelId: 'opencode/big-pickle' },
    worktreeId: worktree.id,
    availableTools: ['read_file', 'search_codebase', 'list_directory', 'edit_file', 'write_file', 'execute_command'],
    filesystemPermissions: { roots: [root], writableOwnership: ['src/**'] },
    workingDirectory: root,
  })

  const approvals = new ApprovalService(repos, context.events)
  const policy = new CommandPolicy(approvals)
  const execution = new LocalExecutionService({
    repositories: repos,
    events: context.events,
    logger: context.logger,
    approvals,
    policy,
    artifactDirectory: path.join(base, 'artifacts'),
    defaultTimeoutMs: 20_000,
  })
  const registry = new AgentRegistry()
  const runtime = new AgentRuntime(repos, registry, {} as never, {} as never, context.events, context.logger, {
    executionService: execution,
    commandPolicy: policy,
  })
  registry.register(created)
  runtime.transition(created.id, 'running', 'matrix start')

  const client = new FakeOpencode()
  const violations: string[] = []
  const mediator = new PermissionMediator({
    getClient: () => client,
    // Exactly the composition used in main.ts: mediator record -> durable event.
    record: (record) => context.events.emit(securityRecordToEvent(record)),
    onViolation: (binding) => violations.push(binding.providerSessionId),
    ticketArrivalMs: 300,
    ticketMaxHoldMs: 30_000,
  })
  const executor = new ForgeToolExecutor({
    repositories: repos,
    getCommandRunner: () => (agentId, command, options) => runtime.runCommand(agentId, command, options),
  })
  const toolServer = new ForgeToolServer({
    claimTicket: (tool) => mediator.claimTicket(tool),
    execute: (tool, args, ticket) => executor.execute(tool, args, ticket.binding),
  })
  const endpoint = await toolServer.start()

  const binding = (profile: SessionBinding['profile']): SessionBinding => ({
    providerSessionId: `ses_${profile}`,
    profile,
    directory: sessionDir,
    toolRoot: profile === 'chat' ? root : null,
    agentId: profile === 'worker' ? created.id : null,
    workflowId: profile === 'worker' ? 'w1' : null,
    taskId: null,
  })
  const bindings = { planner: binding('planner'), chat: binding('chat'), worker: binding('worker') }
  for (const value of Object.values(bindings)) mediator.registerSession(value)

  h = {
    base,
    root,
    outside,
    sessionDir,
    context,
    client,
    mediator,
    toolServer,
    token: endpoint.token,
    url: endpoint.url,
    agent: created,
    runtime,
    approvals,
    violations,
    bindings,
  }
  ;(h as Harness & { execution: LocalExecutionService }).execution = execution
})

afterEach(async () => {
  await h.toolServer.stop()
  ;(h as Harness & { execution: LocalExecutionService }).execution.dispose()
  disposeForgeContext(h.context)
  for (const entry of fs.readdirSync(path.join(h.root, 'src'), { withFileTypes: true })) {
    if (entry.isSymbolicLink()) fs.rmSync(path.join(h.root, 'src', entry.name), { force: true })
  }
  fs.rmSync(h.base, { recursive: true, force: true })
})

describe('mediator matrix: every failure is rejected and durably recorded', () => {
  it('unknown Forge-looking tool and native tools are rejected, never approved', async () => {
    for (const permission of ['forge_delete_everything', 'bash', 'edit', 'write', 'webfetch', 'never_seen_before']) {
      const request = ask('ses_worker', permission)
      await h.mediator.handleRequest(request, h.sessionDir)
      expect(h.client.calls).toContain(`reject:${request.id}:200`)
    }
    expect(h.client.calls.some((call) => call.startsWith('once:'))).toBe(false)
    expect(kinds().filter((kind) => kind === 'security:tool_rejected/native_tool_rejected')).toHaveLength(6)
  })

  it('malformed metadata is rejected and recorded', async () => {
    const id = nextId()
    await h.mediator.handleRequest({ id, permission: 'forge_write_file' }, h.sessionDir)
    await h.mediator.handleRequest({ id: nextId(), sessionID: 'ses_worker', permission: 42 }, h.sessionDir)
    expect(h.client.calls).toContain(`reject:${id}:200`)
    expect(kinds().filter((kind) => kind === 'security:attribution_failed/malformed_request')).toHaveLength(2)
    expect((await mcpCall('write_file', { path: 'src/x.ts', content: 'X' })).isError).toBe(true)
    expect(fs.existsSync(path.join(h.root, 'src', 'x.ts'))).toBe(false)
  })

  it('a request from an unregistered session is rejected and nothing executes', async () => {
    const request = ask('ses_stranger', 'forge_write_file')
    await h.mediator.handleRequest(request, h.sessionDir)
    expect(h.client.calls).toEqual([`reject:${request.id}:200`])
    expect((await mcpCall('write_file', { path: 'src/x.ts', content: 'X' })).isError).toBe(true)
    expect(fs.existsSync(path.join(h.root, 'src', 'x.ts'))).toBe(false)
    expect(kinds()).toContain('security:attribution_failed/unattributed_request')
  })

  it('a directory mismatch is rejected, poisons the session and later requests are rejected too', async () => {
    const request = ask('ses_worker', 'forge_write_file')
    await h.mediator.handleRequest(request, path.join(h.base, 'elsewhere'))
    expect(h.client.calls).toContain(`reject:${request.id}:200`)
    expect(h.mediator.isPoisoned('ses_worker')).toBe(true)
    expect(h.violations).toEqual(['ses_worker'])

    const after = await requestAndCall(h.bindings.worker, 'write_file', { path: 'src/x.ts', content: 'X' })
    expect(after.granted).toBe(false)
    expect(after.isError).toBe(true)
    expect(fs.existsSync(path.join(h.root, 'src', 'x.ts'))).toBe(false)
    expect(kinds()).toEqual(
      expect.arrayContaining([
        'security:attribution_failed/directory_mismatch',
        'security:profile_violation/profile_violation',
        'security:tool_rejected/forge_tool_not_permitted',
      ])
    )
  })

  it('an expired ticket cannot be used: the late call is refused and nothing is written', async () => {
    const request = ask('ses_worker', 'forge_write_file')
    await h.mediator.handleRequest(request, h.sessionDir) // resolves only once the ticket has expired
    expect(h.client.calls).toContain(`once:${request.id}:200`)
    const late = await mcpCall('write_file', { path: 'src/late.ts', content: 'LATE' })
    expect(late.isError).toBe(true)
    expect(fs.existsSync(path.join(h.root, 'src', 'late.ts'))).toBe(false)
    expect(kinds()).toEqual(
      expect.arrayContaining(['security:attribution_failed/ticket_expired', 'security:attribution_failed/ticket_rejected'])
    )
  })

  it('a ticket is single-use: a second call for the same approval is refused', async () => {
    const request = ask('ses_worker', 'forge_write_file')
    const decided = h.mediator.handleRequest(request, h.sessionDir)
    await waitFor(() => h.client.calls.includes(`once:${request.id}:200`))
    const [first, second] = await Promise.all([
      mcpCall('write_file', { path: 'src/one.ts', content: 'ONE' }),
      mcpCall('write_file', { path: 'src/two.ts', content: 'TWO' }),
    ])
    await decided
    expect([first.isError, second.isError].sort()).toEqual([false, true])
    const written = ['one.ts', 'two.ts'].filter((name) => fs.existsSync(path.join(h.root, 'src', name)))
    expect(written).toHaveLength(1)
    expect(kinds()).toContain('security:attribution_failed/ticket_rejected')
  })

  it('a reply failure grants nothing, poisons on a failed reject, and is recorded as a mediator failure', async () => {
    h.client.replyStatus = () => 500
    const grant = ask('ses_worker', 'forge_write_file')
    await h.mediator.handleRequest(grant, h.sessionDir)
    expect((await mcpCall('write_file', { path: 'src/x.ts', content: 'X' })).isError).toBe(true)

    const native = ask('ses_worker', 'bash')
    await h.mediator.handleRequest(native, h.sessionDir)
    expect(h.mediator.isPoisoned('ses_worker')).toBe(true)
    // Never aborted while the request may still be approvable.
    expect(h.client.calls.some((call) => call.startsWith('abort:'))).toBe(false)
    expect(fs.existsSync(path.join(h.root, 'src', 'x.ts'))).toBe(false)
    expect(kinds().filter((kind) => kind === 'security:mediator_failure/reply_failed').length).toBeGreaterThanOrEqual(2)
  })

  it('a Forge tool call with a wrong token or no ticket executes nothing', async () => {
    const before = snapshot(h.root)
    expect((await mcpCall('write_file', { path: 'src/x.ts', content: 'X' }, 'wrong-token')).status).toBe(401)
    expect((await mcpCall('write_file', { path: 'src/x.ts', content: 'X' })).isError).toBe(true)
    expect(snapshot(h.root)).toEqual(before)
  })

  it('cancelling a session revokes an approved ticket before its call arrives', async () => {
    const request = ask('ses_worker', 'forge_write_file')
    const decided = h.mediator.handleRequest(request, h.sessionDir)
    await waitFor(() => h.client.calls.includes(`once:${request.id}:200`))
    await h.mediator.abortSession('ses_worker')
    const late = await mcpCall('write_file', { path: 'src/after-cancel.ts', content: 'X' })
    await decided
    expect(late.isError).toBe(true)
    expect(fs.existsSync(path.join(h.root, 'src', 'after-cancel.ts'))).toBe(false)
    expect(securityEvents().some((event) => String(event.payload.detail).includes('revoked'))).toBe(true)
  })

  it('server loss releases every binding and revokes the ticket: no late execution', async () => {
    const request = ask('ses_worker', 'forge_write_file')
    const decided = h.mediator.handleRequest(request, h.sessionDir)
    await waitFor(() => h.client.calls.includes(`once:${request.id}:200`))
    const released = h.mediator.releaseAll('server stopped')
    expect(released.map((binding) => binding.providerSessionId).sort()).toEqual(['ses_chat', 'ses_planner', 'ses_worker'])
    expect(h.mediator.listBindings()).toEqual([])
    const late = await mcpCall('write_file', { path: 'src/late.ts', content: 'X' })
    await decided
    expect(late.isError).toBe(true)
    expect(fs.existsSync(path.join(h.root, 'src', 'late.ts'))).toBe(false)
    // A request from a released session is now unattributed and rejected.
    const stale = ask('ses_worker', 'forge_read_file')
    await h.mediator.handleRequest(stale, h.sessionDir)
    expect(h.client.calls).toContain(`reject:${stale.id}:200`)
  })

  it('durable security events carry no credentials, tokens or prompt content', async () => {
    await h.mediator.handleRequest(ask('ses_stranger', 'bash'), h.sessionDir)
    await h.mediator.handleRequest(ask('ses_worker', 'webfetch'), h.sessionDir)
    await h.mediator.handleRequest(ask('ses_planner', 'forge_read_file'), h.sessionDir)
    await mcpCall('read_file', { path: 'src/a.ts' })
    const events = securityEvents()
    expect(events.length).toBeGreaterThanOrEqual(4)
    // Read back from SQLite, not from memory.
    const rows = h.context.database.db.prepare("SELECT * FROM events WHERE event_type LIKE 'security:%'").all()
    expect(rows.length).toBe(events.length)
    const serialized = JSON.stringify(rows)
    for (const forbidden of [PROMPT_SECRET, h.token, 'Bearer', 'Basic ', 'password', 'OUTSIDE-SECRET', 'alpha']) {
      expect(serialized).not.toContain(forbidden)
    }
  })
})

describe('profiles end to end', () => {
  it('planner: any tool request is refused, the run is failed and aborted, nothing executes', async () => {
    const before = snapshot(h.root)
    for (const tool of ['read_file', 'write_file', 'run_command'] as ForgeToolName[]) {
      const result = await requestAndCall(h.bindings.planner, tool, { path: 'src/a.ts', content: 'X', executable: 'node' })
      expect(result.granted).toBe(false)
      expect(result.isError).toBe(true)
    }
    expect(h.mediator.isPoisoned('ses_planner')).toBe(true)
    expect(h.violations).toContain('ses_planner')
    expect(h.client.calls).toContain('abort:ses_planner')
    expect(snapshot(h.root)).toEqual(before)
    expect(h.context.repositories.executions.listByWorkflow('w1')).toEqual([])
    expect(kinds()).toContain('security:profile_violation/profile_violation')
  })

  it('chat: read, list and search work; write, edit and run_command are refused with no change', async () => {
    const read = await requestAndCall(h.bindings.chat, 'read_file', { path: 'src/a.ts' })
    expect(read).toMatchObject({ granted: true, isError: false })
    expect(read.text).toContain('alpha')
    expect((await requestAndCall(h.bindings.chat, 'list_directory', {})).text).toContain('README.md')
    expect((await requestAndCall(h.bindings.chat, 'search_codebase', { query: 'alpha' })).text).toContain('src/a.ts:1')

    const before = snapshot(h.root)
    for (const [tool, args] of [
      ['write_file', { path: 'src/chat.ts', content: 'X' }],
      ['edit_file', { path: 'src/a.ts', oldText: 'alpha', newText: 'X' }],
      ['run_command', { executable: 'node', args: ['-e', "require('fs').writeFileSync('chat-ran.txt','x')"] }],
    ] as Array<[ForgeToolName, unknown]>) {
      const result = await requestAndCall(h.bindings.chat, tool, args)
      expect(result.granted).toBe(false)
      expect(result.isError).toBe(true)
    }
    expect(snapshot(h.root)).toEqual(before)
    expect(h.context.repositories.executions.listByWorkflow('w1')).toEqual([])
    expect(kinds().filter((kind) => kind === 'security:tool_rejected/forge_tool_not_permitted')).toHaveLength(3)
  })

  it('worker: owned writes succeed; escapes, traversal, absolute, junction and unowned paths change nothing', async () => {
    const made = await requestAndCall(h.bindings.worker, 'write_file', { path: 'src/made.ts', content: 'MADE' })
    expect(made).toMatchObject({ granted: true, isError: false })
    expect(fs.readFileSync(path.join(h.root, 'src', 'made.ts'), 'utf8')).toBe('MADE')

    fs.symlinkSync(h.outside, path.join(h.root, 'src', 'jlink'), 'junction')
    const beforeRoot = snapshot(h.root)
    const beforeOutside = snapshot(h.outside)
    for (const target of [
      'README.md',
      '../escape.txt',
      'src/../../escape.txt',
      path.join(h.outside, 'abs.txt'),
      'src/jlink/escape.txt',
      'src/jlink/secret.txt',
    ]) {
      const result = await requestAndCall(h.bindings.worker, 'write_file', { path: target, content: 'PWNED', overwrite: true })
      expect(result.granted).toBe(true) // attribution is fine; the executor refuses the path
      expect(result.isError).toBe(true)
    }
    expect(snapshot(h.root)).toEqual(beforeRoot)
    expect(snapshot(h.outside)).toEqual(beforeOutside)
    expect(fs.existsSync(path.join(h.base, 'escape.txt'))).toBe(false)
  })
})

describe('run_command: CommandPolicy -> ApprovalService -> LocalExecutionService', () => {
  const writer = (name: string) => ({
    executable: 'node',
    args: ['-e', `require('fs').appendFileSync('${name}','x')`],
  })

  it('a command denied by CommandPolicy is never spawned and creates no approval', async () => {
    for (const command of [
      { executable: 'powershell', args: ['-c', 'Set-Content pwned.txt x'] },
      { executable: 'cmd', args: ['/c', 'echo x > pwned.txt'] },
      { executable: 'curl', args: ['https://example.com'] },
    ]) {
      redispatch()
      const result = await requestAndCall(h.bindings.worker, 'run_command', command)
      expect(result.granted).toBe(true)
      expect(result.isError).toBe(true)
      expect(result.text).not.toContain('APPROVAL_REQUIRED')
    }
    expect(fs.existsSync(path.join(h.root, 'pwned.txt'))).toBe(false)
    expect(h.context.repositories.executions.listByWorkflow('w1')).toEqual([])
    expect(h.context.repositories.approvals.listByWorkflow('w1')).toEqual([])
  })

  it('nothing runs until the exact command is approved; an approval runs it exactly once', async () => {
    const pending = await requestAndCall(h.bindings.worker, 'run_command', writer('ran.txt'))
    expect(pending.isError).toBe(true)
    expect(pending.text).toContain('APPROVAL_REQUIRED')
    const approvalId = /approvalId "([^"]+)"/.exec(pending.text)?.[1]
    expect(approvalId).toBeTruthy()
    expect(fs.existsSync(path.join(h.root, 'ran.txt'))).toBe(false)
    expect(h.context.repositories.executions.listByWorkflow('w1')).toEqual([])

    // An unapproved (still pending) approval ID does not run it either.
    redispatch()
    const early = await requestAndCall(h.bindings.worker, 'run_command', { ...writer('ran.txt'), approvalId })
    expect(early.text).toContain('APPROVAL_REQUIRED')
    expect(fs.existsSync(path.join(h.root, 'ran.txt'))).toBe(false)

    const approval = h.context.repositories.approvals.getById(approvalId!)!
    h.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)
    redispatch()
    const ran = await requestAndCall(h.bindings.worker, 'run_command', { ...writer('ran.txt'), approvalId })
    expect(ran.isError).toBe(false)
    expect(ran.text).toContain('status: completed')
    expect(fs.readFileSync(path.join(h.root, 'ran.txt'), 'utf8')).toBe('x')
    expect(h.context.repositories.executions.listByWorkflow('w1')).toHaveLength(1)

    // Replay of the consumed approval runs nothing.
    redispatch()
    const replay = await requestAndCall(h.bindings.worker, 'run_command', { ...writer('ran.txt'), approvalId })
    expect(replay.isError).toBe(true)
    expect(fs.readFileSync(path.join(h.root, 'ran.txt'), 'utf8')).toBe('x')
    expect(h.context.repositories.executions.listByWorkflow('w1')).toHaveLength(1)
  })

  it('an approval for command X cannot run command Y', async () => {
    const pendingX = await requestAndCall(h.bindings.worker, 'run_command', writer('x.txt'))
    const approvalX = /approvalId "([^"]+)"/.exec(pendingX.text)![1]
    const approval = h.context.repositories.approvals.getById(approvalX)!
    h.approvals.decide(approval.id, 'approved', 'user', null, approval.actionPayloadHash)

    redispatch()
    const y = await requestAndCall(h.bindings.worker, 'run_command', { ...writer('y.txt'), approvalId: approvalX })
    expect(y.isError).toBe(true)
    expect(y.text).toContain('APPROVAL_REQUIRED')
    redispatch()
    const cwdChanged = await requestAndCall(h.bindings.worker, 'run_command', { ...writer('x.txt'), cwd: 'src', approvalId: approvalX })
    expect(cwdChanged.text).toContain('APPROVAL_REQUIRED')

    expect(fs.existsSync(path.join(h.root, 'y.txt'))).toBe(false)
    expect(fs.existsSync(path.join(h.root, 'src', 'x.txt'))).toBe(false)
    expect(fs.existsSync(path.join(h.root, 'x.txt'))).toBe(false)
    expect(h.context.repositories.executions.listByWorkflow('w1')).toEqual([])
    // X's approval is still unused and still bound to X only.
    expect(h.context.repositories.approvals.getById(approvalX)?.status).toBe('approved')
  })
})
