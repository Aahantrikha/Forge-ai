import fs from 'node:fs'
import path from 'node:path'
import type { z } from 'zod'
import {
  MAX_DIFF_BYTES,
  MAX_LOG_PAGE,
  type ApprovalHistoryEntry,
  type ApproveVerificationProfileResult,
  type DefaultModelSetting,
  type DeliveryReportReadModel,
  type DiffReadModel,
  type ForgeEvent,
  type IntegrationReadModel,
  type IntegrationReintegrateResult,
  type IntegrationRun,
  type LogEntryView,
  type LogsReadModel,
  type MergeApproval,
  type MergeApproveResult,
  type MergeExecuteResult,
  type MergeProposalView,
  type MergeReadModel,
  type PlanTaskOwnership,
  type TaskDetailReadModel,
  type VerificationCommand,
  type VerificationEvidence,
  type VerificationProfile,
  type VerificationProfileReadModel,
  type VerificationProfileView,
  type VerificationRun,
  type Workflow,
  type WorkflowTaskView,
} from '../../src/shared/domain'
import {
  MAX_DISPLAYABLE_VERIFICATION_ARG_CHARS,
  MAX_DISPLAYABLE_VERIFICATION_ARGS,
  MAX_DISPLAYABLE_VERIFICATION_COMMANDS,
  MAX_DISPLAYABLE_VERIFICATION_LINE_CHARS,
  renderVerificationCommand,
} from '../../src/shared/domain/verification'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { IpcChannels, type IpcChannel } from '../../src/shared/ipc'
import { encodeIpcError } from '../../src/shared/ipc-errors'
import { renderMarkdown } from '../integration/delivery-report'
import { assertConfirmationFits, displayText, MAX_DETAIL_CHARS, type HumanConfirmation } from '../orchestration/human-confirmation'
import type { PipelineServices } from '../orchestration/workflow-services'
import type { Repositories } from '../persistence/repositories'
import { computeDiffFacts } from '../verification/diff-facts'
import { resolveCommit } from '../verification/git'
import { detectVerificationCommands, hashVerificationCommands } from '../verification/verification-profile-service'
import { scrubText, toPublicForgeError, type ErrorLogger } from './forge-errors'
import type { IpcMainLike } from './workflow-ipc'
import { IpcArgs, validateArgs } from './validation'

/**
 * Task W IPC: verification profiles, task detail / diff / logs / retry,
 * integration, merge approval + execution, approval history, the delivery
 * report and the default model.
 *
 * - Every handler validates a strict zod tuple (IpcArgs) first.
 * - Requests carry ids only. Paths, actors, branches, shas and bindings are
 *   NEVER taken from the renderer: main reads them from its own state / git.
 *   Every action is attributed to 'user' by main.
 * - Every decision that approves something (verification profile, merge,
 *   retry, re-integration) shows a native confirmation in main first.
 * - Read models carry no absolute paths (worktree / repo paths are stripped
 *   and free text is scrubbed of paths and secrets).
 */

export interface DefaultModelStore {
  get(): DefaultModelSetting
  set(input: DefaultModelSetting): Promise<DefaultModelSetting>
}

export interface PipelineIpcDependencies {
  services: Pick<
    PipelineServices,
    'control' | 'review' | 'verificationProfiles' | 'integration' | 'merges' | 'reports' | 'coordinator' | 'attemptResults'
  >
  repositories: Repositories
  /** Main-owned native confirmation. */
  confirmation: HumanConfirmation
  settings: DefaultModelStore
  /** Durable event bus (TypedEventBus): `merge:completed` is emitted after a successful merge. */
  events: { emit(draft: { workflowId: string; type: 'merge:completed'; correlationId?: string; payload: Record<string, unknown> }): unknown }
  log?: ErrorLogger
}

export const PIPELINE_IPC_CHANNELS = [
  IpcChannels.verificationGetProfile,
  IpcChannels.verificationSaveProfile,
  IpcChannels.verificationApproveProfile,
  IpcChannels.taskGetDetail,
  IpcChannels.taskGetDiff,
  IpcChannels.taskGetLogs,
  IpcChannels.taskRetry,
  IpcChannels.integrationGet,
  IpcChannels.integrationGetDiff,
  IpcChannels.integrationReintegrate,
  IpcChannels.mergeGet,
  IpcChannels.mergeApprove,
  IpcChannels.mergeExecute,
  IpcChannels.mergeReject,
  IpcChannels.approvalHistory,
  IpcChannels.reportGet,
  IpcChannels.settingsGetDefaultModel,
  IpcChannels.settingsSetDefaultModel,
] as const satisfies readonly IpcChannel[]

const USER = 'user'
const MAX_DETAIL_TEXT = 2_000
const MAX_HISTORY = 500
const MAX_LISTED_FILES = 15

function short(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 12) : 'n/a'
}

/** Recursively scrubs absolute paths and secrets from untrusted detail values (bounded). */
export function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') return scrubText(value, MAX_DETAIL_TEXT)
  if (depth >= 10) return undefined
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitizeValue(item, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/path$/i.test(key) && typeof item === 'string') continue
      const clean = sanitizeValue(item, depth + 1)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  return undefined
}

function profileView(profile: VerificationProfile): VerificationProfileView {
  return {
    id: profile.id,
    projectId: profile.projectId,
    version: profile.version,
    commands: profile.commands.map((command) => ({ name: command.name, executable: command.executable, args: [...command.args], timeoutMs: command.timeoutMs })),
    commandsHash: profile.commandsHash,
    status: profile.status,
    requestedBy: profile.requestedBy,
    decidedBy: profile.decidedBy,
    createdAt: profile.createdAt,
    decidedAt: profile.decidedAt,
  }
}

/** Display label derived from the command itself (the contract carries no separate name). */
function commandName(executable: string, args: readonly string[]): string {
  const base = path.basename(executable.replace(/\\/g, '/'))
  return displayText([base, ...args].join(' '), 80) || base.slice(0, 80)
}

function describeCommand(command: VerificationCommand): string {
  return renderVerificationCommand(command)
}

/**
 * Review B1: refuse to approve a profile whose exact bytes cannot be shown.
 * The returned hash is F's canonical hash, so the displayed prefix and the
 * approval binding are literally the same value.
 */
function canonicalProfileHash(projectId: string, commands: readonly VerificationCommand[]): string {
  if (commands.length > MAX_DISPLAYABLE_VERIFICATION_COMMANDS || commands.some((command) => command.args.length > MAX_DISPLAYABLE_VERIFICATION_ARGS || command.args.some((arg) => arg.length > MAX_DISPLAYABLE_VERIFICATION_ARG_CHARS) || describeCommand(command).length > MAX_DISPLAYABLE_VERIFICATION_LINE_CHARS)) {
    throw new ForgeErrorImpl('INVALID_ARGUMENT', 'profile too large to confirm')
  }
  return hashVerificationCommands(projectId, commands)
}

function runView(run: VerificationRun): VerificationEvidence['runs'][number] {
  return {
    id: run.id,
    scope: run.scope,
    attemptId: run.attemptId,
    status: run.status,
    failureClass: run.failureClass,
    failureReason: run.failureReason ? scrubText(run.failureReason, MAX_DETAIL_TEXT) : null,
    baseCommit: run.baseCommit,
    headCommit: run.headCommit,
    diffHash: run.diffHash,
    changedFiles: [...run.changedFiles],
    profileHash: run.profileHash,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
  }
}

function integrationRunView(run: IntegrationRun): IntegrationReadModel['runs'][number] {
  return {
    id: run.id,
    status: run.status,
    branch: run.branch,
    baseCommit: run.baseCommit,
    headCommit: run.headCommit,
    diffHash: run.diffHash,
    mergeOrder: [...run.mergeOrder],
    mergedTasks: run.mergedTasks.map((task) => ({ ...task })),
    overlaps: run.overlaps.map((overlap) => ({ taskIds: [...overlap.taskIds], files: [...overlap.files] })),
    verificationRunId: run.verificationRunId,
    failureReason: run.failureReason ? scrubText(run.failureReason, MAX_DETAIL_TEXT) : null,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
  }
}

function proposalOf(binding: MergeApproval['binding']): MergeProposalView {
  return {
    sourceRef: binding.sourceRef,
    sourceHeadSha: binding.sourceHeadSha,
    targetBranch: binding.targetBranch,
    targetHeadSha: binding.targetHeadSha,
    diffHash: binding.diffHash,
  }
}

function sameProposal(a: MergeProposalView, b: MergeProposalView): boolean {
  return a.sourceRef === b.sourceRef && a.sourceHeadSha === b.sourceHeadSha && a.targetBranch === b.targetBranch && a.targetHeadSha === b.targetHeadSha && a.diffHash === b.diffHash
}

const LOG_TEXT_KEYS = ['status', 'reason', 'summary', 'proposedCommand', 'command', 'chunk', 'output', 'error', 'detail', 'text', 'message', 'failureClass'] as const

function logEntry(event: ForgeEvent): LogEntryView {
  const payload = event.payload
  const parts: string[] = []
  for (const key of LOG_TEXT_KEYS) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim()) parts.push(key === 'status' || key === 'failureClass' ? `${key}=${value}` : value)
  }
  if (typeof payload.exitCode === 'number') parts.push(`exit ${payload.exitCode}`)
  if (typeof payload.attempt === 'number') parts.push(`attempt ${payload.attempt}`)
  return { ts: event.occurredAt, kind: event.type, text: scrubText(parts.join(' · ').replace(/[\r\n]+/g, ' ') || event.type, MAX_DETAIL_TEXT) }
}

/** Removes local filesystem paths from the delivery report before it crosses to the renderer. */
export function sanitizeReport(json: Record<string, unknown>): Record<string, unknown> {
  const hadWorktree = Boolean((json.merge as { worktreePath?: unknown } | null | undefined)?.worktreePath)
  // Generic scrub first (drops every *path string, scrubs free text), then explicit placeholders.
  const copy = sanitizeValue(json) as Record<string, unknown> & {
    project?: { path?: unknown } | null
    merge?: { worktreePath?: unknown } | null
  }
  if (copy.project && typeof copy.project === 'object') copy.project.path = '(local repository)'
  if (copy.merge && typeof copy.merge === 'object') copy.merge.worktreePath = hadWorktree ? '(local worktree)' : null
  return copy
}

export function registerPipelineIpc(ipc: IpcMainLike, deps: PipelineIpcDependencies): void {
  const { services, repositories: repos, confirmation } = deps

  function route<S extends z.ZodType>(channel: IpcChannel, schema: S, run: (args: z.output<S>) => unknown): void {
    ipc.handle(channel, async (_event: unknown, ...args: unknown[]) => {
      try {
        return await run(validateArgs(schema, args, channel))
      } catch (error) {
        throw encodeIpcError(toPublicForgeError(error, deps.log, channel))
      }
    })
  }

  const requireProject = (projectId: string) => {
    const project = repos.projects.getById(projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project does not exist.', { projectId })
    return project
  }
  const requireWorkflow = (workflowId: string): Workflow => {
    const workflow = repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId })
    return workflow
  }
  const requireTask = (taskId: string) => {
    const task = repos.tasks.getById(taskId)
    if (!task) throw new ForgeErrorImpl('NOT_FOUND', 'Task does not exist.', { taskId })
    return task
  }
  const repoPathOf = (workflow: Workflow): string => fs.realpathSync.native(requireProject(workflow.projectId).path)
  const latestProfile = (projectId: string): VerificationProfile | null =>
    repos.verification.listProfiles(projectId).reduce<VerificationProfile | null>((best, profile) => (!best || profile.version > best.version ? profile : best), null)

  async function diffOf(cwd: string, base: string, head: string): Promise<DiffReadModel> {
    const facts = await computeDiffFacts(cwd, base, head)
    const truncated = facts.unified.length > MAX_DIFF_BYTES
    return {
      diffHash: facts.diffHash,
      unifiedDiff: (truncated ? facts.unified.subarray(0, MAX_DIFF_BYTES) : facts.unified).toString('utf8'),
      truncated,
      files: facts.files.map((file) => ({ path: file.path, status: file.status, additions: file.added, deletions: file.deleted })),
    }
  }

  function evidence(runs: VerificationRun[]): VerificationEvidence {
    return {
      runs: runs.map(runView),
      checks: runs.flatMap((run) =>
        repos.verification.listChecks(run.id).map((check) => ({
          id: check.id,
          runId: check.runId,
          kind: check.kind,
          name: scrubText(check.name, 200),
          status: check.status,
          exitCode: check.exitCode,
          durationMs: check.durationMs,
          command: typeof check.details.command === 'string' ? scrubText(check.details.command, MAX_DETAIL_TEXT) : null,
          details: sanitizeValue(check.details) as Record<string, unknown>,
          createdAt: check.createdAt,
        }))
      ),
      reviews: runs.flatMap((run) =>
        repos.verification.listReviews(run.id).map((review) => ({
          id: review.id,
          runId: review.runId,
          reviewerAgentId: review.reviewerAgentId,
          modelId: review.modelId,
          status: review.status,
          overall: review.overall,
          criteria: review.criteria.map((entry) => ({ criterion: entry.criterion, verdict: entry.verdict, evidence: scrubText(entry.evidence, MAX_DETAIL_TEXT) })),
          findings: review.findings.map((finding) => ({
            severity: finding.severity,
            message: scrubText(finding.message, MAX_DETAIL_TEXT),
            ...(finding.file ? { file: scrubText(finding.file, 500) } : {}),
          })),
          problem: review.problem ? scrubText(review.problem, MAX_DETAIL_TEXT) : null,
          createdAt: review.createdAt,
        }))
      ),
    }
  }

  // -------------------------------------------------------------------------
  // Verification profiles
  // -------------------------------------------------------------------------

  route(IpcChannels.verificationGetProfile, IpcArgs.verificationGetProfile, ([request]): VerificationProfileReadModel => {
    const project = requireProject(request.projectId)
    const latest = latestProfile(project.id)
    const approved = services.verificationProfiles.getApproved(project.id)
    return {
      profile: latest ? profileView(latest) : null,
      approved: Boolean(latest && approved && approved.id === latest.id),
      proposed: detectVerificationCommands(project.path).map((proposal) => ({ ...proposal.command, args: [...proposal.command.args] })),
    }
  })

  route(IpcChannels.verificationSaveProfile, IpcArgs.verificationSaveProfile, ([request]): VerificationProfileView => {
    const project = requireProject(request.projectId)
    // The approvals table is workflow-scoped: the request is anchored to the project's newest workflow.
    const anchor = repos.workflows.listByProject(project.id).reduce<Workflow | null>((best, workflow) => (!best || workflow.createdAt > best.createdAt ? workflow : best), null)
    if (!anchor) {
      throw new ForgeErrorImpl('CONFLICT', 'Create a workflow (plan) for this project before saving a verification profile.', { projectId: project.id, reason: 'no_workflow' })
    }
    const commands: VerificationCommand[] = request.commands.map((command) => ({
      name: commandName(command.command, command.args),
      executable: command.command,
      args: [...command.args],
      timeoutMs: command.timeoutMs,
    }))
    return profileView(services.verificationProfiles.requestApproval({ projectId: project.id, workflowId: anchor.id, commands, requestedBy: USER }))
  })

  route(IpcChannels.verificationApproveProfile, IpcArgs.verificationApproveProfile, async ([request]): Promise<ApproveVerificationProfileResult> => {
    const project = requireProject(request.projectId)
    const find = () => repos.verification.listProfiles(project.id).find((profile) => profile.version === request.version) ?? null
    const shown = find()
    if (!shown) throw new ForgeErrorImpl('NOT_FOUND', 'Verification profile version does not exist.', { projectId: project.id, version: request.version })
    if (shown.status !== 'pending_approval') {
      throw new ForgeErrorImpl('CONFLICT', `Verification profile v${shown.version} is "${shown.status}".`, { version: shown.version, status: shown.status })
    }
    const canonicalHash = canonicalProfileHash(project.id, shown.commands)
    if (canonicalHash !== shown.commandsHash) {
      throw new ForgeErrorImpl('CONFLICT', 'The stored verification profile hash does not match its commands.', { version: shown.version })
    }
    // Every approved argument is rendered exactly; no line or total detail is truncated.
    const detail = [
      `These ${shown.commands.length} command(s) will run, in order, in every task worktree and in the integration worktree:`,
      ...shown.commands.map((command, index) => `${index + 1}. ${describeCommand(command)}`),
      '',
      `Commands sha256: ${canonicalHash.slice(0, 16)}`,
      'Commands run without a shell, but approved test code can still start processes and use the network.',
    ].join('\n')
    if (detail.length > MAX_DETAIL_CHARS) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'profile too large to confirm', { version: shown.version })
    const shownRequest = {
      kind: 'approve_verification_profile' as const,
      title: 'Approve verification commands',
      message: `Approve verification profile v${shown.version} for project "${displayText(project.name, 80)}"?`,
      detail,
      confirmLabel: 'Approve commands',
    }
    assertConfirmationFits(shownRequest, 'profile too large to confirm')
    const confirmed = await confirmation.confirm(shownRequest)
    const current = find()
    if (!confirmed) return { approved: false, version: shown.version, reason: 'user_declined' }
    if (!current || current.id !== shown.id || current.status !== 'pending_approval' || current.commandsHash !== canonicalHash || canonicalProfileHash(project.id, current.commands) !== canonicalHash) {
      throw new ForgeErrorImpl('CONFLICT', 'The verification profile changed while confirming; review it again.', { version: request.version })
    }
    const approved = services.verificationProfiles.approve(current.id, USER, 'Approved by user in a native confirmation.')
    return { approved: approved.status === 'approved', version: approved.version }
  })

  // -------------------------------------------------------------------------
  // Task detail / diff / logs / retry
  // -------------------------------------------------------------------------

  route(IpcChannels.taskGetDetail, IpcArgs.taskGetDetail, ([request]): TaskDetailReadModel => {
    const task = requireTask(request.taskId)
    const detail = services.review.getWorkflowDetail(task.workflowId, false)
    const view: WorkflowTaskView = detail.tasks.find((entry) => entry.id === task.id) ?? { ...task, title: null, suggestedRole: null }
    const active = repos.taskAssignments.getActiveByTask(task.id)
    const assignment: PlanTaskOwnership | null = active
      ? {
          taskId: active.taskId,
          assignmentId: active.id,
          profileId: active.profileId,
          profileName: active.profileSnapshot.profile.name,
          profileRole: active.profileSnapshot.profile.role,
          profileVersion: active.profileVersion,
          mode: active.mode,
          source: active.source,
          createdAt: active.createdAt,
        }
      : null
    const attempts = repos.dispatch.listByTask(task.id).map((attempt) => {
      const result = repos.dispatch.getAttemptResult(attempt.id)
      return {
        id: attempt.id,
        attempt: attempt.attempt,
        state: attempt.state,
        failureClass: attempt.failureClass,
        failureReason: attempt.failureReason ? scrubText(attempt.failureReason, MAX_DETAIL_TEXT) : null,
        agentId: result?.agentId ?? null,
        modelId: result?.modelId ?? null,
        baseCommit: result?.baseCommit ?? null,
        headCommit: result?.headCommit ?? null,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
      }
    })
    const runs = repos.verification.listRunsByTask(task.id)
    const latestWithResult = [...attempts].reverse().find((attempt) => attempt.headCommit)
    const recorded = latestWithResult ? repos.dispatch.getAttemptResult(latestWithResult.id)?.changedFiles ?? [] : []
    // Prefer the files Forge recomputed from git during verification over the executor's record.
    const verifiedRun = latestWithResult ? runs.find((run) => run.attemptId === latestWithResult.id && run.diffHash) : undefined
    return {
      task: view,
      suggestedRole: view.suggestedRole,
      assignment,
      attempts,
      changedFiles: verifiedRun ? [...verifiedRun.changedFiles] : [...recorded],
      verification: evidence(runs),
    }
  })

  route(IpcChannels.taskGetDiff, IpcArgs.taskGetDiff, async ([request]): Promise<DiffReadModel> => {
    const task = requireTask(request.taskId)
    const attempts = repos.dispatch.listByTask(task.id)
    const attempt = request.attemptId
      ? attempts.find((entry) => entry.id === request.attemptId)
      : [...attempts].reverse().find((entry) => repos.dispatch.getAttemptResult(entry.id)?.headCommit)
    if (request.attemptId && !attempt) throw new ForgeErrorImpl('NOT_FOUND', 'Attempt does not belong to this task.', { taskId: task.id })
    const result = attempt ? repos.dispatch.getAttemptResult(attempt.id) : null
    if (!result?.baseCommit || !result.headCommit) return { diffHash: null, unifiedDiff: '', truncated: false, files: [] }
    return diffOf(repoPathOf(requireWorkflow(task.workflowId)), result.baseCommit, result.headCommit)
  })

  route(IpcChannels.taskGetLogs, IpcArgs.taskGetLogs, ([request]): LogsReadModel => {
    const task = requireTask(request.taskId)
    let attemptId: string | null = null
    if (request.attemptId) {
      const attempt = repos.dispatch.getById(request.attemptId)
      if (!attempt || attempt.taskId !== task.id) throw new ForgeErrorImpl('NOT_FOUND', 'Attempt does not belong to this task.', { taskId: task.id })
      attemptId = attempt.id
    }
    const after = request.cursor === undefined ? -1 : Number(request.cursor)
    const events = repos.events
      .listByWorkflow(task.workflowId)
      .filter((event) => event.taskId === task.id && event.sequence > after)
      // Strict correlation: another attempt's event in the same time window is not this attempt's log.
      .filter((event) => !attemptId || event.correlationId === attemptId)
      .sort((a, b) => a.sequence - b.sequence)
    const page = events.slice(0, MAX_LOG_PAGE)
    return { entries: page.map(logEntry), nextCursor: events.length > page.length ? String(page[page.length - 1].sequence) : null }
  })

  route(IpcChannels.taskRetry, IpcArgs.taskRetry, ([request]) => services.control.retryTask(request.taskId, USER))

  // -------------------------------------------------------------------------
  // Integration
  // -------------------------------------------------------------------------

  route(IpcChannels.integrationGet, IpcArgs.integrationGet, async ([request]): Promise<IntegrationReadModel> => {
    const workflow = requireWorkflow(request.workflowId)
    const runs = repos.integration.listRuns(workflow.id).sort((a, b) => b.createdAt - a.createdAt)
    const latest = runs[0] ?? null
    let files: IntegrationReadModel['files'] = []
    if (latest?.headCommit) {
      try {
        files = (await diffOf(repoPathOf(workflow), latest.baseCommit, latest.headCommit)).files
      } catch (error) {
        deps.log?.('ipc:integration-files-failed', { workflowId: workflow.id, message: scrubText(error instanceof Error ? error.message : String(error), 300) })
      }
    }
    const verificationRun = latest?.verificationRunId ? repos.verification.getRun(latest.verificationRunId) : null
    return {
      status: latest?.status ?? 'not_started',
      runs: runs.map(integrationRunView),
      conflicts: repos.integration.listConflicts(workflow.id).map((conflict) => ({
        id: conflict.id,
        integrationRunId: conflict.integrationRunId,
        taskIds: [...conflict.taskIds],
        files: [...conflict.files],
        createdAt: conflict.createdAt,
      })),
      overlaps: latest ? latest.overlaps.map((overlap) => ({ taskIds: [...overlap.taskIds], files: [...overlap.files] })) : [],
      diffHash: latest?.diffHash ?? null,
      files,
      verification: verificationRun ? evidence([verificationRun]) : null,
    }
  })

  route(IpcChannels.integrationGetDiff, IpcArgs.integrationGetDiff, async ([request]): Promise<DiffReadModel> => {
    const workflow = requireWorkflow(request.workflowId)
    const latest = repos.integration.listRuns(workflow.id).filter((run) => run.headCommit).sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!latest?.headCommit) return { diffHash: null, unifiedDiff: '', truncated: false, files: [] }
    return diffOf(repoPathOf(workflow), latest.baseCommit, latest.headCommit)
  })

  route(IpcChannels.integrationReintegrate, IpcArgs.integrationReintegrate, async ([request]): Promise<IntegrationReintegrateResult> => {
    const workflow = requireWorkflow(request.workflowId)
    if (workflow.status !== 'awaiting_merge_approval' && workflow.status !== 'integration_review') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}"; only an integrated workflow can be re-integrated.`, { workflowId: workflow.id, status: workflow.status })
    }
    const project = requireProject(workflow.projectId)
    const target = workflow.baseBranch ?? project.defaultBranch
    const targetHead = target ? await resolveCommit(repoPathOf(workflow), `refs/heads/${target}`) : null
    const confirmed = await confirmation.confirm({
      kind: 'reintegrate',
      title: 'Re-run integration',
      message: `Integrate the verified task commits again on the current head of "${displayText(target ?? 'n/a', 80)}"?`,
      detail: [
        `Current integration base: ${short(workflow.baseCommit)}`,
        `Current target head: ${short(targetHead)}`,
        '',
        'The verified task commits are merged onto the new base and the verification commands run again.',
        'Any open merge approval becomes stale and must be renewed. Nothing is merged into the target by this step.',
      ].join('\n'),
      confirmLabel: 'Re-run integration',
    })
    if (!confirmed) return { started: false, reason: 'user_declined', status: repos.integration.latestRun(workflow.id)?.status ?? null }
    const outcome = await services.coordinator.reintegrate(workflow.id)
    return { started: true, status: outcome.status }
  })

  // -------------------------------------------------------------------------
  // Merge
  // -------------------------------------------------------------------------

  const latestMergeApproval = (workflowId: string): MergeApproval | null =>
    repos.integration.listMergeApprovals(workflowId).reduce<MergeApproval | null>((best, record) => (!best || record.createdAt >= best.createdAt ? record : best), null)

  route(IpcChannels.mergeGet, IpcArgs.mergeGet, async ([request]): Promise<MergeReadModel> => {
    const workflow = requireWorkflow(request.workflowId)
    const record = latestMergeApproval(workflow.id)
    const run = repos.integration.latestRun(workflow.id)
    let proposal: MergeProposalView | null = null
    if (workflow.status === 'awaiting_merge_approval' && run?.status === 'ready') {
      try {
        proposal = proposalOf(await services.merges.currentBinding(workflow, run))
      } catch (error) {
        deps.log?.('ipc:merge-binding-failed', { workflowId: workflow.id, message: scrubText(error instanceof Error ? error.message : String(error), 300) })
      }
    }
    const open = record && (record.status === 'pending' || record.status === 'approved')
    const stale = Boolean(
      record &&
        (record.status === 'stale' || (open && (!run || run.id !== record.integrationRunId || !proposal || !sameProposal(proposal, proposalOf(record.binding)))))
    )
    const merged = repos.integration.listMergeApprovals(workflow.id).find((entry) => entry.mergeCommitSha)
    return {
      proposal,
      approval: record
        ? {
            id: record.id,
            approvalId: record.approvalId,
            integrationRunId: record.integrationRunId,
            status: record.status,
            binding: proposalOf(record.binding),
            bindingHash: record.bindingHash,
            requestedBy: record.requestedBy,
            decidedBy: record.decidedBy,
            staleReason: record.staleReason ? scrubText(record.staleReason, MAX_DETAIL_TEXT) : null,
            mergeCommitSha: record.mergeCommitSha,
            mergeMode: record.mergeMode,
            createdAt: record.createdAt,
            decidedAt: record.decidedAt,
            executedAt: record.executedAt,
          }
        : null,
      stale,
      result: merged?.mergeCommitSha
        ? { mergeSha: merged.mergeCommitSha, mode: merged.mergeMode ?? 'unknown', targetBranch: merged.binding.targetBranch, executedAt: merged.executedAt }
        : null,
    }
  })

  route(IpcChannels.mergeApprove, IpcArgs.mergeApprove, async ([request]): Promise<MergeApproveResult> => {
    const workflow = requireWorkflow(request.workflowId)
    // Main builds the binding from live git state; the renderer supplies nothing but the id.
    const record = await services.merges.requestApproval(workflow.id, USER)
    const run = repos.integration.getRun(record.integrationRunId)
    const files = run?.verificationRunId ? repos.verification.getRun(run.verificationRunId)?.changedFiles ?? [] : []
    const binding = record.binding
    const confirmed = await confirmation.confirm({
      kind: 'approve_merge',
      title: 'Approve merge',
      message: `Merge the verified integration into "${displayText(binding.targetBranch, 80)}"?`,
      detail: [
        `Target: ${binding.targetBranch} @ ${short(binding.targetHeadSha)}`,
        `Source: ${binding.sourceRef} @ ${short(binding.sourceHeadSha)}`,
        `${files.length} changed file(s); diff sha256 ${short(binding.diffHash)}`,
        // List every file when the list is shown; otherwise show only the count
        // and say where the complete list lives. Nothing approved is dropped.
        ...(files.length > 0 && files.length <= MAX_LISTED_FILES ? files.map((file) => `  - ${JSON.stringify(file)}`) : []),
        ...(files.length > MAX_LISTED_FILES ? ['  The complete file list is in the Integration view; this dialog lists only the count.'] : []),
        ...(run && run.overlaps.length > 0 ? ['', `ATTENTION: ${run.overlaps.length} file overlap(s) between tasks.`] : []),
        '',
        'The approval is bound to exactly these revisions and is re-validated before the merge runs. Nothing is ever pushed.',
      ].join('\n'),
      confirmLabel: 'Approve merge',
    })
    if (!confirmed) {
      services.merges.reject(record.id, USER, 'Declined in the native confirmation.')
      return { approved: false, approvalId: null, reason: 'user_declined' }
    }
    const approved = await services.merges.approve(record.id, USER, 'Approved by user in a native confirmation.')
    return { approved: approved.status === 'approved', approvalId: approved.approvalId }
  })

  route(IpcChannels.mergeExecute, IpcArgs.mergeExecute, async ([request]): Promise<MergeExecuteResult> => {
    const workflow = requireWorkflow(request.workflowId)
    const record = latestMergeApproval(workflow.id)
    if (!record || record.status !== 'approved') {
      return { status: 'refused', reason: record ? `The latest merge approval is "${record.status}"; approve the merge again.` : 'There is no approved merge for this workflow.' }
    }
    let result
    try {
      result = await services.merges.executeMerge(record.id, USER)
    } catch (error) {
      if (error instanceof ForgeErrorImpl && error.code !== 'INTERNAL') {
        return { status: 'refused', reason: scrubText(error.message, MAX_DETAIL_TEXT) }
      }
      throw error
    }
    try {
      deps.events.emit({
        workflowId: workflow.id,
        type: 'merge:completed',
        correlationId: result.mergeApprovalId,
        payload: { mergeApprovalId: result.mergeApprovalId, mergeSha: result.mergeCommitSha, mode: result.mode, targetBranch: result.targetBranch },
      })
    } catch (error) {
      deps.log?.('ipc:merge-event-failed', { workflowId: workflow.id, message: scrubText(error instanceof Error ? error.message : String(error), 300) })
    }
    try {
      services.reports.generate(workflow.id)
    } catch (error) {
      deps.log?.('ipc:report-generation-failed', { workflowId: workflow.id, message: scrubText(error instanceof Error ? error.message : String(error), 300) })
    }
    return { status: 'merged', mergeSha: result.mergeCommitSha }
  })

  route(IpcChannels.mergeReject, IpcArgs.mergeReject, ([request]) => {
    const workflow = requireWorkflow(request.workflowId)
    const record = latestMergeApproval(workflow.id)
    if (!record || (record.status !== 'pending' && record.status !== 'approved')) {
      throw new ForgeErrorImpl('CONFLICT', 'There is no open merge approval to reject.', { workflowId: workflow.id })
    }
    const rejected = services.merges.reject(record.id, USER, request.reason)
    return { rejected: rejected.status === 'rejected', approvalId: rejected.approvalId }
  })

  // -------------------------------------------------------------------------
  // Approvals / report / settings
  // -------------------------------------------------------------------------

  route(IpcChannels.approvalHistory, IpcArgs.approvalHistory, ([request]): ApprovalHistoryEntry[] => {
    const workflows = request.workflowId ? [requireWorkflow(request.workflowId)] : repos.workflows.list()
    return workflows
      .flatMap((workflow) => repos.approvals.listByWorkflow(workflow.id))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_HISTORY)
      .map((approval) => ({
        id: approval.id,
        actionType: approval.actionType,
        actionPayloadHash: approval.actionPayloadHash,
        status: approval.status,
        requestedBy: approval.requestedBy,
        decidedBy: approval.decidedBy,
        createdAt: approval.createdAt,
        decidedAt: approval.decidedAt,
        summary: scrubText(approval.requestedAction, 500),
      }))
  })

  route(IpcChannels.reportGet, IpcArgs.reportGet, ([request]): DeliveryReportReadModel => {
    const workflow = requireWorkflow(request.workflowId)
    const json = sanitizeReport(services.reports.collect(workflow.id))
    return { markdown: renderMarkdown(json), json }
  })

  route(IpcChannels.settingsGetDefaultModel, IpcArgs.settingsGetDefaultModel, () => deps.settings.get())
  route(IpcChannels.settingsSetDefaultModel, IpcArgs.settingsSetDefaultModel, ([request]) => deps.settings.set(request))
}
