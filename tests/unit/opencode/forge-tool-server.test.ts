import { afterEach, describe, expect, it } from 'vitest'
import { ForgeToolServer } from '../../../electron/opencode/forge-tool-server'
import type { ClaimedTicket, SessionBinding } from '../../../electron/opencode/permission-mediator'
import { ForgeErrorImpl } from '../../../src/shared/errors'

const binding: SessionBinding = {
  providerSessionId: 'ses_w',
  profile: 'worker',
  directory: 'dir',
  toolRoot: null,
  agentId: 'agent-1',
  workflowId: null,
  taskId: null,
}

let server: ForgeToolServer | null = null
afterEach(async () => {
  await server?.stop()
  server = null
})

async function start(options: { ticket?: boolean; execute?: (tool: string, args: unknown) => Promise<string> } = {}) {
  const log = { claims: [] as string[], executed: [] as Array<{ tool: string; args: unknown }>, completed: 0 }
  server = new ForgeToolServer({
    claimTicket: (tool): ClaimedTicket | null => {
      log.claims.push(tool)
      if (options.ticket === false) return null
      return { binding, tool: tool as ClaimedTicket['tool'], complete: () => (log.completed += 1) }
    },
    execute: async (tool, args) => {
      log.executed.push({ tool, args })
      return options.execute ? options.execute(tool, args) : 'done'
    },
  })
  const endpoint = await server.start()
  const rpc = (method: string, params: unknown, headers: Record<string, string> = { authorization: `Bearer ${endpoint.token}` }) =>
    fetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  return { endpoint, log, rpc }
}

describe('ForgeToolServer', () => {
  it('binds to loopback only', async () => {
    const { endpoint } = await start()
    expect(endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })

  it('refuses missing, wrong and browser-origin credentials without executing', async () => {
    const { endpoint, log, rpc } = await start()
    const call = { name: 'write_file', arguments: { path: 'a', content: 'b' } }
    expect((await rpc('tools/call', call, {})).status).toBe(401)
    expect((await rpc('tools/call', call, { authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await rpc('tools/call', call, { authorization: `Basic ${endpoint.token}` })).status).toBe(401)
    expect((await rpc('tools/call', call, { authorization: `Bearer ${endpoint.token}`, origin: 'https://evil.example' })).status).toBe(401)
    expect((await fetch(`${endpoint.url}?token=${endpoint.token}`, { method: 'POST', body: '{}' })).status).toBe(401)
    expect(log.claims).toEqual([])
    expect(log.executed).toEqual([])
  })

  it('lists exactly the Forge tools', async () => {
    const { rpc } = await start()
    const body = (await (await rpc('tools/list', {})).json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }
    }
    expect(body.result.tools.map((tool) => tool.name).sort()).toEqual(
      ['edit_file', 'list_directory', 'read_file', 'read_messages', 'run_command', 'search_codebase', 'send_message', 'write_file']
    )
    expect(body.result.tools.find((tool) => tool.name === 'read_messages')?.inputSchema.properties.cursor)
      .toEqual({ type: 'integer', minimum: 0 })
  })

  it('executes nothing without a ticket', async () => {
    const { log, rpc } = await start({ ticket: false })
    const body = (await (await rpc('tools/call', { name: 'write_file', arguments: { path: 'a', content: 'b' } })).json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(body.result.isError).toBe(true)
    expect(body.result.content[0].text).toContain('could not be attributed')
    expect(log.claims).toEqual(['write_file'])
    expect(log.executed).toEqual([])
  })

  it('refuses unknown tool names before asking for a ticket', async () => {
    const { log, rpc } = await start()
    for (const name of ['bash', 'write', 'forge_write_file', '', 42]) {
      const body = (await (await rpc('tools/call', { name, arguments: {} })).json()) as { result: { isError: boolean } }
      expect(body.result.isError).toBe(true)
    }
    expect(log.claims).toEqual([])
    expect(log.executed).toEqual([])
  })

  it('executes with a ticket and always completes it, even on failure', async () => {
    const ok = await start()
    const success = (await (await ok.rpc('tools/call', { name: 'read_file', arguments: { path: 'a' } })).json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(success.result).toEqual({ isError: false, content: [{ type: 'text', text: 'done' }] })
    expect(ok.log.completed).toBe(1)
    await server!.stop()

    const failing = await start({
      execute: async () => {
        throw new ForgeErrorImpl('INTERNAL', 'secret internal path C:\\Users\\someone', { stack: 'x' })
      },
    })
    const failure = (await (await failing.rpc('tools/call', { name: 'read_file', arguments: { path: 'a' } })).json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(failure.result.isError).toBe(true)
    expect(failure.result.content[0].text).not.toContain('someone')
    expect(failing.log.completed).toBe(1)
  })

  it('rejects non-POST methods, other paths and malformed bodies', async () => {
    const { endpoint } = await start()
    const auth = { authorization: `Bearer ${endpoint.token}` }
    expect((await fetch(endpoint.url, { method: 'GET', headers: auth })).status).toBe(405)
    expect((await fetch(endpoint.url.replace('/mcp', '/other'), { method: 'POST', headers: auth, body: '{}' })).status).toBe(404)
    expect((await fetch(endpoint.url, { method: 'POST', headers: auth, body: 'not json' })).status).toBe(400)
    expect((await fetch(endpoint.url, { method: 'POST', headers: auth, body: '[]' })).status).toBe(400)
  })
})
