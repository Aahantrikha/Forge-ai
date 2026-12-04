import { createHash } from 'node:crypto'
import type { Approval, ApprovalAction, ApprovalStatus, StructuredCommand } from '../../src/shared/domain'
import type { TypedEventBus } from '../coordination/event-bus'
import type { Repositories } from '../persistence/repositories'
import { redactCommandParts, redactCredentialText } from './credential-redaction'

const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000

/** Additive (task F, N3): identity markers of the per-run agents created by the verification runner. */
export const FORGE_VERIFIER_AGENT = Object.freeze({ role: 'verifier', providerId: 'forge', modelId: 'verification-runner' })

export interface ApprovalScope {
  workflowId?: string | null
  taskId?: string | null
  agentId?: string | null
  worktreeId?: string | null
  tool?: string | null
}

export interface CommandApprovalRequest {
  workflowId: string
  taskId?: string | null
  agentId?: string | null
  command: StructuredCommand
  reason?: string
  requestedBy?: string
  expiresAt?: number | null
  scope?: ApprovalScope
}

export interface WorktreeCleanupApprovalInput {
  worktreeId: string
  workflowId: string
  taskId?: string | null
  agentId?: string | null
  path: string
  branch: string
  head: string
  force: boolean
  hasChanges: boolean
  modified?: string[]
  untracked?: string[]
  conflicted?: string[]
  requestedBy?: string
  expiresAt?: number | null
}

function stableValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry)) as T
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = stableValue((value as Record<string, unknown>)[key])
    }
    return sorted as T
  }
  return value
}

function sha256(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(stableValue(payload)), 'utf8').digest('hex')
}

/**
 * Formats a structured command into a human-readable, shell-independent string.
 * The string is only used for display and audit records; execution never parses it.
 */
export function formatCommand(command: StructuredCommand): string {
  const safe = redactCommandParts(command.executable, command.args)
  const parts = [safe.executable, ...safe.args]
  return parts
    .map((part) => {
      const escaped = part.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      return /[\s"']/u.test(part) ? `"${escaped}"` : escaped
    })
    .join(' ')
}

function normalizeScope(scope: ApprovalScope | undefined): ApprovalScope {
  return {
    workflowId: scope?.workflowId ?? null,
    taskId: scope?.taskId ?? null,
    agentId: scope?.agentId ?? null,
    worktreeId: scope?.worktreeId ?? null,
    tool: scope?.tool ?? null,
  }
}

/**
 * Creates and decides exact-action approvals. Approvals are bound to a SHA-256 hash of the
 * reviewed command/cleanup payload plus its workflow, agent, task and worktree scope, so a
 * different operation or scope requires a fresh human decision.
 */
export class ApprovalService {
  private readonly quietRequesters = new Map<string, {
    label: string
    commands: Map<string, Pick<StructuredCommand, 'executable' | 'cwd'>>
  }>()

  constructor(
    readonly repositories: Repositories,
    private readonly events: TypedEventBus
  ) {}

  /**
   * Additive (task F, R9). Command approvals requested on behalf of `agentId`
   * are created with `requestedBy = label` and WITHOUT an `approval:required`
   * event, so no human dialog is shown. Only for Forge's own per-run verifier
   * agents, whose commands were already approved by the user as part of a
   * verification profile (the runner hash-checks and decides them). The label
   * must start with `verifier:`. Returns an unregister function.
   */
  registerQuietRequester(agentId: string, label: string): () => void {
    if (!agentId || !label.startsWith('verifier:') || !this.isForgeVerifier(agentId)) {
      throw new Error('Quiet approval requesters must be Forge verification-runner agents.')
    }
    const registration = { label, commands: new Map<string, Pick<StructuredCommand, 'executable' | 'cwd'>>() }
    this.quietRequesters.set(agentId, registration)
    return () => {
      if (this.quietRequesters.get(agentId) === registration) this.quietRequesters.delete(agentId)
    }
  }

  /** Exact, process-local resolver output for a currently registered verifier. */
  getQuietCommandLocation(agentId: string, approvalId: string): Pick<StructuredCommand, 'executable' | 'cwd'> | null {
    return this.quietRequesters.get(agentId)?.commands.get(approvalId) ?? null
  }

  /**
   * Additive (task F, N3). True only for an agent record created by the
   * verification runner: role `verifier`, tools exactly ['run_tests'], no
   * write ownership, and the runner's model marker.
   */
  private isForgeVerifier(agentId: string): boolean {
    const agent = this.repositories.agents?.getById?.(agentId)
    if (!agent) return false
    return (
      agent.role === FORGE_VERIFIER_AGENT.role &&
      agent.availableTools.length === 1 &&
      agent.availableTools[0] === 'run_tests' &&
      agent.filesystemPermissions.writableOwnership.length === 0 &&
      agent.modelConfig.providerId === FORGE_VERIFIER_AGENT.providerId &&
      agent.modelConfig.modelId === FORGE_VERIFIER_AGENT.modelId
    )
  }

  /**
   * Additive (task F, R12). Invalidates a pending or approved decision whose
   * bound state went stale (status `expired`) and emits `approval:completed`.
   * Returns null if the approval was not pending/approved.
   */
  invalidate(id: string, reason: string, by: string): Approval | null {
    const invalidated = this.repositories.approvals.invalidate(id, `${by}: ${reason}`.slice(0, 2_000))
    if (!invalidated) return null
    this.emit(invalidated, 'approval:completed', {
      approvalId: invalidated.id,
      actionType: invalidated.actionType,
      status: invalidated.status,
      hash: invalidated.actionPayloadHash,
      decidedBy: invalidated.decidedBy,
      decisionNote: invalidated.decisionNote,
      invalidatedBy: by,
      reason: reason.slice(0, 2_000),
    })
    return invalidated
  }

  hashCommand(command: StructuredCommand, scope?: ApprovalScope): string {
    return sha256({
      kind: 'command_execution',
      executable: command.executable,
      args: command.args,
      cwd: command.cwd,
      env: command.env ?? {},
      scope: normalizeScope(scope),
    })
  }

  hashWorktreeCleanup(input: Omit<WorktreeCleanupApprovalInput, 'requestedBy' | 'expiresAt'>): string {
    return sha256({
      kind: 'worktree_cleanup',
      worktreeId: input.worktreeId,
      workflowId: input.workflowId,
      taskId: input.taskId ?? null,
      agentId: input.agentId ?? null,
      path: input.path,
      branch: input.branch,
      head: input.head,
      force: input.force,
      hasChanges: input.hasChanges,
      modified: [...(input.modified ?? [])].sort(),
      untracked: [...(input.untracked ?? [])].sort(),
      conflicted: [...(input.conflicted ?? [])].sort(),
    })
  }

  requestForCommand(input: CommandApprovalRequest): Approval {
    const scope = normalizeScope(input.scope ?? {
      workflowId: input.workflowId,
      taskId: input.taskId,
      agentId: input.agentId,
    })
    const hash = this.hashCommand(input.command, scope)
    const proposedCommand = formatCommand(input.command)
    const registered = input.agentId ? this.quietRequesters.get(input.agentId) : undefined
    // Re-checked per request: a registered id whose record no longer looks like a verifier prompts normally.
    const quiet = registered && input.agentId && this.isForgeVerifier(input.agentId) ? registered : undefined
    const approval = this.repositories.approvals.create({
      workflowId: input.workflowId,
      taskId: input.taskId ?? null,
      agentId: input.agentId ?? null,
      actionType: 'command_execution',
      requestedAction: `Execute command: ${proposedCommand}`,
      reason: redactCredentialText(input.reason ?? 'Sensitive command execution requires explicit human approval.'),
      proposedCommand,
      impact: redactCredentialText(`Runs "${input.command.executable}" in ${input.command.cwd} with the agent's scoped permissions.`),
      actionPayloadHash: hash,
      requestedBy: quiet?.label ?? input.requestedBy ?? input.agentId ?? 'user',
      expiresAt: input.expiresAt ?? Date.now() + DEFAULT_APPROVAL_TTL_MS,
    })

    // Verifier requests are decided by the verification runner, never by a dialog.
    if (quiet) {
      quiet.commands.set(approval.id, { executable: input.command.executable, cwd: input.command.cwd })
      return approval
    }
    this.emit(approval, 'approval:required', {
      approvalId: approval.id,
      actionType: approval.actionType,
      status: approval.status,
      hash,
      proposedCommand,
      scope,
    })
    return approval
  }

  requestForWorktreeCleanup(input: WorktreeCleanupApprovalInput): Approval {
    const hash = this.hashWorktreeCleanup(input)
    const affectedFiles = [...(input.modified ?? []), ...(input.untracked ?? []), ...(input.conflicted ?? [])].map(redactCredentialText)
    const proposedCommand = redactCredentialText(`git worktree remove ${input.force ? '--force ' : ''}${input.path} && git branch ${input.force ? '-D' : '-d'} ${input.branch}`)
    const approval = this.repositories.approvals.create({
      workflowId: input.workflowId,
      taskId: input.taskId ?? null,
      agentId: input.agentId ?? null,
      actionType: 'worktree_cleanup',
      requestedAction: redactCredentialText(`Remove worktree: ${input.worktreeId} (${input.branch})`),
      reason: input.force
        ? 'Force cleanup will discard uncommitted or untracked work and delete an unmerged branch.'
        : 'Worktree cleanup requires explicit human approval.',
      affectedFiles,
      proposedCommand,
      impact: redactCredentialText(`Removes ${input.path}, deletes branch ${input.branch}, and discards ${affectedFiles.length} changed path(s).`),
      actionPayloadHash: hash,
      requestedBy: input.requestedBy ?? input.agentId ?? 'user',
      expiresAt: input.expiresAt ?? Date.now() + DEFAULT_APPROVAL_TTL_MS,
    })

    this.emit(approval, 'approval:required', {
      approvalId: approval.id,
      actionType: approval.actionType,
      status: approval.status,
      hash,
      proposedCommand,
      worktreeId: input.worktreeId,
      force: input.force,
    })
    return approval
  }

  private isUsable(approval: Approval | null, hash: string, actionType: ApprovalAction): boolean {
    if (!approval) return false
    if (approval.actionType !== actionType) return false
    if (approval.status !== 'approved') return false
    if (approval.actionPayloadHash !== hash) return false
    if (approval.expiresAt !== null && approval.expiresAt <= Date.now()) return false
    return true
  }

  isApproved(approvalId: string | undefined, hash: string, actionType: ApprovalAction = 'command_execution'): boolean {
    if (!approvalId) return false
    return this.isUsable(this.repositories.approvals.getById(approvalId), hash, actionType)
  }

  /** Atomically consumes an approved decision so it cannot be replayed. */
  consume(
    approvalId: string | undefined,
    hash: string,
    actionType: ApprovalAction = 'command_execution'
  ): Approval | null {
    if (!approvalId) return null
    if (!this.isUsable(this.repositories.approvals.getById(approvalId), hash, actionType)) return null
    const consumed = this.repositories.approvals.consume(approvalId, hash)
    return consumed?.status === 'consumed' ? consumed : null
  }

  decide(
    id: string,
    status: ApprovalStatus,
    decidedBy: string,
    note?: string | null,
    expectedHash?: string
  ): Approval | null {
    const current = this.repositories.approvals.getById(id)
    if (!current) return null
    if (current.expiresAt !== null && current.expiresAt <= Date.now()) return null
    if (status !== 'approved' && status !== 'rejected') return null
    if (expectedHash && current.actionPayloadHash !== expectedHash) return null

    const { approval, changed } = this.repositories.approvals.decideIfPending(
      id,
      status,
      decidedBy,
      note ?? null,
      current.actionPayloadHash
    )
    if (!approval) return null

    // Only the decision that actually won the compare-and-set is announced.
    if (changed) {
      this.emit(approval, 'approval:completed', {
        approvalId: approval.id,
        actionType: approval.actionType,
        status: approval.status,
        hash: approval.actionPayloadHash,
        decidedBy: approval.decidedBy,
        decisionNote: approval.decisionNote,
      })
    }
    return approval
  }

  /**
   * Withdraws a still-PENDING approval whose requester can no longer use it
   * (for example its task attempt ended). Only pending -> cancelled; an
   * approved / consumed / rejected decision is never changed, and a cancelled
   * approval is never usable (isUsable requires `approved`).
   */
  cancelPending(id: string, reason: string, cancelledBy = 'forge'): Approval | null {
    const current = this.repositories.approvals.getById(id)
    if (!current || current.status !== 'pending') return current
    const { approval, changed } = this.repositories.approvals.decideIfPending(
      id,
      'cancelled',
      cancelledBy,
      reason.slice(0, 500),
      current.actionPayloadHash
    )
    // A decision that raced in first is left untouched and not re-announced.
    if (changed && approval) {
      this.emit(approval, 'approval:completed', {
        approvalId: approval.id,
        actionType: approval.actionType,
        status: approval.status,
        hash: approval.actionPayloadHash,
        decidedBy: approval.decidedBy,
        decisionNote: approval.decisionNote,
      })
    }
    return approval
  }

  /** Pending listener dispatches while inside withDeferredEvents (null = dispatch immediately). */
  private deferredDispatches: Array<() => void> | null = null

  /**
   * Additive (task F, NIT). Runs `fn` (typically wrapping a DB transaction)
   * with approval events PERSISTED inside it but DISPATCHED to listeners only
   * after `fn` returns, i.e. after the caller's transaction committed. If `fn`
   * throws (rollback), nothing is dispatched. Nested calls join the outer one.
   */
  withDeferredEvents<T>(fn: () => T): T {
    if (this.deferredDispatches) return fn()
    const pending: Array<() => void> = []
    this.deferredDispatches = pending
    let result: T
    try {
      result = fn()
    } finally {
      this.deferredDispatches = null
    }
    for (const dispatch of pending) dispatch()
    return result
  }

  private emit(approval: Approval, type: 'approval:required' | 'approval:completed', payload: Record<string, unknown>): void {
    const draft = {
      workflowId: approval.workflowId,
      taskId: approval.taskId,
      agentId: approval.agentId,
      type,
      correlationId: approval.id,
      payload,
    }
    if (this.deferredDispatches) {
      const event = this.repositories.events.append(draft)
      this.deferredDispatches.push(() => this.events.dispatch(event))
      return
    }
    this.events.emit(draft)
  }
}
