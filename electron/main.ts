import { app, BrowserWindow, Menu, dialog, ipcMain, session } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { IpcChannels, type AppInfo } from '../src/shared/ipc'
import { ForgeErrorImpl } from '../src/shared/errors'
import { WorkspaceService } from './workspace'
import { AgentService } from './agent-service'
import { ChatHistoryService } from './chat-history-service'
import { OpencodeAdapter } from './agents/opencode'
import { AgentFactory } from './agents/agent-factory'
import { AgentRegistry } from './agents/agent-registry'
import { AgentRuntime } from './agents/agent-runtime'
import { LocalExecutionService } from './execution/local-execution-service'
import { WorktreeManager } from './execution/worktree-manager'
import { IpcArgs, validateArgs } from './ipc/validation'
import { registerWorkflowIpc, type IpcMainLike } from './ipc/workflow-ipc'
import { isPlannerProviderEvent } from './orchestration/create-plan-command'
import { createDialogConfirmation } from './orchestration/human-confirmation'
import { ModelGateway } from './models/model-gateway'
import { ProviderRegistry } from './models/provider-registry'
import { OpencodeRuntime, securityRecordToEvent } from './opencode/opencode-runtime'
import { TrustedSpawnRequestBuilder } from './orchestration/trusted-spawn-request-builder'
import { ApprovalService } from './security/approval-service'
import { promptForApproval } from './security/approval-prompt'
import { CommandPolicy } from './security/command-policy'
import { createForgeContext, disposeForgeContext } from './context'
import { AgentActivityRouter } from './ipc/agent-activity'
import { assertRendererAgentAccess } from './ipc/legacy-agent-access'
import { registerApprovalPrompts } from './ipc/approval-routing'
import { DefaultModelSettings } from './ipc/default-model-settings'
import { registerPipelineIpc } from './ipc/pipeline-ipc'
import { resolveUserDataOverride } from './ipc/user-data'
import { resolveRendererTarget } from './security/renderer-target'
import { assertRendererSender } from './security/renderer-sender'
import { createPipelineServices } from './orchestration/workflow-services'
import { OpencodeReviewer, type ReviewerAdapter } from './verification/opencode-reviewer'
import { createStorageUsageReader } from './observability/storage-usage'
import { createChromiumCacheCleanup } from './observability/chromium-cache-cleanup'
import type { AgentEvent } from '../src/shared/agent'
import { openBoundedTextLog } from './observability/bounded-text-log'

// Task W: FORGE_USER_DATA_DIR (absolute) redirects userData BEFORE anything
// below opens the database, the log or the OpenCode runtime. Used by smoke
// tests so they never touch the real %APPDATA%\Forge AI\forge.db.
const userDataOverride = resolveUserDataOverride(process.env)
if (userDataOverride) app.setPath('userData', userDataOverride)

// Recovery assumes that no other process is using this userData directory.
if (!app.requestSingleInstanceLock()) {
  app.exit(0)
  process.exit(0)
}

const logPath = path.join(app.getPath('userData'), 'electron-debug.log')
const diagnosticLog = openBoundedTextLog(logPath)

function debugLog(msg: string) {
  diagnosticLog.write(`[${new Date().toISOString()}] ${msg}`)
}

debugLog('Main process initialized')

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// The built directory structure
//
// ├─┬ dist          (renderer)
// │ └── index.html
// │
// ├─┬ dist-electron
// │ ├── main.js
// │ └── preload.mjs
//
process.env.APP_ROOT = path.join(__dirname, '..')

// Packaged apps must never load a renderer URL from process environment. The
// preload bridge has privileged IPC access, so only unpackaged loopback dev
// servers may be selected here.
const rendererTarget = resolveRendererTarget(app.isPackaged, process.env['VITE_DEV_SERVER_URL'])
export const VITE_DEV_SERVER_URL = rendererTarget.kind === 'dev-server' ? rendererTarget.url : undefined
const isDevelopment = !!VITE_DEV_SERVER_URL
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')
const rendererEntry = path.join(RENDERER_DIST, 'index.html')
const rendererDocument = rendererTarget.kind === 'dev-server' ? new URL(rendererTarget.url) : pathToFileURL(rendererEntry)
rendererDocument.hash = ''

process.env.VITE_PUBLIC = isDevelopment ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST

/**
 * Security posture (Forge AI spec §9), configured ONCE and reported verbatim
 * to the renderer via `forge:app:get-info` so the settings screen shows the
 * real runtime state rather than aspirational copy.
 */
const SECURITY_STATUS: AppInfo['security'] = {
  contextIsolationEnabled: true,
  sandboxEnabled: true,
  nodeIntegrationEnabled: false,
  ipcChannels: Object.values(IpcChannels),
}

let win: BrowserWindow | null = null
const userDataPath = app.getPath('userData')
const readStorageUsage = createStorageUsageReader()
const chromiumCacheCleanup = createChromiumCacheCleanup({
  getCacheSize: () => session.defaultSession.getCacheSize(),
  clearCache: () => session.defaultSession.clearCache(),
  onCleared: () => readStorageUsage.invalidate(userDataPath),
})
const forge = createForgeContext(userDataPath)
const chatHistoryService = new ChatHistoryService(forge.repositories.chatHistory)
const workspaceService = new WorkspaceService({
  userDataPath,
  getWindow: () => win,
  dialogs: {
    showOpenDialog: (options, parent) =>
      parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options),
    showMessageBox: (options, parent) =>
      parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
  },
})
const modelGateway = new ModelGateway(
  new ProviderRegistry(),
  forge.repositories.modelSessions,
  forge.events,
  forge.logger
)
// M5.2-G: Forge owns its OpenCode server. Credentials, the permission mediator
// and Forge-owned tools all live here in the main process; the renderer never
// sees them. This is application-level enforcement, not OS sandboxing.
const opencodeRuntime = new OpencodeRuntime({
  rootDirectory: path.join(userDataPath, 'opencode'),
  repositories: forge.repositories,
  recordSecurity: (record) => {
    forge.logger.warn('security:opencode', {
      kind: record.kind,
      permission: record.permission,
      profile: record.binding?.profile ?? null,
      agentId: record.binding?.agentId ?? null,
    })
    forge.events.emit(securityRecordToEvent(record))
  },
  recordToolAudit: (record) => {
    forge.events.emit({
      type: 'agent:tool_audit',
      workflowId: record.workflowId,
      taskId: record.taskId,
      agentId: record.agentId,
      correlationId: record.attemptId,
      payload: {
        callId: record.callId,
        tool: record.tool,
        status: record.status,
        path: record.path,
        commandLabel: record.commandLabel,
        approvalId: record.approvalId,
        failureCode: record.failureCode,
      },
    })
  },
  onMessageCreated: (message) => {
    forge.events.emit({
      type: 'message:received',
      workflowId: message.workflowId,
      agentId: message.receiverId,
      taskId: message.taskId,
      payload: {
        messageId: message.id,
        senderId: message.senderId,
        receiverId: message.receiverId,
        type: message.type,
      },
    })
  },
})
const opencodeAdapter = new OpencodeAdapter((event) => modelGateway.ingestProviderEvent(event), opencodeRuntime)
modelGateway.getRegistry().register(opencodeAdapter)
const agentService = new AgentService(() => win, modelGateway, chatHistoryService)

// Task W: the independent reviewer runs on the hardened OpenCode stack (read-only
// `chat` profile rooted at the task worktree). Its sessions are Forge-internal:
// their raw output never leaves main.
const reviewerSessions = new Set<string>()
const reviewerListeners = new Set<(event: AgentEvent) => void>()
const reviewerAdapter: ReviewerAdapter = {
  createSession: async (options) => {
    const session = await opencodeAdapter.createSession(options)
    reviewerSessions.add(session.id)
    return session
  },
  submitPrompt: (options) => opencodeAdapter.submitPrompt(options),
  cancel: (sessionId) => opencodeAdapter.cancel(sessionId),
}
const activityRouter = new AgentActivityRouter({
  sendActivity: (event) => {
    if (win && !win.isDestroyed()) win.webContents.send(IpcChannels.forgeEvent, event)
  },
  sendChat: (event) => agentService.broadcastEvent(event),
  isInternalSession: (sessionId) => reviewerSessions.has(sessionId),
})
modelGateway.setEventSink((event) => {
  for (const listener of reviewerListeners) {
    try {
      listener(event)
    } catch {
      // a reviewer listener failure never affects routing
    }
  }
  // Planner output is dropped (only the validated plan reaches the renderer),
  // reviewer output stays in main, worker (task agent) events become bounded,
  // redacted agent:activity events, and chat events go to the chat view.
  if (isPlannerProviderEvent(event)) return
  activityRouter.route(event)
})
const agentRegistry = new AgentRegistry()
const agentFactory = new AgentFactory(forge.repositories, modelGateway, forge.events, forge.logger)
const trustedSpawnRequestBuilder = new TrustedSpawnRequestBuilder(forge.repositories)

// M4 composition root: security services are shared by the runtime and IPC
// handlers so authorization is enforced in exactly one place (the main process).
const artifactDirectory = path.join(userDataPath, 'artifacts')
const approvalService = new ApprovalService(forge.repositories, forge.events)
const commandPolicy = new CommandPolicy(approvalService)
// Plan approval, execution start, running-workflow assignment changes, task
// retry, verification-profile and merge approvals are confirmed by the human in
// a native dialog owned by main; the renderer can only ask.
const humanConfirmation = createDialogConfirmation(
  (options, parent) => (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)),
  () => (win && !win.isDestroyed() ? win : null)
)
const defaultModelSettings = new DefaultModelSettings(userDataPath, modelGateway)
const worktreeManager = new WorktreeManager({
  repositories: forge.repositories,
  events: forge.events,
  logger: forge.logger,
  approvals: approvalService,
  rootDirectory: path.join(artifactDirectory, 'worktrees'),
})
const localExecutionService = new LocalExecutionService({
  repositories: forge.repositories,
  events: forge.events,
  logger: forge.logger,
  approvals: approvalService,
  policy: commandPolicy,
  artifactDirectory,
})

const agentRuntime = new AgentRuntime(
  forge.repositories,
  agentRegistry,
  agentFactory,
  modelGateway,
  forge.events,
  forge.logger,
  {
    worktreeManager,
    executionService: localExecutionService,
    commandPolicy,
  }
)
// Agent commands requested through the Forge run_command tool take the same
// CommandPolicy -> ApprovalService -> LocalExecutionService path as every other command.
opencodeRuntime.setCommandRunner((agentId, command, options) => agentRuntime.runCommand(agentId, command, options))
const heartbeatSweep = setInterval(() => agentRuntime.sweepStale(), 30_000)

// Task W composition: B+C workflow services + the REAL execution core
// (createExecutionServices: AgentTaskExecutor, WorktreeManagerProvisioner, D1
// assignment lookup, B+C plan approval gate, ExecutionStartGate checked before
// every claim) + F verification / integration / merge + the PipelineCoordinator.
// Startup recovery and orphan reaping run inside createPipelineServices BEFORE
// the scheduler exists; the monitor and the coordinator start in whenReady.
// Called exactly once, before any agent can be spawned.
const pipelineServices = createPipelineServices({
  context: forge,
  gateway: modelGateway,
  confirmation: humanConfirmation,
  plannerModelId: () => defaultModelSettings.getOpenCodeModelId(),
  runtime: agentRuntime,
  models: modelGateway,
  worktreeManager,
  execution: localExecutionService,
  commandPolicy,
  approvals: approvalService,
  reviewer: {
    review: (request) => {
      return new OpencodeReviewer({
        adapter: reviewerAdapter,
        subscribe: (listener) => {
          reviewerListeners.add(listener)
          return () => reviewerListeners.delete(listener)
        },
        modelId: defaultModelSettings.getOpenCodeModelId(),
      }).review(request)
    },
  },
  defaultModel: defaultModelSettings.liveRef(),
  securityMonitor: opencodeRuntime.mediator,
  artifactDirectory: path.join(artifactDirectory, 'verification'),
})
const workflowServices = pipelineServices

forge.events.on('*', (event) => win?.webContents.send(IpcChannels.forgeEvent, event))

// Approvals are decided only here, in the trusted main process. The renderer
// still receives the read-only approval event for display, but exposing a
// decide API would let a compromised renderer approve its own actions. Command
// approvals raised by task agents (run_command) take exactly this path; F's
// quiet verifier approvals (requestedBy "verifier:…") are skipped.
const disposeApprovalPrompts = registerApprovalPrompts({
  events: forge.events,
  approvals: forge.repositories.approvals,
  prompt: (approval) => promptForApproval(approval, dialog, win),
  decide: (approval, decision) => {
    approvalService.decide(approval.id, decision, 'user', null, approval.actionPayloadHash)
  },
  onError: (error) => debugLog(`approval prompt failed: ${error instanceof Error ? error.message : String(error)}`),
})

function isSameDirectory(a: string, b: string): boolean {
  try {
    const left = fs.realpathSync.native(path.resolve(a))
    const right = fs.realpathSync.native(path.resolve(b))
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
  } catch {
    return false
  }
}

const pendingRendererCalls = new Set<Promise<unknown>>()
let acceptingRendererCalls = true
let pipelineStartup: Promise<unknown> | undefined

const rendererIpc: IpcMainLike = {
  handle(channel, listener) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!acceptingRendererCalls) throw new ForgeErrorImpl('CONFLICT', 'Forge is closing.')
      const call = Promise.resolve().then(() => {
        assertRendererSender(event, win, rendererDocument)
        return listener(event, ...args)
      })
      pendingRendererCalls.add(call)
      return call.finally(() => pendingRendererCalls.delete(call))
    })
  },
}

function registerIpcHandlers() {
  // Application info (used by the settings screen + status bar).
  rendererIpc.handle(IpcChannels.appGetInfo, (): AppInfo => ({
    version: app.getVersion(),
    electronVersion: process.versions.electron ?? 'unknown',
    platform: process.platform,
    isDevelopment,
    security: SECURITY_STATUS,
  }))
  rendererIpc.handle(IpcChannels.settingsGetStorageUsage, (_event, forceRefresh: unknown) =>
    readStorageUsage(userDataPath, forceRefresh === true)
  )
  rendererIpc.handle(IpcChannels.settingsPreviewCacheCleanup, (_event, ...args: unknown[]) => {
    validateArgs(IpcArgs.settingsPreviewCacheCleanup, args, IpcChannels.settingsPreviewCacheCleanup)
    return chromiumCacheCleanup.preview()
  })
  rendererIpc.handle(IpcChannels.settingsClearCache, (_event, ...args: unknown[]) => {
    const [request] = validateArgs(IpcArgs.settingsClearCache, args, IpcChannels.settingsClearCache)
    return chromiumCacheCleanup.clear(request.previewId)
  })

  // Workspace controls — every argument is validated at the trust boundary.
  rendererIpc.handle(IpcChannels.workspaceOpenFolder, () => workspaceService.openFolder())
  rendererIpc.handle(IpcChannels.workspaceOpenFile, () => workspaceService.openFile())
  rendererIpc.handle(IpcChannels.workspaceReadFile, (_event, ...args: unknown[]) => {
    const [filePath] = validateArgs(IpcArgs.readFile, args, IpcChannels.workspaceReadFile)
    return workspaceService.readFile(filePath)
  })
  rendererIpc.handle(IpcChannels.workspaceSaveFile, (_event, ...args: unknown[]) => {
    const [filePath, content, expected] = validateArgs(IpcArgs.saveFile, args, IpcChannels.workspaceSaveFile)
    return workspaceService.saveFile(filePath, content, expected)
  })
  rendererIpc.handle(IpcChannels.workspaceGetFileState, (_event, ...args: unknown[]) => {
    const [filePath] = validateArgs(IpcArgs.getFileState, args, IpcChannels.workspaceGetFileState)
    return workspaceService.getFileState(filePath)
  })
  rendererIpc.handle(IpcChannels.workspaceCreateEntry, (_event, ...args: unknown[]) => {
    const [parentPath, name, type] = validateArgs(IpcArgs.createEntry, args, IpcChannels.workspaceCreateEntry)
    return workspaceService.createEntry(parentPath, name, type)
  })
  rendererIpc.handle(IpcChannels.workspaceRenameEntry, (_event, ...args: unknown[]) => {
    const [entryPath, newName] = validateArgs(IpcArgs.renameEntry, args, IpcChannels.workspaceRenameEntry)
    return workspaceService.renameEntry(entryPath, newName)
  })
  rendererIpc.handle(IpcChannels.workspaceDeleteEntry, (_event, ...args: unknown[]) => {
    const [entryPath] = validateArgs(IpcArgs.deleteEntry, args, IpcChannels.workspaceDeleteEntry)
    return workspaceService.deleteEntry(entryPath)
  })
  rendererIpc.handle(IpcChannels.workspaceSelectDirectory, () => workspaceService.selectDirectory())
  rendererIpc.handle(IpcChannels.workspaceGetCurrent, () => workspaceService.getWorkspaceInfo())
  rendererIpc.handle(IpcChannels.workspaceGetRecents, (_event, ...args: unknown[]) => {
    validateArgs(IpcArgs.getRecents, args, IpcChannels.workspaceGetRecents)
    return workspaceService.getRecentPaths()
  })
  rendererIpc.handle(IpcChannels.workspaceSetCurrent, (_event, ...args: unknown[]) => {
    const [dirPath] = validateArgs(IpcArgs.setCurrent, args, IpcChannels.workspaceSetCurrent)
    return workspaceService.setCurrent(dirPath)
  })
  rendererIpc.handle(IpcChannels.workspaceGetTree, (_event, ...args: unknown[]) => {
    const [customRoot] = validateArgs(IpcArgs.getTree, args, IpcChannels.workspaceGetTree)
    return workspaceService.getTree(customRoot)
  })

  // Agent controls — provider-level facade; dynamic agents arrive in M3.
  rendererIpc.handle(IpcChannels.agentCheckAuth, (_event, ...args: unknown[]) => {
    const [agentId] = validateArgs(IpcArgs.checkAuth, args, IpcChannels.agentCheckAuth)
    return agentService.checkAuth(agentId)
  })
  rendererIpc.handle(IpcChannels.agentListModels, (_event, ...args: unknown[]) => {
    const [agentId] = validateArgs(IpcArgs.listModels, args, IpcChannels.agentListModels)
    return agentService.listModels(agentId)
  })
  rendererIpc.handle(IpcChannels.agentCreateSession, (_event, ...args: unknown[]) => {
    const [agentId, options] = validateArgs(IpcArgs.createSession, args, IpcChannels.agentCreateSession)
    // The chat session's readable root is the workspace main itself has open,
    // never an arbitrary directory named by the renderer.
    const current = workspaceService.getWorkspaceInfo()
    if (!current || !isSameDirectory(current.path, options.workspacePath)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Chat sessions can only be created for the open workspace.')
    }
    return agentService.createSession(agentId, { ...options, workspacePath: current.path })
  })
  rendererIpc.handle(IpcChannels.agentSubmitPrompt, (_event, ...args: unknown[]) => {
    const [agentId, options] = validateArgs(IpcArgs.submitPrompt, args, IpcChannels.agentSubmitPrompt)
    return agentService.submitPrompt(agentId, options)
  })
  rendererIpc.handle(IpcChannels.agentCancel, (_event, ...args: unknown[]) => {
    const [agentId, sessionId, workspacePath] = validateArgs(IpcArgs.cancel, args, IpcChannels.agentCancel)
    return agentService.cancel(agentId, sessionId, workspacePath)
  })

  // Persisted chat history — every argument is validated at the trust boundary.
  rendererIpc.handle(IpcChannels.chatListSessions, () => chatHistoryService.listSessions())
  rendererIpc.handle(IpcChannels.chatGetSession, (_event, ...args: unknown[]) => {
    const [sessionId] = validateArgs(IpcArgs.chatGetSession, args, IpcChannels.chatGetSession)
    const session = chatHistoryService.getSession(sessionId)
    return session ? { ...session, messages: chatHistoryService.getMessages(sessionId) } : null
  })
  rendererIpc.handle(IpcChannels.chatGetMessages, (_event, ...args: unknown[]) => {
    const [sessionId] = validateArgs(IpcArgs.chatGetMessages, args, IpcChannels.chatGetMessages)
    return chatHistoryService.getMessages(sessionId)
  })
  rendererIpc.handle(IpcChannels.chatSaveMessage, (_event, ...args: unknown[]) => {
    const [input] = validateArgs(IpcArgs.chatSaveMessage, args, IpcChannels.chatSaveMessage)
    return chatHistoryService.saveMessage(input)
  })

  // Dynamic agent runtime channels — every argument is validated at the trust boundary.
  rendererIpc.handle(IpcChannels.agentSpawn, (_event, ...args: unknown[]) => {
    const [intent] = validateArgs(IpcArgs.agentSpawn, args, IpcChannels.agentSpawn)
    // Renderer supplies intent only; cwd, profile, model, and limits are rebuilt
    // here from trusted persisted workflow/project state and built-in profiles.
    return agentRuntime.spawn(trustedSpawnRequestBuilder.build(intent))
  })
  rendererIpc.handle(IpcChannels.agentList, (_event, ...args: unknown[]) => {
    const [workflowId] = validateArgs(IpcArgs.agentList, args, IpcChannels.agentList)
    return agentRuntime.list(workflowId)
  })
  rendererIpc.handle(IpcChannels.agentInspect, (_event, ...args: unknown[]) => {
    const [agentId] = validateArgs(IpcArgs.agentInspect, args, IpcChannels.agentInspect)
    return agentRuntime.get(agentId)
  })
  rendererIpc.handle(IpcChannels.agentExecute, (_event, ...args: unknown[]) => {
    const [agentId, prompt] = validateArgs(IpcArgs.agentExecute, args, IpcChannels.agentExecute)
    assertRendererAgentAccess(forge.repositories.agents, agentId)
    return agentRuntime.execute(agentId, prompt)
  })
  rendererIpc.handle(IpcChannels.agentTerminate, (_event, ...args: unknown[]) => {
    const [agentId] = validateArgs(IpcArgs.agentTerminate, args, IpcChannels.agentTerminate)
    assertRendererAgentAccess(forge.repositories.agents, agentId)
    return agentRuntime.terminate(agentId)
  })

  // Model gateway channels — provider catalog and persisted usage.
  rendererIpc.handle(IpcChannels.modelList, (_event, ...args: unknown[]) => {
    const [providerId] = validateArgs(IpcArgs.modelList, args, IpcChannels.modelList)
    return modelGateway.listModels(providerId)
  })
  rendererIpc.handle(IpcChannels.modelUsage, (_event, ...args: unknown[]) => {
    const [workflowId] = validateArgs(IpcArgs.modelUsage, args, IpcChannels.modelUsage)
    return modelGateway.getUsage(workflowId)
  })

  // Worktree channels — paths and git operations stay inside WorktreeManager.
  rendererIpc.handle(IpcChannels.worktreeCreate, (_event, ...args: unknown[]) => {
    const [input] = validateArgs(IpcArgs.worktreeCreate, args, IpcChannels.worktreeCreate)
    return worktreeManager.create(input)
  })
  rendererIpc.handle(IpcChannels.worktreeList, (_event, ...args: unknown[]) => {
    validateArgs(IpcArgs.worktreeList, args, IpcChannels.worktreeList)
    return worktreeManager.list()
  })
  rendererIpc.handle(IpcChannels.worktreeInspect, (_event, ...args: unknown[]) => {
    const [worktreeId] = validateArgs(IpcArgs.worktreeInspect, args, IpcChannels.worktreeInspect)
    return worktreeManager.inspect(worktreeId)
  })
  rendererIpc.handle(IpcChannels.worktreeDiff, (_event, ...args: unknown[]) => {
    const [worktreeId] = validateArgs(IpcArgs.worktreeDiff, args, IpcChannels.worktreeDiff)
    return worktreeManager.getDiff(worktreeId)
  })
  rendererIpc.handle(IpcChannels.worktreeCleanup, (_event, ...args: unknown[]) => {
    const [worktreeId, input] = validateArgs(IpcArgs.worktreeCleanup, args, IpcChannels.worktreeCleanup)
    return worktreeManager.requestCleanup(worktreeId, input ?? {})
  })

  // Execution channels — all starts are routed through AgentRuntime so scope,
  // heartbeat and lifecycle handling cannot be bypassed by a raw service call.
  rendererIpc.handle(IpcChannels.executionStart, async (_event, ...args: unknown[]) => {
    const [request] = validateArgs(IpcArgs.executionStart, args, IpcChannels.executionStart)
    if (!request.agentId) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'agentId is required for execution.', { request })
    }
    assertRendererAgentAccess(forge.repositories.agents, request.agentId)
    return agentRuntime.runCommand(request.agentId, request.command, {
      tool: request.tool,
      timeoutMs: request.timeoutMs,
      ...(request.approvalId ? { approvalId: request.approvalId } : {}),
    })
  })
  rendererIpc.handle(IpcChannels.executionStatus, (_event, ...args: unknown[]) => {
    const [executionId] = validateArgs(IpcArgs.executionStatus, args, IpcChannels.executionStatus)
    return localExecutionService.get(executionId)
  })
  rendererIpc.handle(IpcChannels.executionCancel, (_event, ...args: unknown[]) => {
    const [executionId] = validateArgs(IpcArgs.executionCancel, args, IpcChannels.executionCancel)
    const execution = forge.repositories.executions.getById(executionId)
    if (execution?.agentId) assertRendererAgentAccess(forge.repositories.agents, execution.agentId)
    agentRuntime.cancelExecution(executionId)
  })

  // Workflow / plan / profile / assignment / project channels (M5.2-H). Each
  // channel has an explicit handler with a strict zod tuple (IpcArgs) and
  // structured ForgeError mapping; see electron/ipc/workflow-ipc.ts.
  registerWorkflowIpc(rendererIpc, {
    services: workflowServices,
    repositories: forge.repositories,
    // Project registration reuses the workspace folder-picker flow; the
    // renderer never sends a raw path.
    pickProjectDirectory: async () => (await workspaceService.openFolder())?.workspace.path ?? null,
    log: (event, fields) => forge.logger.warn(event, fields),
  })

  // Task W channels (verification / task detail / integration / merge /
  // approvals / report / settings); see electron/ipc/pipeline-ipc.ts.
  registerPipelineIpc(rendererIpc, {
    services: pipelineServices,
    repositories: forge.repositories,
    confirmation: humanConfirmation,
    settings: defaultModelSettings,
    events: forge.events,
    log: (event, fields) => forge.logger.warn(event, fields),
  })
}

const SHUTDOWN_TIMEOUT_MS = 15_000
let shutdownPromise: Promise<void> | null = null

/**
 * Stop new calls and wait for every database user before a clean close.
 * If a producer stalls, exit the process with SQLite still open so a
 * pending callback cannot run against a closed connection.
 */
function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise
  acceptingRendererCalls = false
  shutdownPromise = (async () => {
    clearInterval(heartbeatSweep)
    disposeApprovalPrompts()
    activityRouter.dispose()

    const pipeline = pipelineServices.dispose()
    const steps = Promise.allSettled([
      pipeline,
      localExecutionService.dispose(),
      workspaceService.dispose(),
      agentService.dispose(),
      opencodeRuntime.dispose(),
      pipelineStartup,
      ...pendingRendererCalls,
    ])
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      steps,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SHUTDOWN_TIMEOUT_MS)
      }),
    ])
    if (timer) clearTimeout(timer)
    if (settled === null) {
      opencodeRuntime.forceStop('Forge shutdown timed out.')
      debugLog('Shutdown timed out with active work.')
      return
    }
    // A rejected pipeline or resource shutdown cannot prove it drained.
    if (settled.slice(0, 5).some((result) => result.status === 'rejected')) {
      opencodeRuntime.forceStop('Forge shutdown failed.')
      debugLog('A resource failed to shut down cleanly.')
      return
    }
    disposeForgeContext(forge)
  })()
  return shutdownPromise
}

function setupApplicationMenu() {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Folder...',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            win?.webContents.send(IpcChannels.menuOpenFolder)
          },
        },
        {
          label: 'Open File...',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => {
            win?.webContents.send(IpcChannels.menuOpenFile)
          },
        },
        {
          label: 'Save',
          accelerator: 'CmdOrCtrl+S',
          click: () => {
            win?.webContents.send(IpcChannels.menuSaveFile)
          },
        },
        { type: 'separator' as const },
        isMac ? { role: 'close' as const } : { role: 'quit' as const },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' as const },
        { role: 'redo' as const },
        { type: 'separator' as const },
        { role: 'cut' as const },
        { role: 'copy' as const },
        { role: 'paste' as const },
        { role: 'selectAll' as const },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' as const },
        { role: 'forceReload' as const },
        { role: 'toggleDevTools' as const },
        { type: 'separator' as const },
        { role: 'resetZoom' as const },
        { role: 'zoomIn' as const },
        { role: 'zoomOut' as const },
        { type: 'separator' as const },
        { role: 'togglefullscreen' as const },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' as const },
        { role: 'zoom' as const },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [{ role: 'close' as const }]),
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About Forge AI',
          click: () => {
            if (win) {
              dialog.showMessageBox(win, {
                type: 'info',
                title: 'About Forge AI',
                message: `Forge AI v${app.getVersion()}`,
                detail:
                  'Local-first, open-source desktop AI coding environment for Windows.\nElectron ' +
                  (process.versions.electron ?? ''),
              })
            }
          },
        },
      ],
    },
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

function createWindow() {
  debugLog('createWindow called')
  const iconPath = path.join(process.env.VITE_PUBLIC, 'forge.png')

  // Keep native OS window frame intact — frame: true provides native OS window controls
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    frame: true,
    show: true,
    center: true,
    backgroundColor: '#0e1013',
    icon: iconPath,
    title: 'Forge AI',
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      // §9 mandatory hardening — explicit instead of relying on defaults.
      contextIsolation: true, // renderer globals isolated from preload/main
      nodeIntegration: false, // no Node access in renderer
      nodeIntegrationInWorker: false,
      sandbox: true, // Chromium sandbox for the renderer
    },
  })

  debugLog(`BrowserWindow created. ID: ${win.id}`)
  win.center()
  win.setAlwaysOnTop(true)
  win.show()
  win.focus()
  setTimeout(() => {
    win?.setAlwaysOnTop(false)
  }, 1000)

  // Navigation guards (§9): no popups, no in-page navigation to remote pages.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  win.webContents.on('did-finish-load', () => {
    debugLog('webContents did-finish-load')
    win?.show()
    win?.focus()
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    debugLog(`webContents did-fail-load: ${errorCode} - ${errorDescription}`)
  })

  if (rendererTarget.kind === 'dev-server') {
    debugLog(`Loading dev URL: ${rendererTarget.url}`)
    win.loadURL(rendererTarget.url)
  } else {
    debugLog(`Loading file: ${rendererEntry}`)
    win.loadFile(rendererEntry)
  }
}

// Every quit path (File > Quit, Ctrl+Q, OS logoff) emits before-quit, not
// necessarily window-all-closed. Prevent the default once, finish the bounded
// shutdown, then exit. `shutdownPromise` makes this run exactly once.
let quitHandled = false
app.on('before-quit', (event) => {
  // Keep a second quit signal from bypassing the still-running shutdown.
  event.preventDefault()
  if (quitHandled) return
  quitHandled = true
  void shutdown().finally(() => app.exit())
})

// Close the window on macOS without disposing: the app stays active there
// until the user explicitly quits (before-quit above).
app.on('window-all-closed', () => {
  win = null
  if (process.platform !== 'darwin') app.quit()
})

app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.whenReady().then(() => {
  debugLog('app.whenReady resolved')
  setupApplicationMenu()
  registerIpcHandlers()
  createWindow()
  // Starts the stuck-attempt monitor and the pipeline coordinator (re-drives
  // persisted verification / integration work) and re-ticks running workflows.
  pipelineStartup = pipelineServices.start().catch((error: unknown) => debugLog(`pipeline start failed: ${String(error)}`))
})
