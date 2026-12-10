import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { IpcChannels, type IpcChannel } from '../src/shared/ipc'
import { rethrowIpcError } from '../src/shared/ipc-errors'
import type {
  ChatSessionDetail,
  ChatSessionSummary,
  PersistedChatMessage,
  SaveChatMessageInput,
} from '../src/shared/chat'
import type {
  Agent,
  AgentAuthStatus,
  AgentEvent,
  AgentId,
  AgentModel,
  AgentSession,
  CacheCleanupPreview,
  CacheCleanupResult,
  ClearCacheRequest,
  CreateSessionOptions,
  CreateWorktreeInput,
  ExecutionJobView,
  FileChangeEvent,
  FileState,
  ForgeApi,
  ForgeEvent,
  ModelCatalogEntry,
  ModelUsageSummary,
  ProviderId,
  RendererSpawnAgentRequest,
  StartExecutionRequest,
  StorageUsageSnapshot,
  SubmitPromptOptions,
  Worktree,
  WorktreeDiff,
  WorktreeInspection,
} from '../src/shared/ipc'

/**
 * Security boundary (Forge AI spec §9).
 *
 * This script is the renderer's ONLY link to the Electron runtime. It exposes:
 * - no raw `ipcRenderer` object,
 * - no generic `send`/`invoke`/`on` passthrough,
 * - no Node APIs.
 *
 * Only the whitelisted channels from `src/shared/ipc.ts` are reachable, and
 * each maps to an explicit handler in `electron/main.ts`.
 */

/**
 * Invokes one whitelisted M5.2-H channel and turns an encoded main-process
 * ForgeError back into `{ code, message, details }`. Not exposed itself.
 */
function invokeForge<T>(channel: IpcChannel, ...args: unknown[]): Promise<T> {
  return (ipcRenderer.invoke(channel, ...args) as Promise<T>).catch(rethrowIpcError)
}

const api: ForgeApi = {
  app: {
    getInfo: () => ipcRenderer.invoke(IpcChannels.appGetInfo),
  },
  workspace: {
    openFolder: () => ipcRenderer.invoke(IpcChannels.workspaceOpenFolder),
    openFile: () => ipcRenderer.invoke(IpcChannels.workspaceOpenFile),
    selectDirectory: () => ipcRenderer.invoke(IpcChannels.workspaceSelectDirectory),
    selectFile: () => ipcRenderer.invoke(IpcChannels.workspaceOpenFile),
    getCurrent: () => ipcRenderer.invoke(IpcChannels.workspaceGetCurrent),
    getRecents: () => ipcRenderer.invoke(IpcChannels.workspaceGetRecents),
    setCurrent: (dirPath: string) => ipcRenderer.invoke(IpcChannels.workspaceSetCurrent, dirPath),
    getTree: (rootPath?: string) => ipcRenderer.invoke(IpcChannels.workspaceGetTree, rootPath),
    readDirectory: (rootPath?: string) => ipcRenderer.invoke(IpcChannels.workspaceGetTree, rootPath),
    readFile: (filePath: string) => ipcRenderer.invoke(IpcChannels.workspaceReadFile, filePath),
    saveFile: (filePath: string, content: string, expected?: FileState) =>
      ipcRenderer.invoke(IpcChannels.workspaceSaveFile, filePath, content, expected),
    getFileState: (filePath: string) => ipcRenderer.invoke(IpcChannels.workspaceGetFileState, filePath),
    createEntry: (parentPath: string, name: string, type: 'file' | 'directory') =>
      ipcRenderer.invoke(IpcChannels.workspaceCreateEntry, parentPath, name, type),
    renameEntry: (entryPath: string, newName: string) =>
      ipcRenderer.invoke(IpcChannels.workspaceRenameEntry, entryPath, newName),
    deleteEntry: (entryPath: string) => ipcRenderer.invoke(IpcChannels.workspaceDeleteEntry, entryPath),
    onFileChanged: (listener) => {
      const wrapped = (_event: IpcRendererEvent, event: FileChangeEvent) => listener(event)
      ipcRenderer.on(IpcChannels.workspaceFileChanged, wrapped)
      return () => {
        ipcRenderer.off(IpcChannels.workspaceFileChanged, wrapped)
      }
    },
    onMenuOpenFolder: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on(IpcChannels.menuOpenFolder, wrapped)
      return () => {
        ipcRenderer.off(IpcChannels.menuOpenFolder, wrapped)
      }
    },
    onMenuOpenFile: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on(IpcChannels.menuOpenFile, wrapped)
      return () => {
        ipcRenderer.off(IpcChannels.menuOpenFile, wrapped)
      }
    },
    onMenuSaveFile: (listener) => {
      const wrapped = () => listener()
      ipcRenderer.on(IpcChannels.menuSaveFile, wrapped)
      return () => {
        ipcRenderer.off(IpcChannels.menuSaveFile, wrapped)
      }
    },
  },
  agent: {
    checkAuth: (agentId: AgentId): Promise<AgentAuthStatus> =>
      ipcRenderer.invoke(IpcChannels.agentCheckAuth, agentId),
    listModels: (agentId: AgentId): Promise<AgentModel[]> =>
      ipcRenderer.invoke(IpcChannels.agentListModels, agentId),
    createSession: (agentId: AgentId, options: CreateSessionOptions): Promise<AgentSession> =>
      ipcRenderer.invoke(IpcChannels.agentCreateSession, agentId, options),
    submitPrompt: (agentId: AgentId, options: SubmitPromptOptions): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.agentSubmitPrompt, agentId, options),
    cancel: (agentId: AgentId, sessionId: string, workspacePath?: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.agentCancel, agentId, sessionId, workspacePath),
    spawn: (request: RendererSpawnAgentRequest): Promise<Agent> =>
      ipcRenderer.invoke(IpcChannels.agentSpawn, request),
    list: (workflowId: string): Promise<Agent[]> =>
      ipcRenderer.invoke(IpcChannels.agentList, workflowId),
    inspect: (agentId: AgentId): Promise<Agent | null> =>
      ipcRenderer.invoke(IpcChannels.agentInspect, agentId),
    execute: (agentId: AgentId, prompt: string): Promise<Agent> =>
      ipcRenderer.invoke(IpcChannels.agentExecute, agentId, prompt),
    terminate: (agentId: AgentId): Promise<Agent> =>
      ipcRenderer.invoke(IpcChannels.agentTerminate, agentId),
    onEvent: (listener: (event: AgentEvent) => void) => {
      const wrapped = (_event: IpcRendererEvent, event: AgentEvent) => listener(event)
      ipcRenderer.on(IpcChannels.agentEvent, wrapped)
      return () => {
        ipcRenderer.off(IpcChannels.agentEvent, wrapped)
      }
    },
  },
  chat: {
    listSessions: (): Promise<ChatSessionSummary[]> => ipcRenderer.invoke(IpcChannels.chatListSessions),
    getSession: (sessionId: string): Promise<ChatSessionDetail | null> =>
      ipcRenderer.invoke(IpcChannels.chatGetSession, sessionId),
    getMessages: (sessionId: string): Promise<PersistedChatMessage[]> =>
      ipcRenderer.invoke(IpcChannels.chatGetMessages, sessionId),
    saveMessage: (input: SaveChatMessageInput): Promise<PersistedChatMessage> =>
      ipcRenderer.invoke(IpcChannels.chatSaveMessage, input),
  },
  model: {
    list: (providerId?: ProviderId): Promise<ModelCatalogEntry[]> =>
      ipcRenderer.invoke(IpcChannels.modelList, providerId),
    usage: (workflowId?: string): Promise<ModelUsageSummary> =>
      ipcRenderer.invoke(IpcChannels.modelUsage, workflowId),
  },
  worktree: {
    create: (input: CreateWorktreeInput): Promise<Worktree> =>
      ipcRenderer.invoke(IpcChannels.worktreeCreate, input),
    list: (): Promise<Worktree[]> => ipcRenderer.invoke(IpcChannels.worktreeList),
    inspect: (id: string): Promise<WorktreeInspection> =>
      ipcRenderer.invoke(IpcChannels.worktreeInspect, id),
    diff: (id: string): Promise<WorktreeDiff> => ipcRenderer.invoke(IpcChannels.worktreeDiff, id),
    cleanup: (id: string, input?: { force?: boolean; approvalId?: string }): Promise<Worktree> =>
      ipcRenderer.invoke(IpcChannels.worktreeCleanup, id, input),
  },
  execution: {
    start: (request: StartExecutionRequest): Promise<ExecutionJobView> =>
      ipcRenderer.invoke(IpcChannels.executionStart, request),
    status: (id: string): Promise<ExecutionJobView | null> =>
      ipcRenderer.invoke(IpcChannels.executionStatus, id),
    cancel: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.executionCancel, id),
  },
  workflow: {
    createPlan: (request) => invokeForge(IpcChannels.workflowCreatePlan, request),
    cancelPlanning: (request) => invokeForge(IpcChannels.workflowCancelPlanning, request),
    list: (request) => invokeForge(IpcChannels.workflowList, request),
    get: (request) => invokeForge(IpcChannels.workflowGet, request),
    getPlan: (request) => invokeForge(IpcChannels.workflowGetPlan, request),
    approvePlan: (request) => invokeForge(IpcChannels.workflowApprovePlan, request),
    rejectPlan: (request) => invokeForge(IpcChannels.workflowRejectPlan, request),
    startExecution: (request) => invokeForge(IpcChannels.workflowStartExecution, request),
    pause: (request) => invokeForge(IpcChannels.workflowPause, request),
    resume: (request) => invokeForge(IpcChannels.workflowResume, request),
    cancel: (request) => invokeForge(IpcChannels.workflowCancel, request),
    renewExecutionApproval: (request) => invokeForge(IpcChannels.workflowRenewExecutionApproval, request),
  },
  messages: {
    list: (request) => invokeForge(IpcChannels.messageList, request),
    listPage: (request) => invokeForge(IpcChannels.messageListPage, request),
  },
  profile: {
    list: (request) => invokeForge(IpcChannels.profileList, request),
    get: (request) => invokeForge(IpcChannels.profileGet, request),
    create: (request) => invokeForge(IpcChannels.profileCreate, request),
    update: (request) => invokeForge(IpcChannels.profileUpdate, request),
    duplicate: (request) => invokeForge(IpcChannels.profileDuplicate, request),
    archive: (request) => invokeForge(IpcChannels.profileArchive, request),
    versions: (request) => invokeForge(IpcChannels.profileVersions, request),
  },
  assignment: {
    suggest: (request) => invokeForge(IpcChannels.assignmentSuggest, request),
    assignManual: (request) => invokeForge(IpcChannels.assignmentAssignManual, request),
    acceptSuggestion: (request) => invokeForge(IpcChannels.assignmentAcceptSuggestion, request),
    autoAssign: (request) => invokeForge(IpcChannels.assignmentAutoAssign, request),
    setPolicy: (request) => invokeForge(IpcChannels.assignmentSetPolicy, request),
    getPolicy: (request) => invokeForge(IpcChannels.assignmentGetPolicy, request),
    revoke: (request) => invokeForge(IpcChannels.assignmentRevoke, request),
    list: (request) => invokeForge(IpcChannels.assignmentList, request),
  },
  project: {
    list: () => invokeForge(IpcChannels.projectList),
    register: () => invokeForge(IpcChannels.projectRegister),
  },
  // Task W: one explicit function per channel; arguments are validated again in main.
  verification: {
    getProfile: (request) => invokeForge(IpcChannels.verificationGetProfile, request),
    saveProfile: (request) => invokeForge(IpcChannels.verificationSaveProfile, request),
    approveProfile: (request) => invokeForge(IpcChannels.verificationApproveProfile, request),
  },
  task: {
    getDetail: (request) => invokeForge(IpcChannels.taskGetDetail, request),
    getDiff: (request) => invokeForge(IpcChannels.taskGetDiff, request),
    getLogs: (request) => invokeForge(IpcChannels.taskGetLogs, request),
    retry: (request) => invokeForge(IpcChannels.taskRetry, request),
  },
  integration: {
    get: (request) => invokeForge(IpcChannels.integrationGet, request),
    getDiff: (request) => invokeForge(IpcChannels.integrationGetDiff, request),
    reintegrate: (request) => invokeForge(IpcChannels.integrationReintegrate, request),
  },
  merge: {
    get: (request) => invokeForge(IpcChannels.mergeGet, request),
    approve: (request) => invokeForge(IpcChannels.mergeApprove, request),
    execute: (request) => invokeForge(IpcChannels.mergeExecute, request),
    reject: (request) => invokeForge(IpcChannels.mergeReject, request),
  },
  approval: {
    history: (request) => invokeForge(IpcChannels.approvalHistory, request ?? {}),
  },
  report: {
    get: (request) => invokeForge(IpcChannels.reportGet, request),
  },
  settings: {
    getStorageUsage: (forceRefresh = false) =>
      invokeForge<StorageUsageSnapshot>(IpcChannels.settingsGetStorageUsage, forceRefresh),
    previewCacheCleanup: () => invokeForge<CacheCleanupPreview>(IpcChannels.settingsPreviewCacheCleanup),
    clearCache: (request: ClearCacheRequest) =>
      invokeForge<CacheCleanupResult>(IpcChannels.settingsClearCache, request),
    getDefaultModel: () => invokeForge(IpcChannels.settingsGetDefaultModel),
    setDefaultModel: (request) => invokeForge(IpcChannels.settingsSetDefaultModel, request),
  },
  events: {
    onForgeEvent: (listener: (event: ForgeEvent) => void) => {
      const wrapped = (_event: IpcRendererEvent, event: ForgeEvent) => listener(event)
      ipcRenderer.on(IpcChannels.forgeEvent, wrapped)
      return () => {
        ipcRenderer.off(IpcChannels.forgeEvent, wrapped)
      }
    },
  },
}

contextBridge.exposeInMainWorld('forgeAI', api)
