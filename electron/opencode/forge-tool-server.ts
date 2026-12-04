import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { FORGE_TOOL_NAMES, isForgeToolName, type ForgeMcpEndpoint, type ForgeToolName } from './execution-profiles'
import { describeToolError } from './forge-tools'
import type { ClaimedTicket } from './permission-mediator'

const MAX_BODY_BYTES = 4 * 1024 * 1024

export interface ForgeToolServerOptions {
  /** Single-use attribution from the mediator. No ticket, no execution. */
  claimTicket: (tool: string) => ClaimedTicket | null
  execute: (tool: ForgeToolName, args: unknown, ticket: ClaimedTicket) => Promise<string>
}

const string = { type: 'string' } as const

const TOOL_DEFINITIONS: Record<ForgeToolName, { description: string; inputSchema: Record<string, unknown> }> = {
  read_file: {
    description: 'Read a text file. "path" is relative to the workspace root.',
    inputSchema: { type: 'object', properties: { path: string }, required: ['path'], additionalProperties: false },
  },
  list_directory: {
    description: 'List one directory (not recursive). "path" is relative to the workspace root; omit for the root.',
    inputSchema: { type: 'object', properties: { path: string }, additionalProperties: false },
  },
  search_codebase: {
    description: 'Search file contents for a literal string. Optional "path" limits the search to a subdirectory.',
    inputSchema: { type: 'object', properties: { query: string, path: string }, required: ['query'], additionalProperties: false },
  },
  write_file: {
    description:
      'Create a file inside your assigned, owned paths. Fails if the file exists unless "overwrite" is true. This is the only way to create or replace files.',
    inputSchema: {
      type: 'object',
      properties: { path: string, content: string, overwrite: { type: 'boolean' } },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  edit_file: {
    description: 'Replace exactly one occurrence of "oldText" with "newText" in an existing owned file.',
    inputSchema: {
      type: 'object',
      properties: { path: string, oldText: string, newText: string },
      required: ['path', 'oldText', 'newText'],
      additionalProperties: false,
    },
  },
  run_command: {
    description:
      'Run one program with an argument array (no shell). Requires human approval of the exact command; retry with the returned approvalId once approved.',
    inputSchema: {
      type: 'object',
      properties: { executable: string, args: { type: 'array', items: string }, cwd: string, approvalId: string },
      required: ['executable'],
      additionalProperties: false,
    },
  },
  send_message: {
    description: 'Send a structured question, answer, handoff, blocker, status, artifact note or clarification to another agent in this workflow. Your identity and task scope are supplied by Forge; you cannot select them.',
    inputSchema: {
      type: 'object',
      properties: {
        receiverId: { anyOf: [string, { type: 'null' }] },
        type: { type: 'string', enum: ['question', 'answer', 'handoff', 'blocker', 'status', 'artifact', 'clarification'] },
        content: { type: 'string', minLength: 1, maxLength: 8_000 },
        correlationId: { anyOf: [string, { type: 'null' }], maxLength: 128 },
      },
      required: ['type', 'content'],
      additionalProperties: false,
    },
  },
  read_messages: {
    description: 'Read your scoped inbox in chronological pages. Pass the returned cursor until hasMore is false. Forge supplies your identity and workflow scope.',
    inputSchema: {
      type: 'object',
      properties: { cursor: { type: 'integer', minimum: 0 } },
      additionalProperties: false,
    },
  },
}

/**
 * Forge-owned tools, served to the Forge-owned OpenCode process over MCP
 * (streamable HTTP, JSON responses) on a loopback port with a per-launch
 * bearer token. Tool calls execute in this main process.
 *
 * MCP requests carry no OpenCode session identity, so the token only proves
 * "this is our OpenCode". Which session a call belongs to comes exclusively
 * from the mediator's single-use ticket.
 */
export class ForgeToolServer {
  private readonly token = randomBytes(32).toString('base64url')
  private server: http.Server | null = null
  private endpoint: ForgeMcpEndpoint | null = null

  constructor(private readonly options: ForgeToolServerOptions) {}

  async start(): Promise<ForgeMcpEndpoint> {
    if (this.endpoint) return this.endpoint
    const server = http.createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address() as AddressInfo
    this.server = server
    this.endpoint = { url: `http://127.0.0.1:${address.port}/mcp`, token: this.token }
    return this.endpoint
  }

  getEndpoint(): ForgeMcpEndpoint {
    if (!this.endpoint) throw new ForgeErrorImpl('INTERNAL', 'Forge tool server is not started.')
    return this.endpoint
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.endpoint = null
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private authorized(request: http.IncomingMessage): boolean {
    const header = request.headers.authorization
    if (typeof header !== 'string') return false
    const expected = Buffer.from(`Bearer ${this.token}`, 'utf8')
    const actual = Buffer.from(header, 'utf8')
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    // A browser page cannot be a legitimate caller; refuse anything carrying an Origin.
    if (request.headers.origin !== undefined || !this.authorized(request)) {
      response.writeHead(401).end()
      return
    }
    if ((request.url ?? '').split('?')[0] !== '/mcp') {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' }).end()
      return
    }

    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        response.writeHead(413).end()
        return
      }
      chunks.push(chunk)
    }
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      message = parsed as Record<string, unknown>
    } catch {
      response.writeHead(400).end()
      return
    }

    const id = message.id
    if (id === undefined || id === null) {
      // Notification: nothing to answer.
      response.writeHead(202).end()
      return
    }
    const reply = (body: Record<string, unknown>) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...body }))
    }
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>

    switch (message.method) {
      case 'initialize':
        reply({
          result: {
            protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'forge', version: '1' },
          },
        })
        return
      case 'ping':
        reply({ result: {} })
        return
      case 'tools/list':
        reply({
          result: {
            tools: FORGE_TOOL_NAMES.map((name) => ({ name, ...TOOL_DEFINITIONS[name] })),
          },
        })
        return
      case 'tools/call':
        reply({ result: await this.callTool(params) })
        return
      default:
        reply({ error: { code: -32601, message: 'Method not found' } })
    }
  }

  private async callTool(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const refuse = (text: string) => ({ content: [{ type: 'text', text }], isError: true })
    const name = params.name
    if (!isForgeToolName(name)) return refuse('PERMISSION_DENIED: Unknown tool.')

    // Attribution first: nothing is parsed or executed without a valid ticket.
    const ticket = this.options.claimTicket(name)
    if (!ticket) return refuse('PERMISSION_DENIED: This tool call could not be attributed to an approved request.')
    try {
      const text = await this.options.execute(name, params.arguments ?? {}, ticket)
      return { content: [{ type: 'text', text }], isError: false }
    } catch (error) {
      return refuse(describeToolError(error))
    } finally {
      ticket.complete()
    }
  }
}
