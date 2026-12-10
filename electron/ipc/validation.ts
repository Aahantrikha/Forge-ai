import { z } from 'zod'
import {
  AcceptSuggestionRequestSchema,
  AgentIdSchema,
  ApprovalHistoryRequestSchema,
  ApprovalIdSchema,
  ApprovePlanRequestSchema,
  ApproveVerificationProfileRequestSchema,
  MergeRejectRequestSchema,
  ProjectRefSchema,
  SaveVerificationProfileRequestSchema,
  SetDefaultModelRequestSchema,
  TaskDiffRequestSchema,
  TaskLogsRequestSchema,
  TaskRefSchema,
  AssignManualRequestSchema,
  AssignmentListRequestSchema,
  AssignmentSuggestRequestSchema,
  AutoAssignRequestSchema,
  CreatePlanCommandRequestSchema,
  ExecutionKindSchema,
  GetAssignmentPolicyRequestSchema,
  IdSchema,
  ProfileCreateRequestSchema,
  ProfileDuplicateRequestSchema,
  ProfileGetRequestSchema,
  ProfileListRequestSchema,
  ProfileRefSchema,
  ProfileUpdateRequestSchema,
  RejectPlanRequestSchema,
  RendererSpawnAgentRequestSchema,
  RevokeAssignmentRequestSchema,
  SetAssignmentPolicyRequestSchema,
  StructuredCommandSchema,
  TaskIdSchema,
  WorkflowDecisionRequestSchema,
  WorkflowIdSchema,
  WorkflowListRequestSchema,
  WorkflowRefSchema,
  ListAgentMessagePageRequestSchema,
  ListAgentMessagesRequestSchema,
} from '../../src/shared/domain'

export const FilePathSchema = z.string().min(1)
export const FileContentSchema = z.string()
export const DirectoryPathSchema = z.string().min(1)
export const FileNameSchema = z.string().min(1).max(255)
export const FileStateSchema = z.object({
  path: z.string().min(1),
  size: z.number().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  hash: z.string().min(1),
})
export const SessionIdSchema = z.string().min(1)
export const WorkflowIdArgSchema = z.string().min(1)
export const PromptSchema = z.string().min(1)

export const ProviderIdArgSchema = z.enum(['opencode', 'codex', 'gemini'])
export const EntryTypeArgSchema = z.enum(['file', 'directory'])

/** Paths crossing IPC are untrusted: reject null bytes and `..` traversal segments. */
const PATH_TRAVERSAL_PATTERN = /(^|[\\/])\.\.([\\/]|$)/
export const SafePathSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => !value.includes('\0') && !PATH_TRAVERSAL_PATTERN.test(value),
    'Path contains a null byte or traversal segment.'
  )

const SafeRefSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes('\0') && !PATH_TRAVERSAL_PATTERN.test(value), 'Unsafe git reference.')

export const CreateSessionOptionsSchema = z.object({
  workspacePath: DirectoryPathSchema,
  modelId: z.string().min(1).optional(),
  title: z.string().optional(),
})

export const SubmitPromptOptionsSchema = z.object({
  sessionId: SessionIdSchema,
  prompt: PromptSchema,
  modelId: z.string().min(1).optional(),
  workspacePath: DirectoryPathSchema,
})

export const ChatRoleSchema = z.enum(['user', 'assistant'])
export const PersistedChatMessageStatusSchema = z.enum(['done', 'aborted', 'error'])

export const SaveChatMessageSchema = z
  .object({
    id: SessionIdSchema,
    sessionId: SessionIdSchema,
    role: ChatRoleSchema,
    content: z.string(),
    status: PersistedChatMessageStatusSchema,
    error: z.string().optional(),
    createdAt: z.number().int().nonnegative().optional(),
  })
  .strict()

export const CreateWorktreeInputSchema = z
  .object({
    workflowId: WorkflowIdSchema.nullable().optional(),
    agentId: AgentIdSchema.nullable().optional(),
    taskId: TaskIdSchema.nullable().optional(),
    sourceRepository: SafePathSchema,
    branch: SafeRefSchema.optional(),
    baseRef: SafeRefSchema.optional(),
  })
  .strict()

export const CleanupWorktreeInputSchema = z
  .object({
    force: z.boolean().optional(),
    approvalId: ApprovalIdSchema.optional(),
  })
  .strict()

export const StartExecutionRequestSchema = z
  .object({
    workflowId: WorkflowIdSchema,
    taskId: TaskIdSchema.nullable().optional(),
    agentId: AgentIdSchema,
    worktreeId: IdSchema.nullable().optional(),
    kind: ExecutionKindSchema,
    command: StructuredCommandSchema.extend({ cwd: SafePathSchema }).strict(),
    tool: z.enum(['execute_command', 'run_tests']),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
    approvalId: ApprovalIdSchema.optional(),
  })
  .strict()

export const IpcArgs = {
  readFile: z.tuple([FilePathSchema]),
  saveFile: z.tuple([FilePathSchema, FileContentSchema, FileStateSchema.optional()]),
  getFileState: z.tuple([FilePathSchema]),
  createEntry: z.tuple([DirectoryPathSchema, FileNameSchema, EntryTypeArgSchema]),
  renameEntry: z.tuple([FilePathSchema, FileNameSchema]),
  deleteEntry: z.tuple([FilePathSchema]),
  setCurrent: z.tuple([DirectoryPathSchema]),
  getRecents: z.tuple([]),
  getTree: z.tuple([DirectoryPathSchema.optional()]),
  checkAuth: z.tuple([ProviderIdArgSchema]),
  listModels: z.tuple([ProviderIdArgSchema]),
  createSession: z.tuple([ProviderIdArgSchema, CreateSessionOptionsSchema]),
  submitPrompt: z.tuple([ProviderIdArgSchema, SubmitPromptOptionsSchema]),
  cancel: z.tuple([ProviderIdArgSchema, SessionIdSchema, DirectoryPathSchema.optional()]),
  chatListSessions: z.tuple([]),
  chatGetSession: z.tuple([SessionIdSchema]),
  chatGetMessages: z.tuple([SessionIdSchema]),
  chatSaveMessage: z.tuple([SaveChatMessageSchema]),
  agentSpawn: z.tuple([RendererSpawnAgentRequestSchema]),
  agentList: z.tuple([WorkflowIdArgSchema]),
  agentInspect: z.tuple([AgentIdSchema]),
  agentExecute: z.tuple([AgentIdSchema, PromptSchema]),
  agentTerminate: z.tuple([AgentIdSchema]),
  modelList: z.tuple([ProviderIdArgSchema.optional()]),
  modelUsage: z.tuple([WorkflowIdArgSchema.optional()]),

  // Worktree channels (M4)
  worktreeCreate: z.tuple([CreateWorktreeInputSchema]),
  worktreeList: z.tuple([]),
  worktreeInspect: z.tuple([IdSchema]),
  worktreeDiff: z.tuple([IdSchema]),
  worktreeCleanup: z.tuple([IdSchema, CleanupWorktreeInputSchema.optional()]),

  // Execution channels (M4)
  executionStart: z.tuple([StartExecutionRequestSchema]),
  executionStatus: z.tuple([IdSchema]),
  executionCancel: z.tuple([IdSchema]),

  // Workflow / plan channels (M5.2-H). Every request object is strict: the
  // renderer cannot add a path, profile, model, limits, actor or policy.
  workflowCreatePlan: z.tuple([CreatePlanCommandRequestSchema]),
  workflowCancelPlanning: z.tuple([WorkflowRefSchema]),
  workflowList: z.tuple([WorkflowListRequestSchema.optional()]),
  workflowGet: z.tuple([WorkflowRefSchema]),
  workflowGetPlan: z.tuple([WorkflowRefSchema]),
  messageList: z.tuple([ListAgentMessagesRequestSchema]),
  messageListPage: z.tuple([ListAgentMessagePageRequestSchema]),
  workflowApprovePlan: z.tuple([ApprovePlanRequestSchema]),
  workflowRejectPlan: z.tuple([RejectPlanRequestSchema]),
  workflowStartExecution: z.tuple([WorkflowRefSchema]),
  workflowPause: z.tuple([WorkflowDecisionRequestSchema]),
  workflowResume: z.tuple([WorkflowRefSchema]),
  workflowCancel: z.tuple([WorkflowDecisionRequestSchema]),
  workflowRenewExecutionApproval: z.tuple([WorkflowRefSchema]),

  // Agent Profile channels (M5.2-H)
  profileList: z.tuple([ProfileListRequestSchema.optional()]),
  profileGet: z.tuple([ProfileGetRequestSchema]),
  profileCreate: z.tuple([ProfileCreateRequestSchema]),
  profileUpdate: z.tuple([ProfileUpdateRequestSchema]),
  profileDuplicate: z.tuple([ProfileDuplicateRequestSchema]),
  profileArchive: z.tuple([ProfileRefSchema]),
  profileVersions: z.tuple([ProfileRefSchema]),

  // Task assignment channels (M5.2-H)
  assignmentSuggest: z.tuple([AssignmentSuggestRequestSchema]),
  assignmentAssignManual: z.tuple([AssignManualRequestSchema]),
  assignmentAcceptSuggestion: z.tuple([AcceptSuggestionRequestSchema]),
  assignmentAutoAssign: z.tuple([AutoAssignRequestSchema]),
  assignmentSetPolicy: z.tuple([SetAssignmentPolicyRequestSchema]),
  assignmentGetPolicy: z.tuple([GetAssignmentPolicyRequestSchema]),
  assignmentRevoke: z.tuple([RevokeAssignmentRequestSchema]),
  assignmentList: z.tuple([AssignmentListRequestSchema]),

  // Project channels (M5.2-H): no arguments; the path comes from the native picker in main.
  projectList: z.tuple([]),
  projectRegister: z.tuple([]),

  // Task W channels: strict requests with ids only (no paths, actors, branches or shas).
  verificationGetProfile: z.tuple([ProjectRefSchema]),
  verificationSaveProfile: z.tuple([SaveVerificationProfileRequestSchema]),
  verificationApproveProfile: z.tuple([ApproveVerificationProfileRequestSchema]),
  taskGetDetail: z.tuple([TaskRefSchema]),
  taskGetDiff: z.tuple([TaskDiffRequestSchema]),
  taskGetLogs: z.tuple([TaskLogsRequestSchema]),
  taskRetry: z.tuple([TaskRefSchema]),
  integrationGet: z.tuple([WorkflowRefSchema]),
  integrationGetDiff: z.tuple([WorkflowRefSchema]),
  integrationReintegrate: z.tuple([WorkflowRefSchema]),
  mergeGet: z.tuple([WorkflowRefSchema]),
  mergeApprove: z.tuple([WorkflowRefSchema]),
  mergeExecute: z.tuple([WorkflowRefSchema]),
  mergeReject: z.tuple([MergeRejectRequestSchema]),
  approvalHistory: z.tuple([ApprovalHistoryRequestSchema]),
  reportGet: z.tuple([WorkflowRefSchema]),
  settingsGetDefaultModel: z.tuple([]),
  settingsPreviewCacheCleanup: z.tuple([]),
  settingsClearCache: z.tuple([z.object({ previewId: z.string().uuid() }).strict()]),
  settingsSetDefaultModel: z.tuple([SetDefaultModelRequestSchema]),
} as const

export class IpcValidationError extends Error {
  readonly code = 'INVALID_ARGUMENT'
  readonly details: unknown

  constructor(channel: string, details: unknown) {
    super(`Invalid arguments for ${channel}`)
    this.name = 'IpcValidationError'
    this.details = details
  }
}

export function validateArgs<T extends z.ZodType>(schema: T, args: unknown[], channel: string): z.output<T> {
  const result = schema.safeParse(args)
  if (!result.success) throw new IpcValidationError(channel, result.error)
  return result.data
}
