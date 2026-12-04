import fs from 'node:fs'
import path from 'node:path'
import {
  StructuredCommandSchema,
  type Agent,
  type Approval,
  type StructuredCommand,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { PathGuard, PathGuardError } from './path-guard'
import { ApprovalService } from './approval-service'
import { DEFAULT_TOOL_PERMISSIONS, ToolRegistry } from './tool-permissions'

const DEFAULT_ALLOWED_EXECUTABLES = [
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'git',
  'jest',
  'vitest',
  'mocha',
  'jasmine',
  'tsc',
  'ts-node',
  'pytest',
  'python',
  'python3',
  'cargo',
  'go',
  'dotnet',
  'make',
]

const SHELL_EXECUTABLES = new Set([
  'cmd',
  'command',
  'powershell',
  'pwsh',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'dash',
])

const SHELL_METACHARACTERS = /[&|;<>`$(){}[\]*?"'\r\n\0]/u

function executableBasename(value: string): string {
  return path.basename(value.replace(/\\/g, '/'))
}

function normalizeExecutableName(name: string): string {
  return name.toLowerCase().replace(/\.(exe|cmd|bat|js|cjs|mjs)$/u, '')
}

function looksLikePath(value: string, cwd: string): boolean {
  if (!value || value.startsWith('-')) return false
  if (path.isAbsolute(value)) return true
  if (value.includes('/') || value.includes('\\')) return true
  return /\.[A-Za-z0-9]{1,8}$/u.test(value) && fs.existsSync(path.resolve(cwd, value))
}

/**
 * Authorizes structured commands. It does not define its own permission model:
 * role permissions come from ToolRegistry, paths from PathGuard and sensitive
 * actions from ApprovalService.
 */
export class CommandPolicy {
  private readonly tools: ToolRegistry
  private readonly allowedExecutables: Set<string>

  constructor(
    private readonly approvals: ApprovalService,
    tools?: ToolRegistry,
    allowedExecutables?: string[]
  ) {
    this.tools = tools ?? new ToolRegistry()
    const names = allowedExecutables ?? DEFAULT_ALLOWED_EXECUTABLES
    this.allowedExecutables = new Set(names.map((name) => normalizeExecutableName(executableBasename(name))))
  }

  authorize(
    agent: Agent,
    command: StructuredCommand,
    options: { tool: 'execute_command' | 'run_tests'; approvalId?: string; worktreeId?: string }
  ): { cwd: string; command: StructuredCommand; hash: string; approval?: Approval } {
    // Role-level permission is always enforced by the shared tool registry.
    this.tools.assertAllowed(agent, options.tool)

    const validated = this.validateCommand(command)
    const resolvedExecutable = this.resolveExecutable(validated.executable, agent.filesystemPermissions.roots)

    const requestedWorktreeId = options.worktreeId ?? agent.worktreeId ?? null
    const worktree = options.worktreeId
      ? this.approvals.repositories?.worktrees?.getById?.(options.worktreeId)
      : null
    if (options.worktreeId && !worktree) {
      throw new ForgeErrorImpl('NOT_FOUND', `Worktree "${options.worktreeId}" is not registered.`, {
        worktreeId: options.worktreeId,
      })
    }
    if (agent.worktreeId && requestedWorktreeId !== agent.worktreeId) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Worktree is not assigned to this agent.', {
        agentId: agent.id,
        worktreeId: options.worktreeId,
        assignedWorktreeId: agent.worktreeId,
      })
    }

    const root = agent.filesystemPermissions.roots[0] ?? agent.workingDirectory
    let cwd = this.resolvePath(root, validated.cwd, agent, options.tool)
    if (worktree) {
      if (worktree.workflowId !== agent.workflowId || (worktree.agentId && worktree.agentId !== agent.id)) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Worktree is not owned by this agent and workflow.', {
          agentId: agent.id,
          workflowId: agent.workflowId,
          worktreeId: worktree.id,
          worktreeWorkflowId: worktree.workflowId,
          worktreeAgentId: worktree.agentId,
        })
      }
      if (!agent.filesystemPermissions.roots.some((allowedRoot) => this.pathWithin(allowedRoot, worktree.path))) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Worktree is outside the agent filesystem roots.', {
          agentId: agent.id,
          worktreeId: worktree.id,
          path: worktree.path,
        })
      }
      cwd = this.resolvePath(worktree.path, validated.cwd, agent, options.tool)
    }

    this.validateArguments(validated.args, cwd, agent, options.tool)

    const authorizedCommand: StructuredCommand = { ...validated, executable: resolvedExecutable, cwd }
    const scope = {
      workflowId: agent.workflowId,
      taskId: agent.assignedTaskId,
      agentId: agent.id,
      worktreeId: requestedWorktreeId,
      tool: options.tool,
    }
    const hash = this.approvals.hashCommand(authorizedCommand, scope)
    let approval: Approval | undefined
    if (DEFAULT_TOOL_PERMISSIONS[options.tool] === 'sensitive') {
      if (this.approvals.isApproved(options.approvalId, hash)) {
        approval = this.approvals.repositories?.approvals?.getById?.(options.approvalId!) ?? undefined
      } else {
        const pending = this.approvals.requestForCommand({
          workflowId: agent.workflowId,
          taskId: agent.assignedTaskId,
          agentId: agent.id,
          command: authorizedCommand,
          scope,
          reason: `The "${options.tool}" tool requires approval for the reviewed command.`,
          requestedBy: agent.id,
        })
        throw new ForgeErrorImpl('APPROVAL_REQUIRED', `Command execution via "${options.tool}" requires approval.`, {
          approvalId: pending.id,
          hash,
          tool: options.tool,
          agentId: agent.id,
        })
      }
    }

    return { cwd, command: authorizedCommand, hash, ...(approval ? { approval } : {}) }
  }

  private validateCommand(command: StructuredCommand): StructuredCommand {
    try {
      return StructuredCommandSchema.parse(command)
    } catch (error) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Invalid structured command.', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  resolveExecutable(executable: string, writableRoots: readonly string[]): string {
    if (SHELL_METACHARACTERS.test(executable)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Shell metacharacters are not allowed in the executable.', {
        executable,
      })
    }

    const bare = !executable.includes('/') && !executable.includes('\\')
    const absolute = path.isAbsolute(executable)
    if (!bare && !absolute) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Executable must be a basename or an absolute path.', {
        executable,
      })
    }

    const name = executableBasename(executable)
    const normalized = normalizeExecutableName(name)
    if (SHELL_EXECUTABLES.has(normalized)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Shell executables are not allowed.', { executable })
    }
    // Resolve bare names here instead of letting spawn() consult PATH later.
    // Otherwise an agent-writable node_modules/.bin shim could replace the
    // executable after approval while the hash still names only "node".
    const candidate = bare ? this.findOnPath(executable) : path.resolve(executable)
    let realExecutable: string
    try {
      realExecutable = fs.realpathSync.native(candidate)
    } catch (error) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Executable does not exist.', {
        executable,
        cause: error instanceof Error ? error.message : String(error),
      })
    }

    const realName = executableBasename(realExecutable)
    const realNormalized = normalizeExecutableName(realName)
    const runtimeName = normalizeExecutableName(executableBasename(process.execPath))
    const runtimeAllowed = this.allowedExecutables.has(runtimeName) && this.isRuntimeExecutable(realExecutable)
    if (SHELL_EXECUTABLES.has(realNormalized)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Shell executables are not allowed.', { executable })
    }
    if (
      !this.allowedExecutables.has(normalized) &&
      !this.allowedExecutables.has(realNormalized) &&
      !runtimeAllowed
    ) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', `Executable "${executable}" is not allowed.`, { executable })
    }
    if (writableRoots.some((root) => this.pathWithin(root, realExecutable))) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Executable is inside an agent-writable root.', {
        executable,
        realExecutable,
      })
    }
    if (!this.isRuntimeExecutable(realExecutable) && !this.isOnTrustedPath(realExecutable, realName)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Executable is outside trusted system paths.', {
        executable,
        realExecutable,
      })
    }
    return realExecutable
  }

  private findOnPath(executable: string): string {
    const directories = (process.env.PATH ?? '').split(path.delimiter).filter((entry) => entry.length > 0)
    for (const directory of directories) {
      for (const extension of this.executableExtensions()) {
        const candidate = path.resolve(directory, `${executable}${extension}`)
        try {
          if (fs.statSync(candidate).isFile()) return candidate
        } catch {
          // PATH entries can be absent or inaccessible.
        }
      }
    }
    throw new ForgeErrorImpl('NOT_FOUND', 'Executable "' + executable + '" was not found on PATH.', { executable })
  }

  private executableExtensions(): string[] {
    if (process.platform !== 'win32') return ['']
    const configured = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((entry) => entry.length > 0)
    return [...new Set(['', ...configured.map((entry) => (entry.startsWith('.') ? entry : `.${entry}`))])]
  }

  private pathsEqual(left: string, right: string): boolean {
    const a = path.resolve(left)
    const b = path.resolve(right)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  }

  private isRuntimeExecutable(executable: string): boolean {
    try {
      return this.pathsEqual(fs.realpathSync.native(path.resolve(executable)), fs.realpathSync.native(process.execPath))
    } catch {
      return this.pathsEqual(path.resolve(executable), path.resolve(process.execPath))
    }
  }

  private isOnTrustedPath(realExecutable: string, basename: string): boolean {
    const directories = (process.env.PATH ?? '').split(path.delimiter).filter((entry) => entry.length > 0)
    const extensions = this.executableExtensions()
    for (const directory of directories) {
      for (const extension of extensions) {
        try {
          const candidate = path.join(directory, `${basename}${extension}`)
          if (this.pathsEqual(fs.realpathSync.native(candidate), realExecutable)) return true
        } catch {
          // PATH entries can be absent or inaccessible.
        }
      }
    }
    return false
  }

  private pathWithin(root: string, target: string): boolean {
    try {
      return new PathGuard(root).contains(target)
    } catch {
      return false
    }
  }

  private validateArguments(args: string[], cwd: string, agent: Agent, tool: string): void {
    const guard = new PathGuard(cwd)
    for (const arg of args) {
      const candidates = arg.startsWith('-') && arg.includes('=') ? [arg.slice(arg.indexOf('=') + 1)] : [arg]
      for (const candidate of candidates) {
        if (!candidate || !looksLikePath(candidate, cwd)) continue
        if (path.isAbsolute(candidate) && !guard.contains(candidate)) {
          throw new ForgeErrorImpl('PERMISSION_DENIED', 'Absolute argument path is outside the working directory.', {
            agentId: agent.id,
            tool,
            path: candidate,
            cwd,
          })
        }
        try {
          guard.resolve(path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate))
        } catch (error) {
          throw this.pathDenied(error, agent, tool, candidate)
        }
      }
    }
  }

  private resolvePath(root: string, target: string, agent: Agent, tool: string): string {
    try {
      const absoluteTarget = path.isAbsolute(target) ? target : path.resolve(root, target)
      const resolved = new PathGuard(root).resolve(absoluteTarget)
      if (!fs.statSync(resolved).isDirectory()) {
        throw new ForgeErrorImpl('PERMISSION_DENIED', 'Working directory is not a directory.', {
          agentId: agent.id,
          tool,
          path: target,
        })
      }
      return resolved
    } catch (error) {
      if (error instanceof ForgeErrorImpl) throw error
      throw this.pathDenied(error, agent, tool, target)
    }
  }

  private pathDenied(error: unknown, agent: Agent, tool: string, target: string): ForgeErrorImpl {
    const details = error instanceof PathGuardError ? error.details : {}
    return new ForgeErrorImpl('PERMISSION_DENIED', error instanceof Error ? error.message : 'Path is not authorized.', {
      agentId: agent.id,
      tool,
      path: target,
      root: details.root,
    })
  }
}
