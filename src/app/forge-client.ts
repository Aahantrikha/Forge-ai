import { forgeApi } from '../shared/bridge'
import type {
  AcceptSuggestionRequest,
  AgentProfile,
  AgentProfileVersionSummary,
  ApprovePlanResult,
  AssignManualRequest,
  AssignmentCandidate,
  AssignmentPolicy,
  AutoAssignResult,
  AgentMessage,
  AgentMessagePage,
  CancelPlanningResult,
  CreatePlanCommandRequest,
  CreatePlanCommandResult,
  ForgeEvent,
  PlanReadModel,
  ListAgentMessagesRequest,
  ListAgentMessagePageRequest,
  ProfileCreateRequest,
  ProfileDuplicateRequest,
  ProfileUpdateRequest,
  ProjectView,
  RenewExecutionApprovalResult,
  TaskAssignment,
  Workflow,
  WorkflowControlResult,
  WorkflowDetail,
  WorkflowStartExecutionResult,
} from '../shared/domain'
import type { Agent, ModelCatalogEntry } from '../shared/ipc'
import {
  normalizeApprovalHistory,
  normalizeDefaultModel,
  normalizeDiff,
  normalizeIntegration,
  normalizeLogs,
  normalizeMerge,
  normalizeReport,
  normalizeTaskDetail,
  normalizeVerificationProfile,
  type ApprovalHistoryRow,
  type DefaultModelView,
  type DiffPayloadView,
  type IntegrationView,
  type LogsPageView,
  type MergeView,
  type ReportView,
  type TaskDetailView,
  type VerificationCommandView,
  type VerificationProfileView,
} from './view-models/contract'
import { NotAvailableError } from './view-models/errors'

/**
 * The ONLY module in the Agent Workspace that touches the preload bridge.
 *
 * - B+C channels (workflow / profile / assignment / project / event) are typed
 *   by the shared ForgeApi contract.
 * - Task-W channels are not part of this build's ForgeApi type. They are
 *   resolved through `W_CHANNELS` (channel -> bridge namespace + method); if a
 *   bridge function is absent the call rejects with NotAvailableError and the
 *   UI shows "not available in this build". Nothing is ever faked.
 *
 * Every approval / merge action is a request to main, which shows the native
 * confirmation dialog and records the decision. The renderer never decides.
 */

export const W_CHANNELS = {
  'forge:verification:get-profile': ['verification', 'getProfile'],
  'forge:verification:save-profile': ['verification', 'saveProfile'],
  'forge:verification:approve-profile': ['verification', 'approveProfile'],
  'forge:task:get-detail': ['task', 'getDetail'],
  'forge:task:get-diff': ['task', 'getDiff'],
  'forge:task:get-logs': ['task', 'getLogs'],
  'forge:task:retry': ['task', 'retry'],
  'forge:integration:get': ['integration', 'get'],
  'forge:integration:get-diff': ['integration', 'getDiff'],
  'forge:integration:reintegrate': ['integration', 'reintegrate'],
  'forge:merge:get': ['merge', 'get'],
  'forge:merge:approve': ['merge', 'approve'],
  'forge:merge:execute': ['merge', 'execute'],
  'forge:merge:reject': ['merge', 'reject'],
  'forge:approval:history': ['approval', 'history'],
  'forge:report:get': ['report', 'get'],
  'forge:settings:get-default-model': ['settings', 'getDefaultModel'],
  'forge:settings:set-default-model': ['settings', 'setDefaultModel'],
} as const satisfies Record<string, readonly [string, string]>

export type WChannel = keyof typeof W_CHANNELS

type BridgeFn = (request?: unknown) => Promise<unknown>

function resolveW(channel: WChannel): BridgeFn | null {
  if (!forgeApi) return null
  const [namespace, method] = W_CHANNELS[channel]
  const ns = (forgeApi as unknown as Record<string, unknown>)[namespace]
  if (!ns || typeof ns !== 'object') return null
  const fn = (ns as Record<string, unknown>)[method]
  return typeof fn === 'function' ? (fn.bind(ns) as BridgeFn) : null
}

async function callW(channel: WChannel, request?: unknown): Promise<unknown> {
  const fn = resolveW(channel)
  if (!fn) throw new NotAvailableError(channel)
  return request === undefined ? fn() : fn(request)
}

function requireApi(channel: string) {
  if (!forgeApi) throw new NotAvailableError(channel)
  return forgeApi
}

// Local request shapes for W channels (see view-models/contract.ts).
export interface LogsRequest {
  taskId: string
  cursor?: string | number
  limit?: number
}

export type MergeApproveResult = { approved: boolean; reason?: string }

/**
 * FAIL CLOSED: only an explicit `approved === true` or `status === 'approved'`
 * from main counts as approval. Anything else (missing, null, unknown shape,
 * pending, rejected, declined) is reported as NOT approved; callers reload the
 * authoritative state from main afterwards.
 */
export function mergeDecision(value: unknown): MergeApproveResult {
  if (!value || typeof value !== 'object') return { approved: false, reason: 'unrecognized_response' }
  const record = value as Record<string, unknown>
  const nested = record.merge && typeof record.merge === 'object' ? (record.merge as Record<string, unknown>) : null
  // An explicit `approved: false` anywhere wins over any status (contradictory signals fail closed).
  const explicitlyDeclined = record.approved === false || nested?.approved === false
  const approved = !explicitlyDeclined && (record.approved === true || record.status === 'approved' || nested?.status === 'approved')
  if (approved) return { approved }
  const reason = typeof record.reason === 'string' ? record.reason : record.approved === false ? undefined : 'unrecognized_response'
  return { approved: false, ...(reason ? { reason } : {}) }
}

export const forgeClient = {
  /** True when the Electron bridge exists (false in plain-browser preview). */
  bridgeAvailable(): boolean {
    return !!forgeApi
  },
  /** True when this build exposes the given W channel. */
  isAvailable(channel: WChannel): boolean {
    return resolveW(channel) !== null
  },

  // ---- projects -----------------------------------------------------------
  listProjects: async (): Promise<ProjectView[]> => requireApi('forge:project:list').project.list(),
  /** Native folder picker runs in main; null when cancelled. */
  registerProject: async (): Promise<ProjectView | null> => requireApi('forge:project:register').project.register(),

  // ---- workflows ----------------------------------------------------------
  listWorkflows: async (projectId?: string): Promise<Workflow[]> =>
    requireApi('forge:workflow:list').workflow.list(projectId ? { projectId } : {}),
  getWorkflow: async (workflowId: string): Promise<WorkflowDetail> => requireApi('forge:workflow:get').workflow.get({ workflowId }),
  getPlan: async (workflowId: string): Promise<PlanReadModel> => requireApi('forge:workflow:get-plan').workflow.getPlan({ workflowId }),
  createPlan: async (request: CreatePlanCommandRequest): Promise<CreatePlanCommandResult> =>
    requireApi('forge:workflow:create-plan').workflow.createPlan(request),
  cancelPlanning: async (workflowId: string): Promise<CancelPlanningResult> =>
    requireApi('forge:workflow:cancel-planning').workflow.cancelPlanning({ workflowId }),
  /** Main shows the native confirmation; bound to the exact fingerprint. */
  approvePlan: async (workflowId: string, planFingerprint: string): Promise<ApprovePlanResult> =>
    requireApi('forge:workflow:approve-plan').workflow.approvePlan({ workflowId, planFingerprint }),
  rejectPlan: async (workflowId: string, reason: string): Promise<WorkflowControlResult> =>
    requireApi('forge:workflow:reject-plan').workflow.rejectPlan({ workflowId, reason }),
  /** Main shows the native confirmation of the task -> profile@version set. */
  startExecution: async (workflowId: string): Promise<WorkflowStartExecutionResult> =>
    requireApi('forge:workflow:start-execution').workflow.startExecution({ workflowId }),
  renewExecutionApproval: async (workflowId: string): Promise<RenewExecutionApprovalResult> =>
    requireApi('forge:workflow:renew-execution-approval').workflow.renewExecutionApproval({ workflowId }),
  pauseWorkflow: async (workflowId: string, reason?: string): Promise<WorkflowControlResult> =>
    requireApi('forge:workflow:pause').workflow.pause(reason ? { workflowId, reason } : { workflowId }),
  resumeWorkflow: async (workflowId: string): Promise<WorkflowControlResult> => requireApi('forge:workflow:resume').workflow.resume({ workflowId }),
  cancelWorkflow: async (workflowId: string, reason?: string): Promise<WorkflowControlResult | CancelPlanningResult> =>
    requireApi('forge:workflow:cancel').workflow.cancel(reason ? { workflowId, reason } : { workflowId }),

  // ---- agent communication -----------------------------------------------
  listMessages: async (request: ListAgentMessagesRequest): Promise<AgentMessage[]> => requireApi('forge:message:list').messages.list(request),
  listMessagePage: async (request: ListAgentMessagePageRequest): Promise<AgentMessagePage> =>
    requireApi('forge:message:list-page').messages.listPage(request),

  // ---- profiles -----------------------------------------------------------
  listProfiles: async (includeArchived = true): Promise<AgentProfile[]> =>
    requireApi('forge:profile:list').profile.list({ includeArchived }),
  getProfile: async (profileId: string, version?: number): Promise<AgentProfile> =>
    requireApi('forge:profile:get').profile.get(version ? { profileId, version } : { profileId }),
  createProfile: async (request: ProfileCreateRequest): Promise<AgentProfile> => requireApi('forge:profile:create').profile.create(request),
  updateProfile: async (request: ProfileUpdateRequest): Promise<AgentProfile> => requireApi('forge:profile:update').profile.update(request),
  duplicateProfile: async (request: ProfileDuplicateRequest): Promise<AgentProfile> =>
    requireApi('forge:profile:duplicate').profile.duplicate(request),
  archiveProfile: async (profileId: string): Promise<AgentProfile> => requireApi('forge:profile:archive').profile.archive({ profileId }),
  profileVersions: async (profileId: string): Promise<AgentProfileVersionSummary[]> =>
    requireApi('forge:profile:versions').profile.versions({ profileId }),

  // ---- assignment ---------------------------------------------------------
  suggest: async (taskId: string, limit = 5): Promise<AssignmentCandidate[]> =>
    requireApi('forge:assignment:suggest').assignment.suggest({ taskId, limit }),
  assignManual: async (request: AssignManualRequest): Promise<TaskAssignment> =>
    requireApi('forge:assignment:assign-manual').assignment.assignManual(request),
  acceptSuggestion: async (request: AcceptSuggestionRequest): Promise<TaskAssignment> =>
    requireApi('forge:assignment:accept-suggestion').assignment.acceptSuggestion(request),
  /** Uses the STORED policy. */
  autoAssign: async (workflowId: string): Promise<AutoAssignResult> => requireApi('forge:assignment:auto-assign').assignment.autoAssign({ workflowId }),
  getPolicy: async (workflowId: string | null): Promise<AssignmentPolicy> =>
    requireApi('forge:assignment:get-policy').assignment.getPolicy({ workflowId }),
  setPolicy: async (workflowId: string | null, policy: AssignmentPolicy): Promise<AssignmentPolicy> =>
    requireApi('forge:assignment:set-policy').assignment.setPolicy({ workflowId, policy }),
  revokeAssignment: async (taskId: string, reason: string): Promise<TaskAssignment> =>
    requireApi('forge:assignment:revoke').assignment.revoke({ taskId, reason }),
  listAssignments: async (workflowId: string, activeOnly = true): Promise<TaskAssignment[]> =>
    requireApi('forge:assignment:list').assignment.list({ workflowId, activeOnly }),

  // ---- agents / models (existing channels) --------------------------------
  listAgents: async (workflowId: string): Promise<Agent[]> => requireApi('forge:agent:list').agent.list(workflowId),
  listModels: async (): Promise<ModelCatalogEntry[]> => requireApi('forge:model:list').model.list(),

  // ---- events -------------------------------------------------------------
  onForgeEvent(listener: (event: ForgeEvent) => void): () => void {
    if (!forgeApi?.events) return () => undefined
    return forgeApi.events.onForgeEvent(listener)
  },

  // ---- task W: verification ----------------------------------------------
  getVerificationProfile: async (projectId: string): Promise<VerificationProfileView> =>
    normalizeVerificationProfile(await callW('forge:verification:get-profile', { projectId })),
  /**
   * W contract: commands are `{ command, args, timeoutMs }` (no shell). The
   * display name is derived by main from the command itself.
   */
  saveVerificationProfile: async (projectId: string, commands: VerificationCommandView[]): Promise<VerificationProfileView> =>
    normalizeVerificationProfile(
      await callW('forge:verification:save-profile', {
        projectId,
        commands: commands.map((cmd) => ({ command: cmd.executable, args: [...cmd.args], timeoutMs: cmd.timeoutMs })),
      })
    ),
  /**
   * Main shows the native confirmation listing the exact commands (W contract:
   * `{ projectId, version }`). The profile id the screen holds is resolved to
   * its version from main's current state; afterwards the authoritative state
   * is re-read from main (the approval result itself is never trusted here).
   */
  approveVerificationProfile: async (projectId: string, profileId: string): Promise<VerificationProfileView> => {
    const before = normalizeVerificationProfile(await callW('forge:verification:get-profile', { projectId }))
    const version = before.profile && before.profile.id === profileId ? before.profile.version : null
    if (version === null) return before
    await callW('forge:verification:approve-profile', { projectId, version })
    return normalizeVerificationProfile(await callW('forge:verification:get-profile', { projectId }))
  },

  // ---- task W: task detail -----------------------------------------------
  getTaskDetail: async (taskId: string): Promise<TaskDetailView> =>
    normalizeTaskDetail(await callW('forge:task:get-detail', { taskId }), taskId),
  getTaskDiff: async (taskId: string, attemptId?: string): Promise<DiffPayloadView> =>
    normalizeDiff(await callW('forge:task:get-diff', attemptId ? { taskId, attemptId } : { taskId })),
  /** W contract: `{ taskId, attemptId?, cursor? }` (cursor opaque string; page size is fixed by main). */
  getTaskLogs: async (request: LogsRequest): Promise<LogsPageView> =>
    normalizeLogs(
      await callW('forge:task:get-logs', {
        taskId: request.taskId,
        ...(request.cursor !== undefined && request.cursor !== null ? { cursor: String(request.cursor) } : {}),
      })
    ),
  retryTask: async (taskId: string): Promise<void> => {
    await callW('forge:task:retry', { taskId })
  },

  // ---- task W: integration / merge ---------------------------------------
  getIntegration: async (workflowId: string): Promise<IntegrationView | null> =>
    normalizeIntegration(await callW('forge:integration:get', { workflowId })),
  getIntegrationDiff: async (workflowId: string): Promise<DiffPayloadView> =>
    normalizeDiff(await callW('forge:integration:get-diff', { workflowId })),
  /** Main shows the native confirmation; integrates again on the current target head. */
  reintegrate: async (workflowId: string): Promise<unknown> => callW('forge:integration:reintegrate', { workflowId }),
  getMerge: async (workflowId: string): Promise<MergeView | null> => normalizeMerge(await callW('forge:merge:get', { workflowId })),
  /** Main builds the binding from live git state and shows the native dialog. */
  approveMerge: async (workflowId: string): Promise<MergeApproveResult> =>
    mergeDecision(await callW('forge:merge:approve', { workflowId })),
  executeMerge: async (workflowId: string): Promise<unknown> => callW('forge:merge:execute', { workflowId }),
  rejectMerge: async (workflowId: string, reason: string): Promise<unknown> => callW('forge:merge:reject', { workflowId, reason }),

  // ---- task W: approvals / report / settings -----------------------------
  approvalHistory: async (workflowId?: string): Promise<ApprovalHistoryRow[]> =>
    normalizeApprovalHistory(await callW('forge:approval:history', workflowId ? { workflowId } : {})),
  getReport: async (workflowId: string): Promise<ReportView | null> => normalizeReport(await callW('forge:report:get', { workflowId })),
  getDefaultModel: async (): Promise<DefaultModelView | null> => normalizeDefaultModel(await callW('forge:settings:get-default-model')),
  setDefaultModel: async (model: DefaultModelView): Promise<DefaultModelView | null> =>
    normalizeDefaultModel(await callW('forge:settings:set-default-model', model)),
}

export type ForgeClient = typeof forgeClient
