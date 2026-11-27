import type { Approval, ApprovalAction, CreateApprovalInput, EventDraft, ForgeEvent } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'

export interface ConfirmedApprovalDeps {
  database: ForgeDatabase
  repositories: Pick<Repositories, 'approvals' | 'events'>
  events: Pick<TypedEventBus, 'dispatch'>
}

/** The only actor whose decision a gate accepts: the local human, confirmed in main. */
export const HUMAN_ACTOR = 'user'

/**
 * Records an approval the human already confirmed in a main-process dialog.
 * create(pending) + decide(approved) + its audit events happen in ONE
 * transaction (no orphan pending row if anything fails); events are
 * dispatched only after commit. Never emits `approval:required`.
 */
export function recordConfirmedApproval(
  deps: ConfirmedApprovalDeps,
  input: Omit<CreateApprovalInput, 'requestedBy'>,
  note: string,
  extraEvents: (approval: Approval) => EventDraft[] = () => []
): Approval {
  const { approval, events } = deps.database.transaction(() => {
    const pending = deps.repositories.approvals.create({ ...input, requestedBy: HUMAN_ACTOR })
    const decided = deps.repositories.approvals.decide(pending.id, 'approved', HUMAN_ACTOR, note, input.actionPayloadHash)
    if (!decided || decided.status !== 'approved') {
      throw new ForgeErrorImpl('INTERNAL', 'Approval could not be recorded.', { workflowId: input.workflowId })
    }
    const written: ForgeEvent[] = [
      deps.repositories.events.append({
        workflowId: decided.workflowId,
        type: 'approval:completed',
        correlationId: decided.id,
        payload: {
          approvalId: decided.id,
          actionType: decided.actionType,
          status: decided.status,
          hash: decided.actionPayloadHash,
          decidedBy: decided.decidedBy,
          decisionNote: decided.decisionNote,
        },
      }),
      ...extraEvents(decided).map((draft) => deps.repositories.events.append(draft)),
    ]
    return { approval: decided, events: written }
  })
  for (const event of events) deps.events.dispatch(event)
  return approval
}

/** Revokes approved (unused) approvals of the given types. Returns the revoked ids. */
export function revokeApprovedApprovals(
  deps: ConfirmedApprovalDeps,
  workflowId: string,
  actionTypes: readonly ApprovalAction[],
  note: string,
  keep: (approval: Approval) => boolean = () => false
): string[] {
  const revoked: string[] = []
  for (const approval of deps.repositories.approvals.listByWorkflow(workflowId)) {
    if (!actionTypes.includes(approval.actionType) || approval.status !== 'approved' || keep(approval)) continue
    const result = deps.repositories.approvals.revoke(approval.id, approval.actionPayloadHash, note)
    if (result?.status !== 'cancelled') continue
    revoked.push(approval.id)
    const event = deps.repositories.events.append({
      workflowId,
      type: 'approval:completed',
      correlationId: approval.id,
      payload: { approvalId: approval.id, actionType: approval.actionType, status: 'cancelled', hash: approval.actionPayloadHash, decisionNote: note },
    })
    deps.events.dispatch(event)
  }
  return revoked
}
