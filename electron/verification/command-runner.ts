import fs from 'node:fs'
import path from 'node:path'
import type { Agent, StructuredCommand, VerificationCommand, VerificationProfile } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { LocalExecutionService } from '../execution/local-execution-service'
import type { Repositories } from '../persistence/repositories'
import type { ApprovalService } from '../security/approval-service'
import { FORGE_VERIFIER_AGENT, formatCommand } from '../security/approval-service'
import { redactCredentialText } from '../security/credential-redaction'
import { samePath } from './git'

/**
 * Runs the commands of an APPROVED verification profile in a worktree.
 *
 * Commands execute ONLY through LocalExecutionService, which authorizes every
 * command with CommandPolicy (executable allow-list + realpath resolution, no
 * shells, cwd/argument containment, `run_tests` approval). A dedicated
 * `verifier` agent record is created per run: its only tool is `run_tests` and
 * its only filesystem root is the worktree being verified (no write ownership).
 *
 * `run_tests` is a sensitive tool, so CommandPolicy demands a per-execution
 * approval bound to the exact resolved command + scope hash. The user's
 * approval of the profile (bound to the command-list hash) is the human
 * decision; this runner derives the per-execution approval from it ONLY after
 * proving, by recomputing the hash CommandPolicy produced, that the pending
 * request is exactly an approved profile command (same args, same executable
 * name, cwd = the worktree, this verifier agent). The derived decision is
 * recorded with decidedBy `verification-profile:<id>@v<version>` and is
 * consumed by LocalExecutionService (single use).
 */

export const VERIFIER_ROLE = FORGE_VERIFIER_AGENT.role

/** requestedBy of verifier command approvals (the wiring skips the approval dialog for this prefix). */
export function verifierLabel(profile: Pick<VerificationProfile, 'id' | 'version'>): string {
  return `verifier:${profile.id}@v${profile.version}`
}
const OUTPUT_TAIL_CHARS = 4_000

export interface CommandRunResult {
  command: VerificationCommand
  display: string
  status: 'passed' | 'failed' | 'error'
  exitCode: number | null
  durationMs: number
  executionId: string | null
  outputArtifactId: string | null
  outputTail: string
  error: string | null
}

export interface CommandRunnerOptions {
  repositories: Pick<Repositories, 'agents' | 'approvals' | 'executions' | 'artifacts'>
  approvals: ApprovalService
  execution: Pick<LocalExecutionService, 'execute'>
}

function normalizeExecutableName(value: string): string {
  return path.basename(value.replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|com|js|cjs|mjs)$/u, '')
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text
}

export class VerificationCommandRunner {
  constructor(private readonly options: CommandRunnerOptions) {}

  /** Creates the per-run verifier agent (read-only, run_tests only, rooted at the worktree). */
  createVerifierAgent(input: { workflowId: string; taskId: string | null; worktreePath: string }): Agent {
    const root = fs.realpathSync.native(input.worktreePath)
    return this.options.repositories.agents.create({
      workflowId: input.workflowId,
      role: VERIFIER_ROLE,
      systemInstructions: 'Forge verification runner: executes the user-approved verification profile only.',
      modelConfig: { providerId: FORGE_VERIFIER_AGENT.providerId, modelId: FORGE_VERIFIER_AGENT.modelId },
      worktreeId: null,
      assignedTaskId: input.taskId,
      availableTools: ['run_tests'],
      filesystemPermissions: { roots: [root], writableOwnership: [] },
      workingDirectory: root,
    })
  }

  async runProfile(input: {
    profile: VerificationProfile
    workflowId: string
    taskId: string | null
    worktreePath: string
  }): Promise<CommandRunResult[]> {
    const agent = this.createVerifierAgent(input)
    // R9: this agent's run_tests approvals never prompt a human; they are decided below from the profile approval.
    const unregister = this.options.approvals.registerQuietRequester(agent.id, verifierLabel(input.profile))
    const results: CommandRunResult[] = []
    try {
      for (const command of input.profile.commands) {
        const result = await this.runOne(agent, input.profile, command)
        results.push(result)
        // A refusal has no command output to review. Stop before any later
        // command can run, so a corrected profile can be considered safely.
        if (result.status === 'error') break
      }
    } finally {
      unregister()
      this.options.repositories.agents.update(agent.id, { status: 'completed' })
    }
    return results
  }

  private async runOne(agent: Agent, profile: VerificationProfile, command: VerificationCommand): Promise<CommandRunResult> {
    const structured: StructuredCommand = { executable: command.executable, args: [...command.args], cwd: agent.workingDirectory }
    const display = formatCommand(structured)
    const started = Date.now()
    const request = {
      workflowId: agent.workflowId,
      taskId: agent.assignedTaskId,
      agentId: agent.id,
      worktreeId: null,
      kind: 'test' as const,
      tool: 'run_tests' as const,
      command: structured,
      timeoutMs: command.timeoutMs,
    }
    const base = { command, display, executionId: null, outputArtifactId: null, outputTail: '', error: null }

    let approvalId: string | undefined
    for (let round = 0; round < 2; round += 1) {
      try {
        const view = await this.options.execution.execute({ ...request, ...(approvalId ? { approvalId } : {}) })
        const record = this.options.repositories.executions.getById(view.id)
        return {
          ...base,
          status: view.exitCode === 0 ? 'passed' : 'failed',
          exitCode: view.exitCode,
          durationMs: Date.now() - started,
          executionId: view.id,
          outputArtifactId: record?.outputRef ?? null,
          outputTail: tail(`${view.stdout}\n${view.stderr}`.trim()),
        }
      } catch (error) {
        if (error instanceof ForgeErrorImpl && error.code === 'APPROVAL_REQUIRED' && round === 0) {
          const pendingId = typeof error.details?.approvalId === 'string' ? error.details.approvalId : null
          approvalId = this.delegate(agent, profile, command, pendingId)
          continue
        }
        return this.failureResult(base, error, started)
      }
    }
    return { ...base, status: 'error', exitCode: null, durationMs: Date.now() - started, error: 'approval could not be established' }
  }

  private failureResult(
    base: Omit<CommandRunResult, 'status' | 'exitCode' | 'durationMs'>,
    error: unknown,
    started: number
  ): CommandRunResult {
    const durationMs = Date.now() - started
    if (error instanceof ForgeErrorImpl) {
      const executionId = typeof error.details?.executionId === 'string' ? error.details.executionId : null
      const record = executionId ? this.options.repositories.executions.getById(executionId) : null
      const exitCode = typeof error.details?.exitCode === 'number' ? error.details.exitCode : record?.exitCode ?? null
      if (executionId) {
        // The command ran and did not exit 0 (or timed out / was cancelled): a real failure.
        return {
          ...base,
          status: 'failed',
          exitCode,
          durationMs,
          executionId,
          outputArtifactId: record?.outputRef ?? null,
          outputTail: this.readOutputTail(record?.outputRef ?? null),
          error: `${error.code}: ${error.message}`,
        }
      }
      // Refused before running (policy, approval, missing executable): never a pass.
      return { ...base, status: 'error', exitCode: null, durationMs, error: `${error.code}: ${error.message}` }
    }
    return { ...base, status: 'error', exitCode: null, durationMs, error: error instanceof Error ? error.message : String(error) }
  }

  private readOutputTail(artifactId: string | null): string {
    if (!artifactId) return ''
    try {
      const artifact = this.options.repositories.artifacts.getById(artifactId)
      if (!artifact) return ''
      const content = fs.readFileSync(artifact.filePath, 'utf8')
      return tail(redactCredentialText(content))
    } catch {
      return ''
    }
  }

  /**
   * Turns the pending per-execution approval CommandPolicy just created into
   * an approved one, but only if it is provably an approved profile command.
   */
  private delegate(agent: Agent, profile: VerificationProfile, command: VerificationCommand, pendingId: string | null): string {
    const deny = (reason: string): never => {
      throw new ForgeErrorImpl('PERMISSION_DENIED', `Refusing to derive a run_tests approval: ${reason}`, { pendingId, profileId: profile.id })
    }
    if (!pendingId) deny('no pending approval id')
    const pending = this.options.repositories.approvals.getById(pendingId!)
    if (!pending) return deny('pending approval not found')
    if (pending.status !== 'pending' || pending.actionType !== 'command_execution') deny('approval is not a pending command approval')
    if (pending.requestedBy !== verifierLabel(profile)) deny('approval was not requested as a quiet verifier request')
    if (pending.agentId !== agent.id || pending.workflowId !== agent.workflowId || (pending.taskId ?? null) !== (agent.assignedTaskId ?? null)) {
      deny('approval was not requested by this verifier agent')
    }
    const location = this.options.approvals.getQuietCommandLocation(agent.id, pending.id)
    if (!location) return deny('unrecognized approval payload')
    const { executable: resolvedExecutable, cwd: resolvedCwd } = location
    if (normalizeExecutableName(resolvedExecutable) !== normalizeExecutableName(command.executable)) {
      deny('resolved executable does not match the approved profile command')
    }
    if (!samePath(resolvedCwd, agent.workingDirectory)) deny('working directory is not the verified worktree')
    const authorized: StructuredCommand = { executable: resolvedExecutable, args: [...command.args], cwd: resolvedCwd }
    const hash = this.options.approvals.hashCommand(authorized, {
      workflowId: agent.workflowId,
      taskId: agent.assignedTaskId,
      agentId: agent.id,
      worktreeId: null,
      tool: 'run_tests',
    })
    if (hash !== pending.actionPayloadHash) deny('approval hash does not match the approved profile command')
    const decided = this.options.approvals.decide(
      pending.id,
      'approved',
      `verification-profile:${profile.id}@v${profile.version}`,
      `Derived from user-approved verification profile ${profile.id} (approval ${profile.approvalId}, hash ${profile.commandsHash}).`,
      hash
    )
    if (!decided || decided.status !== 'approved') deny('approval decision could not be recorded')
    return pending.id
  }
}
