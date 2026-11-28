import { ForgeErrorImpl } from '../../src/shared/errors'

/**
 * The ONLY code that sends requests to the Forge-owned OpenCode server.
 *
 * OpenCode cannot refuse overrides from its own authenticated client (verified
 * in G0.3: prompt-level `tools`, session-level `permission`, agent selection,
 * config updates, shell, PTY and MCP registration all bypass server config).
 * The boundary is therefore this module: it has a fixed request shape and no
 * way to express any of those overrides.
 *
 * Do not add: `tools`, `agent`, `system`, `permission` or `noReply` fields; the
 * shell, command, PTY, MCP-add, config-update, git-init or legacy
 * session-scoped permission endpoints; or an `always` permission reply.
 */

export type PermissionReply = 'once' | 'reject'

export interface OpencodeEndpoint {
  url: string
  username: string
  password: string
}

export interface OpencodeModelRef {
  providerID: string
  modelID: string
}

export interface OpencodeResponse {
  status: number
  json: unknown
}

const DEFAULT_TIMEOUT_MS = 15_000

export class OpencodeClient {
  private readonly authorization: string

  constructor(
    private readonly endpoint: OpencodeEndpoint,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    this.authorization = `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password}`, 'utf8').toString('base64')}`
  }

  /** Probes WITHOUT credentials. A hardened server must answer 401. */
  async healthStatusWithoutCredentials(): Promise<number> {
    const response = await this.fetchImpl(new URL('/global/health', this.endpoint.url), {
      method: 'GET',
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
    await response.body?.cancel().catch(() => undefined)
    return response.status
  }

  /** HTTP status of an authenticated health probe with this client's credentials. */
  async healthStatus(): Promise<number> {
    return (await this.request('GET', '/global/health')).status
  }

  async health(): Promise<{ healthy: boolean; version: string | null }> {
    const result = await this.request('GET', '/global/health')
    const body = (result.json ?? {}) as Record<string, unknown>
    return {
      healthy: result.status === 200 && body.healthy === true,
      version: typeof body.version === 'string' ? body.version : null,
    }
  }

  async listProviders(): Promise<unknown> {
    return this.expectOk(await this.request('GET', '/provider'), 'list providers')
  }

  async mcpStatus(directory: string): Promise<unknown> {
    return this.expectOk(await this.request('GET', '/mcp', { directory }), 'read MCP status')
  }

  async createSession(directory: string, title: string): Promise<{ id: string; title?: string; createdAt?: number }> {
    const body = this.expectOk(
      await this.request('POST', '/session', { directory, body: { title } }),
      'create session'
    ) as Record<string, unknown> | null
    if (!body || typeof body.id !== 'string' || body.id.length === 0) {
      throw new ForgeErrorImpl('PROVIDER_ERROR', 'OpenCode session response did not include an ID.')
    }
    const time = body.time as Record<string, unknown> | undefined
    return {
      id: body.id,
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(typeof time?.created === 'number' ? { createdAt: time.created } : {}),
    }
  }

  /** Fixed prompt shape: a model and one text part. Nothing else can be expressed. */
  async promptAsync(sessionId: string, directory: string, model: OpencodeModelRef, text: string): Promise<void> {
    const result = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
      directory,
      body: {
        model: { providerID: model.providerID, modelID: model.modelID },
        parts: [{ type: 'text', text }],
      },
    })
    if (result.status !== 200 && result.status !== 204) {
      throw new ForgeErrorImpl('PROVIDER_ERROR', `OpenCode rejected the prompt (HTTP ${result.status}).`)
    }
  }

  async abortSession(sessionId: string, directory: string): Promise<void> {
    await this.request('POST', `/session/${encodeURIComponent(sessionId)}/abort`, { directory, body: {} })
  }

  async listPendingPermissions(directory: string): Promise<unknown[]> {
    const body = this.expectOk(await this.request('GET', '/permission', { directory }), 'list permissions')
    return Array.isArray(body) ? body : []
  }

  /**
   * Replies by request ID only. Returns the HTTP status so the mediator can
   * tell "settled" (200), "already gone" (404) and "failed" apart.
   */
  async replyPermission(requestId: string, reply: PermissionReply, directory: string): Promise<number> {
    const result = await this.request('POST', `/permission/${encodeURIComponent(requestId)}/reply`, {
      directory,
      body: { reply },
    })
    return result.status
  }

  /** Streams instance events for one directory until the signal aborts or the stream ends. */
  async streamEvents(
    directory: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    onOpen?: () => void
  ): Promise<void> {
    const response = await this.fetchImpl(this.url('/event', directory), {
      method: 'GET',
      headers: { authorization: this.authorization, accept: 'text/event-stream' },
      signal,
    })
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => undefined)
      throw new ForgeErrorImpl('PROVIDER_ERROR', `OpenCode event stream failed (HTTP ${response.status}).`)
    }
    onOpen?.()
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('')
        if (data) {
          try {
            onEvent(JSON.parse(data))
          } catch {
            // A malformed frame carries no usable event; pending permissions are also polled.
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  }

  private url(pathname: string, directory?: string): URL {
    const url = new URL(pathname, this.endpoint.url)
    if (directory) url.searchParams.set('directory', directory)
    return url
  }

  private async request(
    method: 'GET' | 'POST',
    pathname: string,
    options: { directory?: string; body?: unknown } = {}
  ): Promise<OpencodeResponse> {
    const response = await this.fetchImpl(this.url(pathname, options.directory), {
      method,
      headers: {
        authorization: this.authorization,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
    const text = await response.text()
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, json }
  }

  private expectOk(result: OpencodeResponse, action: string): unknown {
    if (result.status === 401) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', `OpenCode refused Forge's credentials while trying to ${action}.`)
    }
    if (result.status !== 200) {
      throw new ForgeErrorImpl('PROVIDER_ERROR', `OpenCode failed to ${action} (HTTP ${result.status}).`)
    }
    return result.json
  }
}
