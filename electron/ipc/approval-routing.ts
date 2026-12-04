import type { Approval, ForgeEvent } from '../../src/shared/domain'

/**
 * Main-owned approval prompts (moved out of main.ts so the exact routing is
 * testable). Every `approval:required` event is answered by a NATIVE dialog in
 * main; the renderer only ever observes approvals and can never decide them.
 *
 * Task W: approvals whose `requestedBy` starts with `verifier:` are F's quiet
 * verification-runner requests. They are decided by the runner from the
 * user-approved verification profile (hash-checked), so no dialog is shown
 * for them — even if an `approval:required` event were ever emitted.
 */

export const QUIET_VERIFIER_PREFIX = 'verifier:'

export type PromptDecision = 'approved' | 'rejected'

export interface ApprovalRoutingDeps {
  events: { on(type: 'approval:required', listener: (event: ForgeEvent) => void): () => void }
  approvals: { getById(id: string): Approval | null }
  decide: (approval: Approval, decision: PromptDecision) => void
  /** Native dialog (production: approval-prompt.ts promptForApproval). */
  prompt: (approval: Approval) => Promise<PromptDecision>
  onError?: (error: unknown) => void
}

export function isQuietVerifierApproval(approval: Pick<Approval, 'requestedBy'>): boolean {
  return approval.requestedBy.startsWith(QUIET_VERIFIER_PREFIX)
}

/** Subscribes the native approval prompt; disposal ignores pending dialog responses. */
export function registerApprovalPrompts(deps: ApprovalRoutingDeps): () => void {
  const prompting = new Set<string>()
  let disposed = false
  const unsubscribe = deps.events.on('approval:required', (event) => {
    if (disposed) return
    const approvalId = event.correlationId ?? (typeof event.payload.approvalId === 'string' ? event.payload.approvalId : null)
    if (!approvalId || prompting.has(approvalId)) return
    const approval = deps.approvals.getById(approvalId)
    if (!approval || approval.status !== 'pending') return
    if (isQuietVerifierApproval(approval)) return
    prompting.add(approvalId)
    void deps
      .prompt(approval)
      .then((decision) => {
        if (disposed) return
        // Re-read: the approval may have been cancelled / expired while the dialog was open.
        const current = deps.approvals.getById(approvalId)
        if (current?.status === 'pending') deps.decide(current, decision)
      })
      .catch((error: unknown) => {
        if (!disposed) deps.onError?.(error)
      })
      .finally(() => prompting.delete(approvalId))
  })
  return () => {
    if (disposed) return
    disposed = true
    unsubscribe()
  }
}
