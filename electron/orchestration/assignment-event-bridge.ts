import type { AssignmentEvent, AssignmentEventListener, EventDraft } from '../../src/shared/domain'
import type { TypedEventBus } from '../coordination/event-bus'

/**
 * Maps the assignment/profile services' AssignmentEvents onto typed, durable
 * ForgeEvents (persisted, then forwarded to the renderer through the normal
 * TypedEventBus -> `forge:event` path). Payloads carry identifiers, versions
 * and hashes only: never profile instructions, prompts or credentials.
 */
export function assignmentEventToDraft(event: AssignmentEvent): EventDraft {
  switch (event.type) {
    case 'assignment:created':
      return {
        type: 'assignment:created',
        workflowId: event.workflowId,
        taskId: event.taskId,
        correlationId: event.assignmentId,
        payload: {
          assignmentId: event.assignmentId,
          taskId: event.taskId,
          profileId: event.profileId,
          profileVersion: event.profileVersion,
          mode: event.mode,
          source: event.source,
          snapshotHash: event.snapshotHash,
          supersededAssignmentId: event.supersededAssignmentId,
        },
      }
    case 'assignment:revoked':
      return {
        type: 'assignment:revoked',
        workflowId: event.workflowId,
        taskId: event.taskId,
        correlationId: event.assignmentId,
        payload: { assignmentId: event.assignmentId, taskId: event.taskId, reason: event.reason.slice(0, 500) || 'revoked' },
      }
    case 'policy:updated':
      return {
        type: 'assignment:policy_updated',
        workflowId: event.workflowId,
        payload: {
          scope: event.workflowId === null ? 'global' : 'workflow',
          actor: event.actor,
          policy: {
            mode: event.policy.mode,
            allowedProfileIds: [...event.policy.allowedProfileIds],
            requireRoleMatch: event.policy.requireRoleMatch,
            maxAutoAssignmentsPerProfile: event.policy.maxAutoAssignmentsPerProfile,
          },
        },
      }
    case 'profile:version_created':
      return {
        type: 'profile:version_created',
        workflowId: null,
        payload: {
          profileId: event.profileId,
          version: event.version,
          definitionHash: event.definitionHash,
          builtIn: event.builtIn,
        },
      }
    case 'profile:status_changed':
      return {
        type: 'profile:status_changed',
        workflowId: null,
        payload: { profileId: event.profileId, status: event.status },
      }
  }
}

/** Listener to pass as `onEvent` to AgentProfileService / AssignmentService. Never throws. */
export function createAssignmentEventPublisher(
  events: Pick<TypedEventBus, 'emit'>,
  onError?: (error: unknown, event: AssignmentEvent) => void
): AssignmentEventListener {
  return (event) => {
    try {
      events.emit(assignmentEventToDraft(event))
    } catch (error) {
      onError?.(error, event)
    }
  }
}
