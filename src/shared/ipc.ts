/**
 * Single source of truth for the renderer↔main IPC surface.
 *
 * Security contract (Forge AI spec §9):
 * - The preload script may ONLY reference channel names from `IpcChannels`.
 * - There is no generic `send`/`invoke` passthrough: every capability must be
 *   declared here as a typed function on `ForgeApi` and implemented with
 *   explicit handlers in `electron/main.ts`.
 * - Never hardcode credentials or tokens through this surface; secrets live in
 *   the main process only (OS credential store in a later milestone).
 *
 * Adding a capability: declare its channel here first, then implement the
 * handler in main and the bridge function in preload. Nothing else changes.
 */

import type {
  AgentAuthStatus,
  AgentEvent,
  AgentId,
  AgentModel,
  AgentSession,
  CreateSessionOptions,
  ProviderId,
  SubmitPromptOptions,
} from './agent'
import type {
  ChatSessionDetail,
  ChatSessionSummary,
  PersistedChatMessage,
  SaveChatMessageInput,
} from './chat'
import type {
  FileChangeEvent,
  FileState,
  FileTreeNode,
  OpenedFile,
  WorkspaceEntry,
  WorkspaceInfo,
  WorkspaceOpenResult,
  WorkspaceResult,
} from './workspace'
import type { ModelCatalogEntry, ModelUsageSummary } from './model'
import type {
  AgentMessage,
  AgentMessagePage,
  ListAgentMessagePageRequest,
  ListAgentMessagesRequest,
} from './domain/message'
import type {
  AcceptSuggestionRequest,
  Agent,
  ApprovalHistoryEntry,
  ApprovalHistoryRequest,
  ApproveVerificationProfileRequest,
  ApproveVerificationProfileResult,
  DefaultModelSetting,
  DeliveryReportReadModel,
  DiffReadModel,
  IntegrationReadModel,
  IntegrationReintegrateResult,
  LogsReadModel,
  MergeApproveResult,
  MergeExecuteResult,
  MergeReadModel,
  MergeRejectRequest,
  ProjectRef,
  SaveVerificationProfileRequest,
  SetDefaultModelRequest,
  TaskDetailReadModel,
  TaskDiffRequest,
  TaskLogsRequest,
  TaskRef,
  TaskRetryResult,
  VerificationProfileReadModel,
  VerificationProfileView,
  AgentProfile,
  AgentProfileVersionSummary,
  ApprovePlanRequest,
  ApprovePlanResult,
  AssignManualRequest,
  AssignmentCandidate,
  AssignmentListRequest,
  AssignmentPolicy,
  AssignmentSuggestRequest,
  AutoAssignRequest,
  AutoAssignResult,
  CancelPlanningResult,
  CreatePlanCommandRequest,
  CreatePlanCommandResult,
  CreateWorktreeInput,
  ExecutionJobView,
  ForgeEvent,
  GetAssignmentPolicyRequest,
  PlanReadModel,
  ProfileCreateRequest,
  ProfileDuplicateRequest,
  ProfileGetRequest,
  ProfileListRequest,
  ProfileRef,
  ProfileUpdateRequest,
  ProjectView,
  RejectPlanRequest,
  RenewExecutionApprovalResult,
  RendererSpawnAgentRequest,
  RevokeAssignmentRequest,
  SetAssignmentPolicyRequest,
  StartExecutionRequest,
  TaskAssignment,
  Workflow,
  WorkflowControlResult,
  WorkflowDecisionRequest,
  WorkflowDetail,
  WorkflowListRequest,
  WorkflowRef,
  WorkflowStartExecutionResult,
  Worktree,
  WorktreeDiff,
  WorktreeInspection,
} from './domain'

export type {
  AgentAuthStatus,
  AgentCapabilities,
  AgentEvent,
  AgentId,
  AgentModel,
  AgentModelCost,
  AgentSession,
  AgentToolActivity,
  AuthState,
  CreateSessionOptions,
  ProviderId,
  SubmitPromptOptions,
  TokenUsage,
  ToolType,
} from './agent'

export type {
  FileChangeEvent,
  FileChangeType,
  FileState,
  FileTreeNode,
  OpenedFile,
  WorkspaceEntry,
  WorkspaceInfo,
  WorkspaceOpenResult,
  WorkspaceResult,
} from './workspace'

export type { ModelCatalogEntry, ModelUsageSummary } from './model'
export type { ForgeError, ForgeErrorCode } from './errors'
export type {
  Agent,
  AgentRole,
  Approval,
  ApprovalStatus,
  CreateWorktreeInput,
  ExecutionJobView,
  ForgeEvent,
  RendererSpawnAgentRequest,
  RoleProfile,
  SpawnAgentRequest,
  StartExecutionRequest,
  Worktree,
  WorktreeDiff,
  WorktreeInspection,
} from './domain'

/** Whitelisted channel names. Every value is used by an explicit handler. */
export const IpcChannels = {
  appGetInfo: 'forge:app:get-info',
  settingsGetStorageUsage: 'forge:settings:get-storage-usage',
  settingsPreviewCacheCleanup: 'forge:settings:preview-cache-cleanup',
  settingsClearCache: 'forge:settings:clear-cache',

  // Workspace channels (Milestone 2)
  workspaceOpenFolder: 'forge:workspace:open-folder',
  workspaceOpenFile: 'forge:workspace:open-file',
  workspaceReadFile: 'forge:workspace:read-file',
  workspaceSaveFile: 'forge:workspace:save-file',
  workspaceSelectDirectory: 'forge:workspace:select-directory',
  workspaceGetCurrent: 'forge:workspace:get-current',
  workspaceGetRecents: 'forge:workspace:get-recents',
  workspaceSetCurrent: 'forge:workspace:set-current',
  workspaceGetTree: 'forge:workspace:get-tree',
  workspaceGetFileState: 'forge:workspace:get-file-state',
  workspaceCreateEntry: 'forge:workspace:create-entry',
  workspaceRenameEntry: 'forge:workspace:rename-entry',
  workspaceDeleteEntry: 'forge:workspace:delete-entry',
  workspaceFileChanged: 'forge:workspace:file-changed',

  // Native application menu events
  menuOpenFolder: 'forge:menu:open-folder',
  menuOpenFile: 'forge:menu:open-file',
  menuSaveFile: 'forge:menu:save-file',

  // Agent channels (Milestone 3: OpenCode & Agent Abstraction)
  agentCheckAuth: 'forge:agent:check-auth',
  agentListModels: 'forge:agent:list-models',
  agentCreateSession: 'forge:agent:create-session',
  agentSubmitPrompt: 'forge:agent:submit-prompt',
  agentCancel: 'forge:agent:cancel',
  agentEvent: 'forge:agent:event',

  // Persisted chat history (narrow lifecycle fix)
  chatListSessions: 'forge:chat:list-sessions',
  chatGetSession: 'forge:chat:get-session',
  chatGetMessages: 'forge:chat:get-messages',
  chatSaveMessage: 'forge:chat:save-message',

  // Agent runtime channels (Milestone 3)
  agentSpawn: 'forge:agent:spawn',
  agentList: 'forge:agent:list',
  agentInspect: 'forge:agent:inspect',
  agentExecute: 'forge:agent:execute',
  agentTerminate: 'forge:agent:terminate',
  forgeEvent: 'forge:event',

  // Model gateway channels (Milestone 2)
  modelList: 'forge:model:list',
  modelUsage: 'forge:model:usage',

  // Worktree channels (Milestone 4: isolated execution)
  worktreeCreate: 'forge:worktree:create',
  worktreeList: 'forge:worktree:list',
  worktreeInspect: 'forge:worktree:inspect',
  worktreeDiff: 'forge:worktree:diff',
  worktreeCleanup: 'forge:worktree:cleanup',

  // Execution channels (Milestone 4)
  executionStart: 'forge:execution:start',
  executionStatus: 'forge:execution:status',
  executionCancel: 'forge:execution:cancel',

  // Workflow / plan review channels (M5.2-H)
  workflowCreatePlan: 'forge:workflow:create-plan',
  workflowCancelPlanning: 'forge:workflow:cancel-planning',
  workflowList: 'forge:workflow:list',
  workflowGet: 'forge:workflow:get',
  workflowGetPlan: 'forge:workflow:get-plan',
  workflowApprovePlan: 'forge:workflow:approve-plan',
  workflowRejectPlan: 'forge:workflow:reject-plan',
  workflowStartExecution: 'forge:workflow:start-execution',
  workflowPause: 'forge:workflow:pause',
  workflowResume: 'forge:workflow:resume',
  workflowCancel: 'forge:workflow:cancel',
  workflowRenewExecutionApproval: 'forge:workflow:renew-execution-approval',
  messageList: 'forge:message:list',
  messageListPage: 'forge:message:list-page',

  // Agent Profile channels (M5.2-H)
  profileList: 'forge:profile:list',
  profileGet: 'forge:profile:get',
  profileCreate: 'forge:profile:create',
  profileUpdate: 'forge:profile:update',
  profileDuplicate: 'forge:profile:duplicate',
  profileArchive: 'forge:profile:archive',
  profileVersions: 'forge:profile:versions',

  // Task assignment channels (M5.2-H)
  assignmentSuggest: 'forge:assignment:suggest',
  assignmentAssignManual: 'forge:assignment:assign-manual',
  assignmentAcceptSuggestion: 'forge:assignment:accept-suggestion',
  assignmentAutoAssign: 'forge:assignment:auto-assign',
  assignmentSetPolicy: 'forge:assignment:set-policy',
  assignmentGetPolicy: 'forge:assignment:get-policy',
  assignmentRevoke: 'forge:assignment:revoke',
  assignmentList: 'forge:assignment:list',

  // Project channels (M5.2-H)
  projectList: 'forge:project:list',
  projectRegister: 'forge:project:register',

  // Task W: verification / task detail / integration / merge / approvals / report / settings
  verificationGetProfile: 'forge:verification:get-profile',
  verificationSaveProfile: 'forge:verification:save-profile',
  verificationApproveProfile: 'forge:verification:approve-profile',
  taskGetDetail: 'forge:task:get-detail',
  taskGetDiff: 'forge:task:get-diff',
  taskGetLogs: 'forge:task:get-logs',
  taskRetry: 'forge:task:retry',
  integrationGet: 'forge:integration:get',
  integrationGetDiff: 'forge:integration:get-diff',
  integrationReintegrate: 'forge:integration:reintegrate',
  mergeGet: 'forge:merge:get',
  mergeApprove: 'forge:merge:approve',
  mergeExecute: 'forge:merge:execute',
  mergeReject: 'forge:merge:reject',
  approvalHistory: 'forge:approval:history',
  reportGet: 'forge:report:get',
  settingsGetDefaultModel: 'forge:settings:get-default-model',
  settingsSetDefaultModel: 'forge:settings:set-default-model',
} as const

export type IpcChannel = (typeof IpcChannels)[keyof typeof IpcChannels]

/** Runtime security posture, reported factually from the main process. */
export interface SecurityStatus {
  contextIsolationEnabled: boolean
  sandboxEnabled: boolean
  nodeIntegrationEnabled: boolean
  /** The exact whitelist, so the renderer can display the real IPC surface. */
  ipcChannels: readonly string[]
}

export interface AppInfo {
  version: string
  electronVersion: string
  platform: string
  isDevelopment: boolean
  security: SecurityStatus
}

/** Read-only estimate of Forge's own local profile; file paths are never returned. */
export interface StorageUsageSnapshot {
  totalBytes: number
  categories: {
    'database-and-logs': number
    artifacts: number
    opencode: number
    other: number
  }
  scannedFiles: number
  incomplete: boolean
  generatedAt: number
}

export interface CacheCleanupPreview {
  previewId: string
  scope: 'chromium-http-cache'
  estimatedBytes: number
  expiresAt: number
}

export interface CacheCleanupResult {
  scope: 'chromium-http-cache'
  estimatedBeforeBytes: number
  /** Electron may not return a post-clear measurement even when clearing succeeded. */
  observedAfterBytes: number | null
  estimatedFreedBytes: number | null
}

export interface ClearCacheRequest {
  previewId: string
}

/** Typed API exposed to the renderer via `contextBridge` as `window.forgeAI`. */
export interface ForgeApi {
  app: {
    getInfo(): Promise<AppInfo>
  }
  workspace: {
    openFolder(): Promise<WorkspaceOpenResult | null>
    openFile(): Promise<OpenedFile | null>
    selectDirectory(): Promise<WorkspaceInfo | null>
    selectFile(): Promise<OpenedFile | null>
    getCurrent(): Promise<WorkspaceInfo | null>
    getRecents(): Promise<string[]>
    setCurrent(path: string): Promise<WorkspaceInfo | null>
    getTree(rootPath?: string): Promise<FileTreeNode | null>
    readDirectory(rootPath?: string): Promise<FileTreeNode | null>
    readFile(filePath: string): Promise<OpenedFile | null>
    saveFile(filePath: string, content: string, expected?: FileState): Promise<WorkspaceResult<OpenedFile>>
    getFileState(filePath: string): Promise<WorkspaceResult<FileState>>
    createEntry(parentPath: string, name: string, type: 'file' | 'directory'): Promise<WorkspaceResult<WorkspaceEntry>>
    renameEntry(entryPath: string, newName: string): Promise<WorkspaceResult<WorkspaceEntry>>
    deleteEntry(entryPath: string): Promise<WorkspaceResult<{ deleted: boolean }>>
    /** Subscribe to workspace file changes; returns an unsubscribe function. */
    onFileChanged(listener: (event: FileChangeEvent) => void): () => void
    /** Subscribe to native menu File > Open Folder; returns an unsubscribe function. */
    onMenuOpenFolder(listener: () => void): () => void
    /** Subscribe to native menu File > Open File; returns an unsubscribe function. */
    onMenuOpenFile(listener: () => void): () => void
    /** Subscribe to native menu File > Save; returns an unsubscribe function. */
    onMenuSaveFile(listener: () => void): () => void
  }
  agent: {
    checkAuth(agentId: AgentId): Promise<AgentAuthStatus>
    listModels(agentId: AgentId): Promise<AgentModel[]>
    createSession(agentId: AgentId, options: CreateSessionOptions): Promise<AgentSession>
    submitPrompt(agentId: AgentId, options: SubmitPromptOptions): Promise<void>
    cancel(agentId: AgentId, sessionId: string, workspacePath?: string): Promise<void>
    /** Subscribe to provider-level events (text deltas, tool activity, file changes, usage, done, error). */
    onEvent(listener: (event: AgentEvent) => void): () => void
    /** Spawn a dynamic agent with an independent model session. */
    spawn(request: RendererSpawnAgentRequest): Promise<Agent>
    list(workflowId: string): Promise<Agent[]>
    inspect(agentId: AgentId): Promise<Agent | null>
    execute(agentId: AgentId, prompt: string): Promise<Agent>
    terminate(agentId: AgentId): Promise<Agent>
  }
  chat: {
    listSessions(): Promise<ChatSessionSummary[]>
    getSession(sessionId: string): Promise<ChatSessionDetail | null>
    getMessages(sessionId: string): Promise<PersistedChatMessage[]>
    saveMessage(input: SaveChatMessageInput): Promise<PersistedChatMessage>
  }
  model: {
    list(providerId?: ProviderId): Promise<ModelCatalogEntry[]>
    usage(workflowId?: string): Promise<ModelUsageSummary>
  }
  worktree: {
    create(input: CreateWorktreeInput): Promise<Worktree>
    list(): Promise<Worktree[]>
    inspect(id: string): Promise<WorktreeInspection>
    diff(id: string): Promise<WorktreeDiff>
    cleanup(id: string, input?: { force?: boolean; approvalId?: string }): Promise<Worktree>
  }
  execution: {
    start(request: StartExecutionRequest): Promise<ExecutionJobView>
    status(id: string): Promise<ExecutionJobView | null>
    cancel(id: string): Promise<void>
  }
  /**
   * Workflows and plan review (M5.2-H). Rejections carry a structured
   * ForgeError (`code`, `message`, `details`). Planning runs only in main under
   * the deny-all planner profile; the renderer supplies projectId + goal only.
   */
  workflow: {
    createPlan(request: CreatePlanCommandRequest): Promise<CreatePlanCommandResult>
    cancelPlanning(request: WorkflowRef): Promise<CancelPlanningResult>
    list(request?: WorkflowListRequest): Promise<Workflow[]>
    get(request: WorkflowRef): Promise<WorkflowDetail>
    getPlan(request: WorkflowRef): Promise<PlanReadModel>
    /** Main shows a native confirmation; recorded only on confirm. Bound to the exact fingerprint. Never starts execution. */
    approvePlan(request: ApprovePlanRequest): Promise<ApprovePlanResult>
    rejectPlan(request: RejectPlanRequest): Promise<WorkflowControlResult>
    /** Requires an approved plan and an active assignment per task. Dispatch is not enabled yet. */
    startExecution(request: WorkflowRef): Promise<WorkflowStartExecutionResult>
    pause(request: WorkflowDecisionRequest): Promise<WorkflowControlResult>
    resume(request: WorkflowRef): Promise<WorkflowControlResult>
    cancel(request: WorkflowDecisionRequest): Promise<WorkflowControlResult | CancelPlanningResult>
    /** Main shows a native confirmation of the current task -> profile@version set of a started workflow. */
    renewExecutionApproval(request: WorkflowRef): Promise<RenewExecutionApprovalResult>
  }
  /** Persisted, workflow-scoped agent communication. Authorization is checked in main. */
  messages: {
    list(request: ListAgentMessagesRequest): Promise<AgentMessage[]>
    listPage(request: ListAgentMessagePageRequest): Promise<AgentMessagePage>
  }
  profile: {
    list(request?: ProfileListRequest): Promise<AgentProfile[]>
    get(request: ProfileGetRequest): Promise<AgentProfile>
    create(request: ProfileCreateRequest): Promise<AgentProfile>
    /** Records a new immutable version. */
    update(request: ProfileUpdateRequest): Promise<AgentProfile>
    duplicate(request: ProfileDuplicateRequest): Promise<AgentProfile>
    archive(request: ProfileRef): Promise<AgentProfile>
    versions(request: ProfileRef): Promise<AgentProfileVersionSummary[]>
  }
  assignment: {
    suggest(request: AssignmentSuggestRequest): Promise<AssignmentCandidate[]>
    assignManual(request: AssignManualRequest): Promise<TaskAssignment>
    acceptSuggestion(request: AcceptSuggestionRequest): Promise<TaskAssignment>
    /** Uses the STORED policy; `narrowing` can only restrict it. */
    autoAssign(request: AutoAssignRequest): Promise<AutoAssignResult>
    setPolicy(request: SetAssignmentPolicyRequest): Promise<AssignmentPolicy>
    getPolicy(request: GetAssignmentPolicyRequest): Promise<AssignmentPolicy>
    revoke(request: RevokeAssignmentRequest): Promise<TaskAssignment>
    list(request: AssignmentListRequest): Promise<TaskAssignment[]>
  }
  project: {
    list(): Promise<ProjectView[]>
    /** Opens the native folder picker in main; returns null if cancelled. No path crosses the boundary either way. */
    register(): Promise<ProjectView | null>
  }
  /** Task W. Every approving action shows a native confirmation in main; the renderer only asks. */
  verification: {
    getProfile(request: ProjectRef): Promise<VerificationProfileReadModel>
    /** Records a NEW, unapproved profile version. */
    saveProfile(request: SaveVerificationProfileRequest): Promise<VerificationProfileView>
    /** Main lists the exact commands in a native confirmation. */
    approveProfile(request: ApproveVerificationProfileRequest): Promise<ApproveVerificationProfileResult>
  }
  task: {
    getDetail(request: TaskRef): Promise<TaskDetailReadModel>
    getDiff(request: TaskDiffRequest): Promise<DiffReadModel>
    getLogs(request: TaskLogsRequest): Promise<LogsReadModel>
    /** failed -> ready, only if allowed; native confirmation. */
    retry(request: TaskRef): Promise<TaskRetryResult>
  }
  integration: {
    get(request: WorkflowRef): Promise<IntegrationReadModel>
    getDiff(request: WorkflowRef): Promise<DiffReadModel>
    /** Re-integrates on the current target head; native confirmation. */
    reintegrate(request: WorkflowRef): Promise<IntegrationReintegrateResult>
  }
  merge: {
    get(request: WorkflowRef): Promise<MergeReadModel>
    /** Main builds the binding from live git state and shows a native confirmation. */
    approve(request: WorkflowRef): Promise<MergeApproveResult>
    /** Re-validates everything; never pushes. */
    execute(request: WorkflowRef): Promise<MergeExecuteResult>
    reject(request: MergeRejectRequest): Promise<{ rejected: boolean; approvalId: string }>
  }
  approval: {
    history(request?: ApprovalHistoryRequest): Promise<ApprovalHistoryEntry[]>
  }
  report: {
    get(request: WorkflowRef): Promise<DeliveryReportReadModel>
  }
  settings: {
    getStorageUsage(forceRefresh?: boolean): Promise<StorageUsageSnapshot>
    previewCacheCleanup(): Promise<CacheCleanupPreview>
    clearCache(request: ClearCacheRequest): Promise<CacheCleanupResult>
    getDefaultModel(): Promise<DefaultModelSetting>
    /** Validated against the live model list; an unavailable model is refused. */
    setDefaultModel(request: SetDefaultModelRequest): Promise<DefaultModelSetting>
  }
  events: {
    /** Subscribe to durable, enriched Forge domain events from the main process. */
    onForgeEvent(listener: (event: ForgeEvent) => void): () => void
  }
}
