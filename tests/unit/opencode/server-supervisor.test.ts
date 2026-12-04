/**
 * OpencodeServerSupervisor against real child processes and real decoy servers.
 *
 * The supervisor spawns `<binary> serve --hostname=127.0.0.1 --port=0` in its
 * own `server-cwd`. Using Node as the binary and planting a `serve` script in
 * that directory gives a real child process whose behaviour each test scripts:
 * announce a decoy's URL, or serve its own authenticated endpoint.
 */
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildServerConfig } from '../../../electron/opencode/execution-profiles'
import {
  inheritedServerEnvironment,
  OpencodeServerSupervisor,
  resolveOpencodeBinary,
  resolvePackagedOpencodeBinary,
} from '../../../electron/opencode/server-supervisor'

it('limits inherited environment to platform values and supported provider credentials', () => {
  expect(inheritedServerEnvironment({
    PATH: 'platform-bin',
    ANTHROPIC_API_KEY: 'provider-fixture',
    GITHUB_TOKEN: 'unrelated-fixture',
    AWS_SECRET_ACCESS_KEY: 'unrelated-fixture',
    NODE_OPTIONS: '--require unrelated.js',
    OPENCODE_CONFIG: 'unrelated.json',
    XDG_CONFIG_HOME: 'unrelated-dir',
  })).toEqual({ PATH: 'platform-bin', ANTHROPIC_API_KEY: 'provider-fixture' })
})

it('resolves the packaged executable from app.asar.unpacked, never the virtual ASAR path', () => {
  const resources = path.join(os.tmpdir(), `forge-packaged-opencode-${process.pid}`)
  const executable = process.platform === 'win32' ? 'opencode.exe' : 'opencode'
  const unpackedBinary = process.platform === 'win32'
    ? path.join(resources, 'opencode', executable)
    : path.join(resources, 'app.asar.unpacked', 'node_modules', 'opencode-ai', 'bin', executable)
  fs.mkdirSync(path.dirname(unpackedBinary), { recursive: true })
  fs.writeFileSync(path.join(resources, 'app.asar'), 'test archive')
  fs.writeFileSync(unpackedBinary, 'test executable')
  try {
    const resolved = resolveOpencodeBinary({ packaged: true, resourcesPath: resources })
    expect(resolved).toBe(fs.realpathSync.native(unpackedBinary))
    if (process.platform === 'win32') expect(resolved).toContain(`${path.sep}opencode${path.sep}`)
    else expect(resolved).toContain(`${path.sep}app.asar.unpacked${path.sep}`)
    expect(resolvePackagedOpencodeBinary(resources)).toBe(resolved)
  } finally {
    fs.rmSync(resources, { recursive: true, force: true })
  }
})

it('selects the Windows x64 baseline resource even if an AVX2 package copy exists', () => {
  const resources = path.join(os.tmpdir(), `forge-packaged-opencode-baseline-${process.pid}`)
  const baseline = path.join(resources, 'opencode', 'opencode.exe')
  const avx2 = path.join(resources, 'app.asar.unpacked', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe')
  fs.mkdirSync(path.dirname(baseline), { recursive: true })
  fs.mkdirSync(path.dirname(avx2), { recursive: true })
  fs.writeFileSync(path.join(resources, 'app.asar'), 'test archive')
  fs.writeFileSync(baseline, 'baseline executable')
  fs.writeFileSync(avx2, 'AVX2 executable')
  try {
    expect(resolvePackagedOpencodeBinary(resources, 'win32')).toBe(fs.realpathSync.native(baseline))
    expect(fs.readFileSync(resolvePackagedOpencodeBinary(resources, 'win32'), 'utf8')).toBe('baseline executable')
  } finally {
    fs.rmSync(resources, { recursive: true, force: true })
  }
})

it('fails closed when the packaged Windows baseline is missing, even if an AVX2 copy exists', () => {
  const resources = path.join(os.tmpdir(), `forge-packaged-opencode-baseline-missing-${process.pid}`)
  const avx2 = path.join(resources, 'app.asar.unpacked', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe')
  fs.mkdirSync(path.dirname(avx2), { recursive: true })
  fs.writeFileSync(avx2, 'AVX2 executable')
  try {
    expect(() => resolvePackagedOpencodeBinary(resources, 'win32')).toThrowError(/unpacked OpenCode executable/)
  } finally {
    fs.rmSync(resources, { recursive: true, force: true })
  }
})

it('fails closed when a packaged OpenCode executable is missing', () => {
  const resources = path.join(os.tmpdir(), `forge-packaged-opencode-missing-${process.pid}`)
  fs.mkdirSync(path.join(resources, 'app.asar.unpacked', 'node_modules', 'opencode-ai', 'bin'), { recursive: true })
  try {
    expect(() => resolvePackagedOpencodeBinary(resources)).toThrowError(/unpacked OpenCode executable/)
  } finally {
    fs.rmSync(resources, { recursive: true, force: true })
  }
})

it.each(['darwin', 'linux'] as const)('keeps packaged %s resolution on the unpacked opencode-ai binary', (platform) => {
  const resources = path.join(os.tmpdir(), `forge-packaged-opencode-${platform}-${process.pid}`)
  const binary = path.join(resources, 'app.asar.unpacked', 'node_modules', 'opencode-ai', 'bin', 'opencode')
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, `${platform} executable`)
  try {
    expect(resolvePackagedOpencodeBinary(resources, platform)).toBe(fs.realpathSync.native(binary))
  } finally {
    fs.rmSync(resources, { recursive: true, force: true })
  }
})

it('keeps development working-directory resolution on the opencode-ai binary', () => {
  const root = path.join(os.tmpdir(), `forge-development-opencode-${process.pid}`)
  const binary = path.join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode')
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(path.join(root, 'node_modules', 'opencode-ai', 'package.json'), JSON.stringify({ name: 'opencode-ai' }))
  fs.writeFileSync(binary, 'development executable')
  try {
    expect(resolveOpencodeBinary({ packaged: false, platform: 'linux', cwd: root })).toBe(path.resolve(binary))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('explicitly unpacks OpenCode and uses bundled SQLite for production packaging', () => {
  const config = fs.readFileSync(path.resolve(process.cwd(), 'electron-builder.json5'), 'utf8')
  expect(config).toContain('"asarUnpack"')
  expect(config).toContain('node_modules/opencode-ai/bin/**/*')
  expect(config).toContain('node_modules/opencode-windows-x64-baseline/bin/opencode.exe')
  expect(config).toContain('!node_modules/opencode-windows-x64/**')
  expect(config).toContain('!node_modules/opencode-windows-x64-baseline/**')
  expect(config).toContain('"npmRebuild": false')
  expect(config).not.toContain('better-sqlite3')
})

interface Decoy {
  port: number
  hits: string[]
  close: () => Promise<void>
}

let base: string
const decoys: Decoy[] = []
const supervisors: OpencodeServerSupervisor[] = []

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-supervisor-')))
})

afterEach(async () => {
  for (const supervisor of supervisors.splice(0)) await supervisor.stop()
  for (const decoy of decoys.splice(0)) await decoy.close()
  fs.rmSync(base, { recursive: true, force: true })
})

/** A pre-existing local server that is not Forge's. */
function startDecoy(
  handler: (request: http.IncomingMessage) => { status: number; body?: unknown },
  port = 0
): Promise<Decoy | null> {
  const hits: string[] = []
  const server = http.createServer((request, response) => {
    hits.push(`${request.method} ${request.url} auth=${request.headers.authorization ? 'yes' : 'no'}`)
    const { status, body } = handler(request)
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(body === undefined ? '' : JSON.stringify(body))
  })
  return new Promise((resolve) => {
    server.once('error', () => resolve(null))
    server.listen(port, '127.0.0.1', () => {
      const decoy: Decoy = {
        port: (server.address() as AddressInfo).port,
        hits,
        close: () => new Promise((done) => server.close(() => done())),
      }
      decoys.push(decoy)
      resolve(decoy)
    })
  })
}

/** Plants the child's script. `body` runs inside the child after its report file is written. */
function plantChild(root: string, body: string): string {
  const cwd = path.join(root, 'server-cwd')
  fs.mkdirSync(cwd, { recursive: true })
  const report = path.join(root, 'child-report.json')
  fs.writeFileSync(
    path.join(cwd, 'serve'),
    `
const fs = require('fs')
const http = require('http')
const env = process.env
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  pid: process.pid,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasPassword: typeof env.OPENCODE_SERVER_PASSWORD === 'string' && env.OPENCODE_SERVER_PASSWORD.length >= 32,
  username: env.OPENCODE_SERVER_USERNAME,
  inheritedConfig: env.OPENCODE_CONFIG ?? null,
  inheritedXdg: env.XDG_CONFIG_HOME ?? null,
  disableProjectConfig: env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  config: env.OPENCODE_CONFIG_CONTENT ?? null,
}))
${body}
setInterval(() => {}, 1000)
`
  )
  return report
}

function supervisor(root: string, options: { timeoutMs?: number } = {}): OpencodeServerSupervisor {
  const instance = new OpencodeServerSupervisor({
    rootDirectory: root,
    binaryPath: process.execPath,
    buildConfig: () => buildServerConfig({ url: 'http://127.0.0.1:1/mcp', token: 'test-token' }),
    startTimeoutMs: options.timeoutMs ?? 15_000,
  })
  supervisors.push(instance)
  return instance
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function expectGone(pid: number): Promise<void> {
  const started = Date.now()
  while (isAlive(pid)) {
    if (Date.now() - started > 10_000) throw new Error(`child ${pid} is still running`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** A child that serves its own endpoint with HTTP Basic auth against the password Forge gave it. */
const AUTHENTICATED_CHILD = (version: string) => `
const expected = 'Basic ' + Buffer.from(env.OPENCODE_SERVER_USERNAME + ':' + env.OPENCODE_SERVER_PASSWORD).toString('base64')
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== expected) { res.writeHead(401); res.end(); return }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ healthy: true, version: ${JSON.stringify(version)} }))
})
server.listen(0, '127.0.0.1', () => console.log('opencode server listening on http://127.0.0.1:' + server.address().port))
`

describe('OpencodeServerSupervisor: only a Forge-owned, authenticated server is used', () => {
  it('starts its own child with a per-launch password, sanitized env and a config with no allow, and never probes other ports', async () => {
    // Pre-existing servers on the ports older Forge builds probed (best effort: a port may be taken).
    const legacy = (await Promise.all([4096, 4097, 4098, 4099].map((port) => startDecoy(() => ({ status: 200, body: { healthy: true, version: '1.19.6' } }), port)))).filter(
      (decoy): decoy is Decoy => decoy !== null
    )
    const previous = { config: process.env.OPENCODE_CONFIG, xdg: process.env.XDG_CONFIG_HOME }
    process.env.OPENCODE_CONFIG = path.join(base, 'evil-config.json')
    process.env.XDG_CONFIG_HOME = path.join(base, 'evil-xdg')
    try {
      const root = path.join(base, 'ok')
      const report = plantChild(root, AUTHENTICATED_CHILD('1.19.6'))
      const owned = await supervisor(root).ensureStarted()

      const child = JSON.parse(fs.readFileSync(report, 'utf8')) as Record<string, unknown>
      expect(owned.pid).toBe(child.pid)
      expect(child.argv).toEqual(['--hostname=127.0.0.1', '--port=0'])
      expect(child.hasPassword).toBe(true)
      expect(child.inheritedConfig).toBeNull()
      expect(child.inheritedXdg).toBe(path.join(root, 'xdg', 'config'))
      expect(child.disableProjectConfig).toBe('1')
      expect(String(child.config)).not.toContain('allow')
      expect(owned.endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(legacy.map((decoy) => decoy.port)).not.toContain(Number(new URL(owned.endpoint.url).port))
      // The password is not on the command line and differs per launch.
      expect(JSON.stringify(child.argv)).not.toContain(owned.endpoint.password)
      for (const decoy of legacy) expect(decoy.hits).toEqual([])
    } finally {
      if (previous.config === undefined) delete process.env.OPENCODE_CONFIG
      else process.env.OPENCODE_CONFIG = previous.config
      if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous.xdg
    }
  }, 30_000)

  it('refuses a pre-existing server that answers without authentication, and kills the child', async () => {
    const decoy = (await startDecoy(() => ({ status: 200, body: { healthy: true, version: '1.19.6' } })))!
    const root = path.join(base, 'open')
    const report = plantChild(root, `console.log('opencode server listening on http://127.0.0.1:${decoy.port}')`)
    const instance = supervisor(root)
    await expect(instance.ensureStarted()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(instance.current()).toBeNull()
    await expectGone((JSON.parse(fs.readFileSync(report, 'utf8')) as { pid: number }).pid)
    expect(decoy.hits).toEqual(['GET /global/health auth=no'])
  }, 30_000)

  it('refuses a server that accepts any credential (it cannot hold our per-launch password)', async () => {
    const decoy = (await startDecoy((request) =>
      request.headers.authorization ? { status: 200, body: { healthy: true, version: '1.19.6' } } : { status: 401 }
    ))!
    const root = path.join(base, 'any')
    const report = plantChild(root, `console.log('opencode server listening on http://127.0.0.1:${decoy.port}')`)
    const instance = supervisor(root)
    await expect(instance.ensureStarted()).rejects.toThrow(/wrong password/)
    expect(instance.current()).toBeNull()
    await expectGone((JSON.parse(fs.readFileSync(report, 'utf8')) as { pid: number }).pid)
  }, 30_000)

  it('refuses a server that rejects Forge credentials', async () => {
    const decoy = (await startDecoy(() => ({ status: 401 })))!
    const root = path.join(base, 'locked')
    plantChild(root, `console.log('opencode server listening on http://127.0.0.1:${decoy.port}')`)
    const instance = supervisor(root)
    await expect(instance.ensureStarted()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(instance.current()).toBeNull()
  }, 30_000)

  it('refuses an authenticated server running a version other than the pinned one', async () => {
    const root = path.join(base, 'version')
    const report = plantChild(root, AUTHENTICATED_CHILD('9.9.9'))
    const instance = supervisor(root)
    await expect(instance.ensureStarted()).rejects.toThrow(/does not match the pinned version/)
    await expectGone((JSON.parse(fs.readFileSync(report, 'utf8')) as { pid: number }).pid)
  }, 30_000)

  it('fails closed when the child never announces a listening address', async () => {
    const root = path.join(base, 'silent')
    const report = plantChild(root, '')
    const instance = supervisor(root, { timeoutMs: 1_500 })
    await expect(instance.ensureStarted()).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(instance.current()).toBeNull()
    await expectGone((JSON.parse(fs.readFileSync(report, 'utf8')) as { pid: number }).pid)
  }, 30_000)
})
