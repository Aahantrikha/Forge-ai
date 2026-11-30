import type { z } from 'zod'
import { toProjectView, type AssignmentPolicy } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import { IpcChannels, type IpcChannel } from '../../src/shared/ipc'
import { encodeIpcError } from '../../src/shared/ipc-errors'
import type { WorkflowServices } from '../orchestration/workflow-services'
import type { Repositories } from '../persistence/repositories'
import { toPublicForgeError, type ErrorLogger } from './forge-errors'
import { IpcArgs, validateArgs } from './validation'

/** Structural subset of Electron's ipcMain used here (lets tests drive the real handlers). */
export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export interface WorkflowIpcDependencies {
  services: WorkflowServices
  repositories: Pick<Repositories, 'workflows' | 'agentProfiles' | 'tasks' | 'messages'>
  /** Opens the native folder picker in main. Returns null when cancelled. */
  pickProjectDirectory: () => Promise<string | null>
  log?: ErrorLogger
}

/** Every channel this module registers (asserted by tests against IpcChannels/preload/main). */
export const WORKFLOW_IPC_CHANNELS = [
  IpcChannels.workflowCreatePlan,
  IpcChannels.workflowCancelPlanning,
  IpcChannels.workflowList,
  IpcChannels.workflowGet,
  IpcChannels.workflowGetPlan,
  IpcChannels.workflowApprovePlan,
  IpcChannels.workflowRejectPlan,
  IpcChannels.workflowStartExecution,
  IpcChannels.workflowPause,
  IpcChannels.workflowResume,
  IpcChannels.workflowCancel,
  IpcChannels.workflowRenewExecutionApproval,
  IpcChannels.messageList,
  IpcChannels.messageListPage,
  IpcChannels.profileList,
  IpcChannels.profileGet,
  IpcChannels.profileCreate,
  IpcChannels.profileUpdate,
  IpcChannels.profileDuplicate,
  IpcChannels.profileArchive,
  IpcChannels.profileVersions,
  IpcChannels.assignmentSuggest,
  IpcChannels.assignmentAssignManual,
  IpcChannels.assignmentAcceptSuggestion,
  IpcChannels.assignmentAutoAssign,
  IpcChannels.assignmentSetPolicy,
  IpcChannels.assignmentGetPolicy,
  IpcChannels.assignmentRevoke,
  IpcChannels.assignmentList,
  IpcChannels.projectList,
  IpcChannels.projectRegister,
] as const satisfies readonly IpcChannel[]

/** Actions over IPC are always attributed to the local user by main, never by the renderer. */
const USER = 'user'

/**
 * Policy profile ids must name stored profiles; an automatic policy may only
 * allow active ones.
 */
function assertKnownProfiles(
  repositories: Pick<Repositories, 'agentProfiles'>,
  profileIds: readonly string[] | undefined,
  requireActive: boolean
): void {
  for (const profileId of new Set(profileIds ?? [])) {
    const profile = repositories.agentProfiles.getById(profileId)
    if (!profile) throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Policy names an unknown agent profile.', { profileId })
    if (requireActive && profile.status !== 'active') {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Policy names an archived agent profile.', { profileId })
    }
  }
}

/**
 * Registers the M5.2-H workflow / plan / profile / assignment / project
 * channels. Each handler validates its arguments with its strict zod tuple
 * (IpcArgs) before use, maps every failure to a sanitized ForgeError, and
 * attributes every action to 'user' in main.
 */
export function registerWorkflowIpc(ipc: IpcMainLike, deps: WorkflowIpcDependencies): void {
  const { services, repositories } = deps

  function route<S extends z.ZodType>(channel: IpcChannel, schema: S, run: (args: z.output<S>) => unknown): void {
    ipc.handle(channel, async (_event: unknown, ...args: unknown[]) => {
      try {
        return await run(validateArgs(schema, args, channel))
      } catch (error) {
        throw encodeIpcError(toPublicForgeError(error, deps.log, channel))
      }
    })
  }

  // Workflows and plans
  route(IpcChannels.workflowCreatePlan, IpcArgs.workflowCreatePlan, ([request]) => services.createPlan.execute(request))
  route(IpcChannels.workflowCancelPlanning, IpcArgs.workflowCancelPlanning, ([request]) => services.createPlan.cancel(request.workflowId))
  route(IpcChannels.workflowList, IpcArgs.workflowList, ([request]) =>
    request?.projectId ? repositories.workflows.listByProject(request.projectId) : repositories.workflows.list()
  )
  route(IpcChannels.workflowGet, IpcArgs.workflowGet, ([request]) =>
    services.review.getWorkflowDetail(request.workflowId, services.createPlan.isPlanning(request.workflowId))
  )
  route(IpcChannels.workflowGetPlan, IpcArgs.workflowGetPlan, ([request]) => ({
    ...services.review.getPlan(request.workflowId),
    // Task W: report whether main runs the real dispatch pipeline.
    dispatchEnabled: services.control.dispatchEnabled,
  }))
  route(IpcChannels.messageList, IpcArgs.messageList, ([request]) => {
    if (!repositories.workflows.getById(request.workflowId)) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId: request.workflowId })
    }
    if (request.taskId) {
      const task = repositories.tasks.getById(request.taskId)
      if (!task || task.workflowId !== request.workflowId) {
        throw new ForgeErrorImpl('NOT_FOUND', 'Task does not belong to this workflow.', { taskId: request.taskId })
      }
      return repositories.messages.listByTask(request.workflowId, request.taskId)
    }
    return repositories.messages.listByWorkflow(request.workflowId)
  })
  route(IpcChannels.messageListPage, IpcArgs.messageListPage, ([request]) => {
    if (!repositories.workflows.getById(request.workflowId)) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId: request.workflowId })
    }
    return repositories.messages.listWorkflowPage(request.workflowId, request.beforeCursor, request.limit)
  })
  route(IpcChannels.workflowApprovePlan, IpcArgs.workflowApprovePlan, ([request]) =>
    services.review.approve(request.workflowId, request.planFingerprint)
  )
  route(IpcChannels.workflowRejectPlan, IpcArgs.workflowRejectPlan, ([request]) =>
    services.control.reject(request.workflowId, request.reason, USER)
  )
  route(IpcChannels.workflowStartExecution, IpcArgs.workflowStartExecution, ([request]) =>
    services.control.startExecution(request.workflowId, USER)
  )
  route(IpcChannels.workflowPause, IpcArgs.workflowPause, ([request]) => services.control.pause(request.workflowId, request.reason, USER))
  route(IpcChannels.workflowResume, IpcArgs.workflowResume, ([request]) => services.control.resume(request.workflowId, USER))
  route(IpcChannels.workflowCancel, IpcArgs.workflowCancel, ([request]) => services.control.cancel(request.workflowId, request.reason, USER))
  route(IpcChannels.workflowRenewExecutionApproval, IpcArgs.workflowRenewExecutionApproval, ([request]) =>
    services.control.renewExecutionApproval(request.workflowId)
  )

  // Agent Profiles
  route(IpcChannels.profileList, IpcArgs.profileList, ([request]) => services.profiles.list({ includeArchived: request?.includeArchived ?? false }))
  route(IpcChannels.profileGet, IpcArgs.profileGet, ([request]) =>
    request.version === undefined ? services.profiles.get(request.profileId) : services.profiles.getVersion(request.profileId, request.version)
  )
  route(IpcChannels.profileCreate, IpcArgs.profileCreate, ([request]) => services.profiles.create(request.definition))
  route(IpcChannels.profileUpdate, IpcArgs.profileUpdate, ([request]) => services.profiles.update(request.profileId, request.patch))
  route(IpcChannels.profileDuplicate, IpcArgs.profileDuplicate, ([request]) =>
    services.profiles.duplicate(request.profileId, {
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.version !== undefined ? { version: request.version } : {}),
    })
  )
  route(IpcChannels.profileArchive, IpcArgs.profileArchive, ([request]) => services.profiles.archive(request.profileId))
  route(IpcChannels.profileVersions, IpcArgs.profileVersions, ([request]) => services.profiles.listVersions(request.profileId))

  // Task assignments
  route(IpcChannels.assignmentSuggest, IpcArgs.assignmentSuggest, ([request]) =>
    services.assignments.suggest(request.taskId, request.limit === undefined ? {} : { limit: request.limit })
  )
  // Assignment changes of an executing/paused workflow are confirmed natively in main
  // (WorkflowControlService.guardAssignmentChange) and then require a renewed
  // execution_start confirmation before any further task may start.
  const workflowOfTask = (taskId: string) => repositories.tasks.getById(taskId)?.workflowId ?? null
  const describeTask = (taskId: string) => {
    const task = repositories.tasks.getById(taskId)
    return task ? `task "${task.objective}"` : `task ${taskId}`
  }
  route(IpcChannels.assignmentAssignManual, IpcArgs.assignmentAssignManual, ([request]) =>
    services.control.guardAssignmentChange(
      workflowOfTask(request.taskId),
      `Assign ${describeTask(request.taskId)} to profile ${request.profileId}${request.version ? `@v${request.version}` : ''}.`,
      () =>
        services.assignments.assignManual(request.taskId, request.profileId, USER, {
          ...(request.version !== undefined ? { version: request.version } : {}),
          ...(request.rationale !== undefined ? { rationale: request.rationale } : {}),
        })
    )
  )
  route(IpcChannels.assignmentAcceptSuggestion, IpcArgs.assignmentAcceptSuggestion, ([request]) =>
    services.control.guardAssignmentChange(
      workflowOfTask(request.taskId),
      `Accept the suggestion to assign ${describeTask(request.taskId)} to profile ${request.profileId}.`,
      () =>
        services.assignments.acceptSuggestion(request.taskId, request.profileId, USER, request.version === undefined ? {} : { version: request.version })
    )
  )
  route(IpcChannels.assignmentAutoAssign, IpcArgs.assignmentAutoAssign, ([request]) => {
    // Narrowing only restricts the stored policy, but it must still name stored profiles.
    assertKnownProfiles(repositories, request.narrowing?.allowedProfileIds, false)
    return services.control.guardAssignmentChange(
      request.workflowId,
      'Automatically assign unassigned tasks within the stored assignment policy (the outcome is shown for confirmation afterwards).',
      () => services.assignments.autoAssign(request.workflowId, request.narrowing as Partial<AssignmentPolicy> | undefined)
    )
  })
  route(IpcChannels.assignmentSetPolicy, IpcArgs.assignmentSetPolicy, ([request]) => {
    assertKnownProfiles(repositories, request.policy.allowedProfileIds, true)
    return services.assignments.setPolicy(request.workflowId, request.policy, USER)
  })
  route(IpcChannels.assignmentGetPolicy, IpcArgs.assignmentGetPolicy, ([request]) => {
    if (request.workflowId !== null && !repositories.workflows.getById(request.workflowId)) {
      throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId: request.workflowId })
    }
    return services.assignments.getEffectivePolicy(request.workflowId)
  })
  route(IpcChannels.assignmentRevoke, IpcArgs.assignmentRevoke, ([request]) =>
    services.control.guardAssignmentChange(workflowOfTask(request.taskId), `Revoke the assignment of ${describeTask(request.taskId)}.`, () =>
      services.assignments.revoke(request.taskId, request.reason, USER)
    )
  )
  route(IpcChannels.assignmentList, IpcArgs.assignmentList, ([request]) =>
    services.assignments.listAssignments(request.workflowId, { activeOnly: request.activeOnly ?? false })
  )

  // Projects: the path comes only from the native folder picker in main.
  // Projects cross to the renderer without their filesystem path (ProjectView).
  route(IpcChannels.projectList, IpcArgs.projectList, () => services.projects.list().map(toProjectView))
  route(IpcChannels.projectRegister, IpcArgs.projectRegister, async () => {
    const picked = await deps.pickProjectDirectory()
    if (!picked) return null
    return toProjectView(await services.projects.registerPath(picked))
  })
}
