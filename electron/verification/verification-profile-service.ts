import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  VerificationCommandListSchema,
  type VerificationCommand,
  type VerificationCommandProposal,
  type VerificationProfile,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import type { ApprovalService } from '../security/approval-service'
import type { CommandPolicy } from '../security/command-policy'
import { redactCredentialText } from '../security/credential-redaction'
import { formatCommand } from '../security/approval-service'

/** The only actor allowed to decide verification-profile and merge approvals (renderer IPC on behalf of the human). */
export const USER_ACTOR = 'user'

const SHELLS = new Set(['cmd', 'command', 'powershell', 'pwsh', 'sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'dash'])
const SHELL_METACHARACTERS = /[&|;<>`$(){}[\]*?"'\r\n\0]/u
const PACKAGE_MANAGERS = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx'])
/** Package-manager verbs that publish, change registry state or authenticate. */
const PUBLISH_COMMANDS = new Set([
  'publish',
  'unpublish',
  'deprecate',
  'dist-tag',
  'dist-tags',
  'owner',
  'access',
  'token',
  'login',
  'logout',
  'adduser',
  'add-user',
  'whoami',
  'team',
  'org',
  'hook',
  'star',
  'unstar',
  'version',
])

/** Package-manager verbs that run an arbitrary package/binary (R5 residual): refused in profiles. */
const EXEC_VERBS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(['exec', 'x']),
  pnpm: new Set(['dlx', 'exec']),
  yarn: new Set(['dlx', 'exec']),
  bun: new Set(['x']),
}

const UNAMBIGUOUS_PUBLISH_COMMANDS = new Set(['publish', 'unpublish', 'deprecate', 'dist-tag', 'dist-tags', 'login', 'logout', 'adduser', 'add-user'])

/**
 * NOTE (R5): this is an application-level policy on the approved command
 * list, not a sandbox. Approved test code can still spawn processes and use
 * the network; the user's approval of the profile is the control for that.
 */

export function assertUserActor(actor: string, action: string): void {
  if (actor !== USER_ACTOR) {
    throw new ForgeErrorImpl('PERMISSION_DENIED', `Only the user can ${action}.`, { actor })
  }
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = stable((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

export function stableHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(payload)), 'utf8').digest('hex')
}

/** sha256 over the exact ordered command list (+ project); any edit changes it. */
export function hashVerificationCommands(projectId: string, commands: readonly VerificationCommand[]): string {
  return stableHash({
    kind: 'verification_profile',
    projectId,
    commands: commands.map((command) => ({
      name: command.name,
      executable: command.executable,
      args: [...command.args],
      timeoutMs: command.timeoutMs,
    })),
  })
}

/**
 * For every package manager in the invocation (`npm`, or `npx npm ...`), its
 * verb is the next non-option token; publish / registry / auth verbs and
 * running `git` through it are refused. Returns "<pm> <verb>" or null.
 */
export function forbiddenPackageManagerUse(executableName: string, args: readonly string[]): string | null {
  const tokens = [executableName, ...args].map((token) => token.toLowerCase())
  for (let index = 0; index < tokens.length; index += 1) {
    if (!PACKAGE_MANAGERS.has(tokens[index])) continue
    // Arbitrary-package runners other than `npx`/`pnpx <tool>` are refused outright.
    if (tokens[index] === 'bunx') return 'bunx'
    const rest = tokens.slice(index + 1)
    const execVerb = rest.find((token) => !token.startsWith('-'))
    if (execVerb && EXEC_VERBS[tokens[index]]?.has(execVerb)) return `${tokens[index]} ${execVerb}`
    // Unambiguous verbs are refused wherever they appear (option values such as `--filter x` cannot hide them).
    const anywhere = rest.find((token) => UNAMBIGUOUS_PUBLISH_COMMANDS.has(token))
    if (anywhere) return `${tokens[index]} ${anywhere}`
    const verb = rest.find((token) => !token.startsWith('-'))
    if (verb && (PUBLISH_COMMANDS.has(verb) || verb === 'git')) return `${tokens[index]} ${verb}`
  }
  return null
}

function validateCommands(commands: unknown): VerificationCommand[] {
  const parsed = VerificationCommandListSchema.safeParse(commands)
  if (!parsed.success) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Invalid verification command list.', { issues: parsed.error.issues.slice(0, 5) })
  }
  for (const command of parsed.data) {
    if (SHELL_METACHARACTERS.test(command.executable)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Shell metacharacters are not allowed in a verification executable.', { executable: command.executable })
    }
    const bare = !command.executable.includes('/') && !command.executable.includes('\\')
    if (!bare && !path.isAbsolute(command.executable)) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'A verification executable must be a basename or an absolute path.', { executable: command.executable })
    }
    const name = path.basename(command.executable.replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|com)$/u, '')
    if (SHELLS.has(name)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Shell executables cannot be verification commands.', { executable: command.executable })
    }
    // R5: Forge never pushes. git (push/fetch/remote/submodule/archive --remote...) is not a verification tool.
    if (name === 'git') {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'git cannot be a verification command (Forge never contacts remotes).', { executable: command.executable })
    }
    const forbidden = forbiddenPackageManagerUse(name, command.args)
    if (forbidden) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', `"${forbidden}" cannot be a verification command (publishing / registry / remote operations are never verification).`, {
        executable: command.executable,
      })
    }
  }
  return parsed.data
}

export interface VerificationProfileServiceOptions {
  commandPolicy: Pick<CommandPolicy, 'resolveExecutable'>
  database: ForgeDatabase
  repositories: Pick<Repositories, 'verification' | 'approvals' | 'projects' | 'workflows'>
  approvals: ApprovalService
}

/**
 * Per-project, user-approved verification command lists. The approval is an
 * ApprovalService decision bound to hashVerificationCommands(); an edited
 * list is a new version with a new hash and requires a new approval. A
 * proposal from the detector is never approved automatically.
 */
export class VerificationProfileService {
  constructor(private readonly options: VerificationProfileServiceOptions) {}

  private get repo() {
    return this.options.repositories.verification
  }

  /**
   * Creates a new profile version + a pending `config_change` approval bound
   * to the command-list hash. `workflowId` anchors the approval record (the
   * approvals table is workflow-scoped); it must belong to the project.
   */
  requestApproval(input: { projectId: string; workflowId: string; commands: VerificationCommand[]; requestedBy: string }): VerificationProfile {
    const project = this.options.repositories.projects.getById(input.projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: input.projectId })
    const workflow = this.options.repositories.workflows.getById(input.workflowId)
    if (!workflow || workflow.projectId !== project.id) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'The anchoring workflow must belong to the project.', { workflowId: input.workflowId })
    }
    const commands = validateCommands(input.commands)
    this.checkExecutables(commands, project.path)
    const hash = hashVerificationCommands(project.id, commands)
    return this.options.database.transaction(() => {
      const version = this.repo.latestProfileVersion(project.id) + 1
      const approval = this.options.repositories.approvals.create({
        workflowId: workflow.id,
        actionType: 'config_change',
        requestedAction: `Approve verification profile v${version} for project "${project.name}"`,
        reason: 'Verification commands run in task and integration worktrees; they must be reviewed by the user.',
        proposedCommand: commands.map((command) => `${redactCredentialText(command.name)}: ${formatCommand({ executable: command.executable, args: command.args, cwd: '.' })} (timeout ${command.timeoutMs}ms)`).join('\n'),
        impact: `Runs ${commands.length} command(s), in order, in every task and integration worktree of ${project.path}.`,
        actionPayloadHash: hash,
        requestedBy: input.requestedBy,
        // A verification profile is a standing approval: it stays valid until superseded or rejected.
        expiresAt: null,
      })
      return this.repo.insertProfile({ projectId: project.id, version, commands, commandsHash: hash, approvalId: approval.id, requestedBy: input.requestedBy })
    })
  }

  /** User decision. Only actor 'user' may approve; an agent never can. */
  approve(profileId: string, actor: string, note?: string): VerificationProfile {
    assertUserActor(actor, 'approve a verification profile')
    const profile = this.requireProfile(profileId)
    if (profile.status !== 'pending_approval') {
      throw new ForgeErrorImpl('CONFLICT', `Verification profile is "${profile.status}".`, { profileId })
    }
    const expected = hashVerificationCommands(profile.projectId, profile.commands)
    if (expected !== profile.commandsHash) {
      throw new ForgeErrorImpl('CONFLICT', 'Verification profile content does not match its approved hash.', { profileId })
    }
    // Pending profiles can outlive a tool installation or a Forge upgrade.
    const project = this.options.repositories.projects.getById(profile.projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project not found.', { projectId: profile.projectId })
    this.checkExecutables(validateCommands(profile.commands), project.path)
    // R10: the shared approval decision and the profile row change in ONE transaction;
    // approval:completed reaches listeners only after it commits.
    return this.options.approvals.withDeferredEvents(() => this.options.database.transaction(() => {
      const decided = this.options.approvals.decide(profile.approvalId, 'approved', USER_ACTOR, note ?? null, expected)
      if (!decided || decided.status !== 'approved') {
        throw new ForgeErrorImpl('CONFLICT', 'The verification profile approval could not be recorded.', { profileId, status: decided?.status })
      }
      const approved = this.repo.decideProfile(profileId, 'pending_approval', 'approved', USER_ACTOR)
      if (!approved) throw new ForgeErrorImpl('CONFLICT', 'Verification profile changed concurrently.', { profileId })
      this.repo.supersedeOtherProfiles(profile.projectId, profileId)
      return approved
    }))
  }

  reject(profileId: string, actor: string, note?: string): VerificationProfile {
    assertUserActor(actor, 'reject a verification profile')
    const profile = this.requireProfile(profileId)
    return this.options.approvals.withDeferredEvents(() =>
      this.options.database.transaction(() => {
        const rejected = this.repo.decideProfile(profileId, 'pending_approval', 'rejected', USER_ACTOR)
        if (!rejected) throw new ForgeErrorImpl('CONFLICT', `Verification profile is "${profile.status}".`, { profileId })
        this.options.approvals.decide(profile.approvalId, 'rejected', USER_ACTOR, note ?? null, profile.commandsHash)
        return rejected
      })
    )
  }

  /**
   * The approved profile of a project, re-validated on every read: stored
   * commands must still hash to the approved hash and the approval must still
   * be an `approved` user decision for exactly that hash. Otherwise null
   * (fail closed: nothing runs, nothing passes).
   */
  getApproved(projectId: string): VerificationProfile | null {
    const profile = this.repo.approvedProfile(projectId)
    if (!profile) return null
    const hash = hashVerificationCommands(projectId, profile.commands)
    if (hash !== profile.commandsHash) return null
    if (!this.options.approvals.isApproved(profile.approvalId, hash, 'config_change')) return null
    const approval = this.options.repositories.approvals.getById(profile.approvalId)
    if (!approval || approval.decidedBy !== USER_ACTOR) return null
    return profile
  }

  private checkExecutables(commands: VerificationCommand[], projectPath: string): void {
    for (const command of commands) {
      this.options.commandPolicy.resolveExecutable(command.executable, [projectPath])
    }
  }

  private requireProfile(profileId: string): VerificationProfile {
    const profile = this.repo.getProfile(profileId)
    if (!profile) throw new ForgeErrorImpl('NOT_FOUND', 'Verification profile not found.', { profileId })
    return profile
  }
}

// ---------------------------------------------------------------------------
// Detector (proposal only)
// ---------------------------------------------------------------------------

const DIRECT_TOOLS = new Set(['vitest', 'tsc', 'eslint', 'vite', 'jest', 'mocha', 'prettier'])
const SCRIPT_ORDER: Array<{ names: string[]; timeoutMs: number }> = [
  { names: ['test', 'test:unit', 'vitest'], timeoutMs: 15 * 60_000 },
  { names: ['typecheck', 'type-check', 'tsc', 'check-types'], timeoutMs: 10 * 60_000 },
  { names: ['lint', 'eslint'], timeoutMs: 10 * 60_000 },
  { names: ['build'], timeoutMs: 15 * 60_000 },
]
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024

/**
 * Proposes verification commands from package.json scripts. A script that is
 * a plain invocation of a known tool is proposed as `npx <tool> ...` (no
 * shell); anything else as `npm run <script>` with an explicit note that npm
 * runs the script through a shell. The result is ONLY a proposal: it must be
 * submitted with requestApproval and approved by the user before anything runs.
 */
export function detectVerificationCommands(projectPath: string): VerificationCommandProposal[] {
  const file = path.join(projectPath, 'package.json')
  let scripts: Record<string, unknown>
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_PACKAGE_JSON_BYTES) return []
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { scripts?: unknown }
    scripts = parsed.scripts && typeof parsed.scripts === 'object' ? (parsed.scripts as Record<string, unknown>) : {}
  } catch {
    return []
  }
  const proposals: VerificationCommandProposal[] = []
  for (const group of SCRIPT_ORDER) {
    const name = group.names.find((candidate) => typeof scripts[candidate] === 'string')
    if (!name) continue
    const script = String(scripts[name]).trim()
    const tokens = script.split(/\s+/)
    const direct = DIRECT_TOOLS.has(tokens[0]) && !SHELL_METACHARACTERS.test(script) && tokens.length <= 32
    proposals.push(
      direct
        ? {
            command: { name, executable: 'npx', args: tokens, timeoutMs: group.timeoutMs },
            source: `package.json scripts.${name}`,
            reason: `Direct tool invocation of "${script}" (no shell).`,
          }
        : {
            command: { name, executable: 'npm', args: ['run', name], timeoutMs: group.timeoutMs },
            source: `package.json scripts.${name}`,
            reason: `npm runs the script "${script.slice(0, 200)}" through a shell; review it before approving.`,
          }
    )
  }
  return proposals
}
