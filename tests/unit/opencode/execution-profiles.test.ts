import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildServerConfig,
  EXECUTION_PROFILES,
  FORGE_TOOL_NAMES,
  NATIVE_MEDIATOR_REJECTED,
  NATIVE_PATTERN_DENIED,
  PINNED_OPENCODE_VERSION,
} from '../../../electron/opencode/execution-profiles'
import { OpencodeClient } from '../../../electron/opencode/opencode-client'

const repoRoot = path.resolve(__dirname, '..', '..', '..')

describe('execution profiles', () => {
  it('gives the planner no tools and fails it on any request', () => {
    expect(EXECUTION_PROFILES.planner.forgeTools).toEqual([])
    expect(EXECUTION_PROFILES.planner.failOnAnyRequest).toBe(true)
  })

  it('keeps chat read-only and reserves writes and commands for workers', () => {
    expect([...EXECUTION_PROFILES.chat.forgeTools].sort()).toEqual(['list_directory', 'read_file', 'search_codebase'])
    expect(EXECUTION_PROFILES.chat.forgeTools).not.toContain('write_file')
    expect(EXECUTION_PROFILES.chat.forgeTools).not.toContain('edit_file')
    expect(EXECUTION_PROFILES.chat.forgeTools).not.toContain('run_command')
    expect([...EXECUTION_PROFILES.worker.forgeTools]).toEqual([...FORGE_TOOL_NAMES])
  })

  it('profiles are frozen so nothing can widen them at runtime', () => {
    expect(Object.isFrozen(EXECUTION_PROFILES)).toBe(true)
    expect(Object.isFrozen(EXECUTION_PROFILES.planner)).toBe(true)
    const plannerTools = EXECUTION_PROFILES.planner.forgeTools as string[]
    expect(() => plannerTools.push('write_file')).toThrow()
  })
})

describe('server configuration', () => {
  const config = buildServerConfig({ url: 'http://127.0.0.1:1/mcp', token: 'secret-token' })
  const permission = config.permission as Record<string, unknown>

  it('never grants allow to anything', () => {
    expect(JSON.stringify(config.permission)).not.toContain('allow')
  })

  it('denies pattern-capable native tools at the server and leaves the rest on ask', () => {
    for (const key of NATIVE_PATTERN_DENIED) {
      expect((permission[key] as Record<string, string>)['*']).toBe('deny')
    }
    for (const key of NATIVE_MEDIATOR_REJECTED) {
      expect(permission[key]).toBeUndefined()
    }
    expect(permission['*']).toBe('ask')
    expect(permission['forge_*']).toBe('ask')
  })

  it('orders the catch-all first so later, more specific rules win', () => {
    expect(Object.keys(permission)[0]).toBe('*')
    expect(Object.keys(permission).at(-1)).toBe('forge_*')
  })

  it('registers only the Forge tool server and disables sharing and auto-update', () => {
    expect(Object.keys(config.mcp as object)).toEqual(['forge'])
    expect(config.share).toBe('disabled')
    expect(config.autoupdate).toBe(false)
  })
})

describe('request builder surface', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'electron', 'opencode', 'opencode-client.ts'), 'utf8')
  const code = source
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
    .join('\n')

  it('exposes no method that could reach a bypass endpoint', () => {
    const methods = Object.getOwnPropertyNames(OpencodeClient.prototype)
    for (const forbidden of ['shell', 'command', 'pty', 'mcpAdd', 'updateConfig', 'initGit', 'respondPermission', 'fork']) {
      expect(methods.some((name) => name.toLowerCase().includes(forbidden.toLowerCase()))).toBe(false)
    }
  })

  it('contains no bypass endpoint path or override field', () => {
    for (const forbidden of ['/shell', '/command', '/pty', '/config', '/git/init', '/permissions/', '/api/', '/tui', '/auth/']) {
      expect(code).not.toContain(forbidden)
    }
    for (const field of ['tools:', 'agent:', 'system:', 'permission:', 'noReply', "'always'", '"always"']) {
      expect(code).not.toContain(field)
    }
  })

  it('sends a fixed prompt body that cannot carry overrides', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fakeFetch = (async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(null, { status: 204 })
    }) as typeof fetch
    const client = new OpencodeClient({ url: 'http://127.0.0.1:9', username: 'opencode', password: 'pw' }, fakeFetch)
    await client.promptAsync('ses_1', 'C:/dir', { providerID: 'opencode', modelID: 'm' }, 'hello')
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['model', 'parts'])
    expect(body.parts).toEqual([{ type: 'text', text: 'hello' }])
    expect((calls[0].init.headers as Record<string, string>).authorization).toMatch(/^Basic /)
    expect(calls[0].url).not.toContain('pw')
  })
})

describe('version pinning', () => {
  it('pins exact OpenCode versions that match the tested version', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(pkg.dependencies['opencode-ai']).toBe(PINNED_OPENCODE_VERSION)
    // Forge uses its own bounded HTTP client and launches the pinned CLI
    // executable directly; the SDK is unused and pulls a separate process
    // launcher into the production dependency tree.
    expect(pkg.dependencies).not.toHaveProperty('@opencode-ai/sdk')
  })

  it('locks patched process and archive tooling with the required Node version', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      overrides: Record<string, string>
      engines: { node: string }
    }
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>
    }
    expect(pkg.overrides['cross-spawn']).toBe('7.1.0')
    expect(lock.packages['node_modules/cross-spawn']?.version).toBe('7.1.0')
    expect(pkg.overrides.tar).toBe('8.0.4')
    expect(pkg.engines.node).toBe('>=22')
    expect(lock.packages['node_modules/tar']?.version).toBe('8.0.4')
  })
})
