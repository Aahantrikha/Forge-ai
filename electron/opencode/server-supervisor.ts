import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { PINNED_OPENCODE_VERSION } from './execution-profiles'
import { OpencodeClient, type OpencodeEndpoint } from './opencode-client'

const SERVER_USERNAME = 'opencode'
const DEFAULT_START_TIMEOUT_MS = 30_000
const TASKKILL_TIMEOUT_MS = 5_000
const CHILD_EXIT_TIMEOUT_MS = 2_000

// Only platform variables and the credentials for the supported provider families
// enter the owned server. The OpenCode config and auth are always generated below.
const INHERITED_SERVER_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY',
])

export function inheritedServerEnvironment(source: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    INHERITED_SERVER_ENV.has(process.platform === 'win32' ? key.toUpperCase() : key)
  ))
}

export interface ServerSupervisorOptions {
  /** Forge-owned directory holding OpenCode config, state and the server's working directory. */
  rootDirectory: string
  /** Builds the server config; called on every start. */
  buildConfig: () => Record<string, unknown>
  binaryPath?: string
  startTimeoutMs?: number
  expectedVersion?: string
  onExit?: (code: number | null) => void
}

export interface OwnedServer {
  endpoint: OpencodeEndpoint
  client: OpencodeClient
  pid: number
}

export interface OpencodeBinaryResolutionOptions {
  /** Override for deterministic tests; production infers this from Electron's resources path and app.asar. */
  packaged?: boolean
  resourcesPath?: string
  platform?: NodeJS.Platform
  moduleUrl?: string
  cwd?: string
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

/** Resolve the real executable outside ASAR, validating each real path boundary. */
export function resolvePackagedOpencodeBinary(resourcesPath: string, platform: NodeJS.Platform = process.platform): string {
  const executable = platform === 'win32' ? 'opencode.exe' : 'opencode'
  try {
    const resourcesRoot = fs.realpathSync.native(path.resolve(resourcesPath))
    const unpackedRoot = fs.realpathSync.native(path.join(resourcesRoot, 'app.asar.unpacked'))
    const packageRoot = fs.realpathSync.native(path.join(unpackedRoot, 'node_modules', 'opencode-ai'))
    if (!isWithin(resourcesRoot, unpackedRoot) || !isWithin(unpackedRoot, packageRoot)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Packaged OpenCode path escaped Forge application resources.')
    }

    const binary = fs.realpathSync.native(path.join(packageRoot, 'bin', executable))
    if (!isWithin(packageRoot, binary) || !fs.statSync(binary).isFile()) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Packaged OpenCode executable is outside its trusted package directory.')
    }
    return binary
  } catch (error) {
    if (error instanceof ForgeErrorImpl) throw error
    throw new ForgeErrorImpl('NOT_FOUND', 'The unpacked OpenCode executable was not found in Forge application resources.')
  }
}

/** Locates the pinned OpenCode binary shipped in Forge's own dependencies. */
export function resolveOpencodeBinary(options: OpencodeBinaryResolutionOptions = {}): string {
  const platform = options.platform ?? process.platform
  const resourcesPath = options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const packaged = options.packaged ?? Boolean(resourcesPath && fs.existsSync(path.join(resourcesPath, 'app.asar')))
  if (packaged) {
    if (!resourcesPath) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Electron application resources were not available to locate OpenCode.')
    }
    return resolvePackagedOpencodeBinary(resourcesPath, platform)
  }

  const executable = platform === 'win32' ? 'opencode.exe' : 'opencode'
  const candidates: string[] = []
  try {
    const require = createRequire(options.moduleUrl ?? import.meta.url)
    candidates.push(path.join(path.dirname(require.resolve('opencode-ai/package.json')), 'bin', executable))
  } catch {
    // Fall through to the working-directory layout used in development.
  }
  candidates.push(path.resolve(options.cwd ?? process.cwd(), 'node_modules', 'opencode-ai', 'bin', executable))
  const found = candidates.find((candidate) => fs.existsSync(candidate))
  if (!found) {
    throw new ForgeErrorImpl('NOT_FOUND', 'The pinned OpenCode binary was not found in Forge dependencies.')
  }
  return found
}

/**
 * Starts and owns a dedicated OpenCode server. Forge never attaches to a
 * server it did not spawn: there is no port probing and no reuse.
 *
 * The password is generated per launch, lives only in this process's memory
 * and the child's environment, and is never logged or placed on a command
 * line. This is application-level access control, not OS sandboxing: a
 * process running as the same user can still inspect the child.
 */
export class OpencodeServerSupervisor {
  private child: ChildProcess | null = null
  private server: OwnedServer | null = null
  private starting: Promise<OwnedServer> | null = null

  constructor(private readonly options: ServerSupervisorOptions) {}

  current(): OwnedServer | null {
    return this.server
  }

  async ensureStarted(): Promise<OwnedServer> {
    if (this.server) return this.server
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null
      })
    }
    return this.starting
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    this.server = null
    if (!child || child.pid === undefined) return
    await killTree(child)
  }

  /** Best-effort synchronous termination for the bounded shutdown timeout path. */
  forceStop(): void {
    const child = this.child
    this.child = null
    this.server = null
    if (!child || child.pid === undefined) return
    killTreeNow(child)
  }

  private async start(): Promise<OwnedServer> {
    const root = this.options.rootDirectory
    const cwd = path.join(root, 'server-cwd')
    for (const dir of ['config', 'data', 'cache', 'state']) {
      fs.mkdirSync(path.join(root, 'xdg', dir), { recursive: true })
    }
    fs.mkdirSync(cwd, { recursive: true })

    const password = randomBytes(32).toString('base64url')
    const env = inheritedServerEnvironment(process.env)
    Object.assign(env, {
      XDG_CONFIG_HOME: path.join(root, 'xdg', 'config'),
      XDG_DATA_HOME: path.join(root, 'xdg', 'data'),
      XDG_CACHE_HOME: path.join(root, 'xdg', 'cache'),
      XDG_STATE_HOME: path.join(root, 'xdg', 'state'),
      OPENCODE_SERVER_USERNAME: SERVER_USERNAME,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(this.options.buildConfig()),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    })

    const binary = this.options.binaryPath ?? resolveOpencodeBinary()
    const child: ChildProcess = spawn(binary, ['serve', '--hostname=127.0.0.1', '--port=0'], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child

    let url: string
    try {
      url = await this.waitForListening(child)
    } catch (error) {
      await this.failStart(child)
      throw error
    }

    const endpoint: OpencodeEndpoint = { url, username: SERVER_USERNAME, password }
    const client = new OpencodeClient(endpoint)
    try {
      await this.verify(client, endpoint)
    } catch (error) {
      await this.failStart(child)
      throw error
    }

    child.once('exit', (code) => {
      if (this.child !== child) return
      this.child = null
      this.server = null
      this.options.onExit?.(code)
    })

    this.server = { endpoint, client, pid: child.pid ?? -1 }
    return this.server
  }

  /** Fail closed unless the server is ours, authenticated, and the pinned version. */
  private async verify(client: OpencodeClient, endpoint: OpencodeEndpoint): Promise<void> {
    const anonymous = await client.healthStatusWithoutCredentials()
    if (anonymous !== 401) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'OpenCode server accepted an unauthenticated request; refusing to use it.')
    }
    // A server that accepts any credential is not one holding our per-launch password.
    const impostor = new OpencodeClient({ ...endpoint, password: randomBytes(32).toString('base64url') })
    if ((await impostor.healthStatus()) !== 401) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'OpenCode server accepted a wrong password; refusing to use it.')
    }
    const health = await client.health()
    if (!health.healthy) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'OpenCode server rejected Forge credentials or is unhealthy.')
    }
    const expected = this.options.expectedVersion ?? PINNED_OPENCODE_VERSION
    if (health.version !== expected) {
      throw new ForgeErrorImpl(
        'PERMISSION_DENIED',
        `OpenCode version ${health.version ?? 'unknown'} does not match the pinned version ${expected}.`
      )
    }
  }

  private waitForListening(child: ChildProcess): Promise<string> {
    const timeoutMs = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    return new Promise<string>((resolve, reject) => {
      let output = ''
      let settled = false
      const finish = (error: Error | null, url?: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.stdout?.off('data', onData)
        child.stderr?.off('data', onData)
        // Keep draining so a chatty child can never block on a full pipe.
        child.stdout?.resume()
        child.stderr?.resume()
        if (error) reject(error)
        else resolve(url!)
      }
      const onData = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-8_192)
        const match = output.match(/opencode server listening on\s+(http:\/\/127\.0\.0\.1:\d+)/)
        if (match) finish(null, match[1])
      }
      const timer = setTimeout(
        () => finish(new ForgeErrorImpl('TIMEOUT', 'OpenCode server did not start in time.')),
        timeoutMs
      )
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.once('error', () => finish(new ForgeErrorImpl('PROVIDER_ERROR', 'OpenCode server could not be launched.')))
      child.once('exit', (code) =>
        finish(new ForgeErrorImpl('PROVIDER_ERROR', `OpenCode server exited during startup (code ${code ?? 'null'}).`))
      )
    })
  }

  private async failStart(child: ChildProcess): Promise<void> {
    if (this.child === child) this.child = null
    this.server = null
    await killTree(child)
  }
}

function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs)
    timer.unref?.()
    child.once('close', done)
    function done(): void {
      clearTimeout(timer)
      child.removeListener('close', done)
      resolve()
    }
  })
}

function killWindowsProcessTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (success: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(success)
    }
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    })
    timer = setTimeout(() => {
      killer.kill('SIGKILL')
      finish(false)
    }, TASKKILL_TIMEOUT_MS)
    timer.unref?.()
    killer.once('error', () => finish(false))
    killer.once('close', (code) => finish(code === 0))
  })
}

async function killTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const treeStopped = await killWindowsProcessTree(child.pid)
    if (treeStopped) await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
  }
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL') } catch { /* The process may already have exited. */ }
    await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
  }
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL') } catch { /* The process may already have exited. */ }
    await waitForChildClose(child, CHILD_EXIT_TIMEOUT_MS)
  }
}

function killTreeNow(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      if (result.status === 0) return
    }
    child.kill('SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch { /* The process is already gone. */ }
  }
}
