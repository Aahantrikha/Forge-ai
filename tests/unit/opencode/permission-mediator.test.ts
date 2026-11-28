import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PermissionReply } from '../../../electron/opencode/opencode-client'
import {
  PermissionMediator,
  type MediatorClient,
  type SecurityRecord,
  type SessionBinding,
} from '../../../electron/opencode/permission-mediator'

const DIR = path.resolve('forge-session-dir')

class FakeClient implements MediatorClient {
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

function setup(options: { client?: FakeClient | null; ticketArrivalMs?: number } = {}) {
  const client = options.client === undefined ? new FakeClient() : options.client
  const records: SecurityRecord[] = []
  const violations: string[] = []
  const mediator = new PermissionMediator({
    getClient: () => client,
    record: (record) => records.push(record),
    onViolation: (binding) => violations.push(binding.providerSessionId),
    ticketArrivalMs: options.ticketArrivalMs ?? 200,
    ticketMaxHoldMs: 2_000,
  })
  return { client: client as FakeClient, mediator, records, violations }
}

function binding(profile: SessionBinding['profile'], id = `ses_${profile}`): SessionBinding {
  return {
    providerSessionId: id,
    profile,
    directory: DIR,
    toolRoot: profile === 'chat' ? DIR : null,
    agentId: profile === 'worker' ? 'agent-1' : null,
    workflowId: null,
    taskId: null,
  }
}

const ask = (id: string, sessionID: string, permission: string) => ({ id, sessionID, permission, patterns: ['*'], metadata: {} })
const NATIVE = ['read', 'edit', 'write', 'apply_patch', 'glob', 'grep', 'list', 'bash', 'task', 'skill', 'webfetch', 'websearch', 'todowrite', 'question', 'invalid', 'external_directory', 'doom_loop', 'plan_enter', 'something_new']

describe('PermissionMediator: native tools', () => {
  it.each(NATIVE)('rejects native "%s" for worker and chat sessions and never approves', async (permission) => {
    for (const profile of ['worker', 'chat'] as const) {
      const { client, mediator, records } = setup()
      mediator.registerSession(binding(profile))
      await mediator.handleRequest(ask('per_1', `ses_${profile}`, permission), DIR)
      expect(client.calls).toEqual(['reject:per_1:200'])
      expect(records.map((record) => record.kind)).toContain('native_tool_rejected')
    }
  })

  it('never sends any reply other than once or reject', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('worker'))
    for (const [index, permission] of [...NATIVE, 'forge_read_file', 'forge_nope'].entries()) {
      void mediator.handleRequest(ask(`per_${index}`, 'ses_worker', permission), DIR)
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
    for (const call of client.calls) expect(call).toMatch(/^(once|reject|abort):/)
  })
})

describe('PermissionMediator: planner (deny-all)', () => {
  it.each([...NATIVE, 'forge_read_file', 'forge_write_file'])('rejects "%s", then aborts and fails the run', async (permission) => {
    const { client, mediator, records, violations } = setup()
    mediator.registerSession(binding('planner'))
    await mediator.handleRequest(ask('per_1', 'ses_planner', permission), DIR)
    expect(client.calls[0]).toBe('reject:per_1:200')
    expect(client.calls).toContain('abort:ses_planner')
    expect(client.calls.indexOf('abort:ses_planner')).toBeGreaterThan(0)
    expect(client.calls.some((call) => call.startsWith('once:'))).toBe(false)
    expect(violations).toEqual(['ses_planner'])
    expect(mediator.isPoisoned('ses_planner')).toBe(true)
    expect(records.map((record) => record.kind)).toContain('profile_violation')
    expect(mediator.claimTicket('read_file')).toBeNull()
  })
})

describe('PermissionMediator: attribution', () => {
  it('rejects a request from a session Forge did not create', async () => {
    const { client, mediator, records } = setup()
    await mediator.handleRequest(ask('per_1', 'ses_unknown', 'forge_read_file'), DIR)
    expect(client.calls).toEqual(['reject:per_1:200'])
    expect(records[0].kind).toBe('unattributed_request')
  })

  it('rejects a request arriving from a different directory than the session was bound to', async () => {
    const { client, mediator, records } = setup()
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'forge_read_file'), path.resolve('elsewhere'))
    expect(client.calls[0]).toBe('reject:per_1:200')
    expect(records.map((record) => record.kind)).toContain('directory_mismatch')
    expect(mediator.isPoisoned('ses_worker')).toBe(true)
  })

  it.each([
    ['no session', { id: 'per_1', permission: 'read' }],
    ['no permission', { id: 'per_1', sessionID: 'ses_worker' }],
    ['non-string permission', { id: 'per_1', sessionID: 'ses_worker', permission: { a: 1 } }],
  ])('rejects malformed metadata (%s)', async (_label, raw) => {
    const { client, mediator, records } = setup()
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(raw, DIR)
    expect(client.calls).toEqual(['reject:per_1:200'])
    expect(records[0].kind).toBe('malformed_request')
  })

  it.each([null, 'text', 42, {}, { id: 7 }, { id: '../../x' }])('ignores unusable input without approving (%j)', async (raw) => {
    const { client, mediator } = setup()
    await mediator.handleRequest(raw, DIR)
    expect(client.calls.some((call) => call.startsWith('once:'))).toBe(false)
  })

  it('does not let chat use a worker-only Forge tool', async () => {
    const { client, mediator, records } = setup()
    mediator.registerSession(binding('chat'))
    for (const [index, tool] of ['write_file', 'edit_file', 'run_command'].entries()) {
      await mediator.handleRequest(ask(`per_${index}`, 'ses_chat', `forge_${tool}`), DIR)
    }
    expect(client.calls).toEqual(['reject:per_0:200', 'reject:per_1:200', 'reject:per_2:200'])
    expect(records.every((record) => record.kind === 'forge_tool_not_permitted')).toBe(true)
  })
})

describe('PermissionMediator: Forge tool tickets', () => {
  it('issues a single-use ticket bound to the session and tool', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('worker'))
    const handled = mediator.handleRequest(ask('per_1', 'ses_worker', 'forge_write_file'), DIR)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.calls).toEqual(['once:per_1:200'])

    expect(mediator.claimTicket('read_file')).toBeNull() // wrong tool
    const ticket = mediator.claimTicket('write_file')
    expect(ticket?.binding.providerSessionId).toBe('ses_worker')
    expect(mediator.claimTicket('write_file')).toBeNull() // replay
    ticket!.complete()
    await handled
    expect(mediator.claimTicket('write_file')).toBeNull() // finished
  })

  it('refuses a tool call when no ticket is outstanding', () => {
    const { mediator, records } = setup()
    mediator.registerSession(binding('worker'))
    expect(mediator.claimTicket('write_file')).toBeNull()
    expect(records[0].kind).toBe('ticket_rejected')
  })

  it('expires an unclaimed ticket', async () => {
    const { mediator, records } = setup({ ticketArrivalMs: 40 })
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'forge_write_file'), DIR)
    expect(mediator.claimTicket('write_file')).toBeNull()
    expect(records.map((record) => record.kind)).toContain('ticket_expired')
  })

  it('serializes approvals so two sessions can never hold a ticket at once', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('worker', 'ses_a'))
    mediator.registerSession(binding('worker', 'ses_b'))
    const first = mediator.handleRequest(ask('per_a', 'ses_a', 'forge_write_file'), DIR)
    const second = mediator.handleRequest(ask('per_b', 'ses_b', 'forge_write_file'), DIR)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.calls).toEqual(['once:per_a:200'])
    const ticketA = mediator.claimTicket('write_file')
    expect(ticketA?.binding.providerSessionId).toBe('ses_a')
    expect(mediator.claimTicket('write_file')).toBeNull()
    ticketA!.complete()
    await first
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.calls).toEqual(['once:per_a:200', 'once:per_b:200'])
    const ticketB = mediator.claimTicket('write_file')
    expect(ticketB?.binding.providerSessionId).toBe('ses_b')
    ticketB!.complete()
    await second
  })

  it('issues no ticket when the approval reply is not acknowledged', async () => {
    const { client, mediator } = setup()
    client.replyStatus = () => 500
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'forge_write_file'), DIR)
    expect(mediator.claimTicket('write_file')).toBeNull()
  })
})

describe('PermissionMediator: failure handling', () => {
  it('handles duplicate and delayed events for the same request once', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('worker'))
    const event = ask('per_1', 'ses_worker', 'bash')
    await Promise.all([mediator.handleRequest(event, DIR), mediator.handleRequest(event, DIR)])
    await mediator.handleRequest(event, DIR)
    expect(client.calls).toEqual(['reject:per_1:200'])
  })

  it('treats an already-gone request (404) as settled', async () => {
    const { client, mediator } = setup()
    client.replyStatus = () => 404
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'bash'), DIR)
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'bash'), DIR)
    expect(client.calls).toEqual(['reject:per_1:404'])
    expect(mediator.isPoisoned('ses_worker')).toBe(false)
  })

  it('poisons the session and retries when a reject is not acknowledged, without aborting', async () => {
    const { client, mediator, records, violations } = setup()
    client.replyStatus = () => 500
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'bash'), DIR)
    expect(client.calls).toEqual(['reject:per_1:500'])
    expect(client.calls.some((call) => call.startsWith('abort:'))).toBe(false)
    expect(violations).toEqual(['ses_worker'])
    expect(records.map((record) => record.kind)).toContain('reply_failed')

    client.replyStatus = () => 200
    client.pending = [ask('per_1', 'ses_worker', 'bash')]
    await mediator.pollOnce()
    expect(client.calls.at(-1)).toBe('reject:per_1:200')
  })

  it('fails closed with no server: nothing is approved and the session is poisoned', async () => {
    const { mediator, violations } = setup({ client: null })
    mediator.registerSession(binding('worker'))
    await mediator.handleRequest(ask('per_1', 'ses_worker', 'forge_write_file'), DIR)
    await mediator.handleRequest(ask('per_2', 'ses_worker', 'bash'), DIR)
    expect(mediator.claimTicket('write_file')).toBeNull()
    expect(violations).toEqual(['ses_worker'])
  })

  it('picks up requests the event stream missed through polling', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('chat'))
    client.pending = [ask('per_9', 'ses_chat', 'edit'), ask('per_10', 'ses_stranger', 'bash')]
    await mediator.pollOnce()
    expect(client.calls).toEqual(['reject:per_9:200', 'reject:per_10:200'])
  })

  it('rejects pending requests before aborting a session', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('worker'))
    client.pending = [ask('per_1', 'ses_worker', 'edit'), ask('per_2', 'ses_other', 'edit')]
    await mediator.abortSession('ses_worker')
    expect(client.calls).toEqual(['reject:per_1:200', 'abort:ses_worker'])
  })

  it('rejects a late request for a poisoned session', async () => {
    const { client, mediator } = setup()
    mediator.registerSession(binding('planner'))
    await mediator.handleRequest(ask('per_1', 'ses_planner', 'read'), DIR)
    client.calls.length = 0
    await mediator.handleRequest(ask('per_2', 'ses_planner', 'forge_read_file'), DIR)
    expect(client.calls[0]).toBe('reject:per_2:200')
    expect(client.calls.some((call) => call.startsWith('once:'))).toBe(false)
  })
})
