import type { IntegrationView, MergeView } from './contract'
import { shortHash } from './format'

function hasCommitSha(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) && /[1-9a-f]/i.test(value)
}

export function mergeExecutionNotice(value: unknown): { tone: 'good' | 'warn'; text: string } {
  if (value && typeof value === 'object') {
    const result = value as Record<string, unknown>
    if (result.status === 'merged' && hasCommitSha(result.mergeSha)) {
      return { tone: 'good', text: `Merged at commit ${shortHash(result.mergeSha)}.` }
    }
    if (result.status === 'refused') {
      const reason = typeof result.reason === 'string' ? result.reason.trim() : ''
      return { tone: 'warn', text: reason ? `Merge refused. ${reason}` : 'Merge refused. Review the current approval.' }
    }
  }
  return { tone: 'warn', text: 'Merge result could not be confirmed. Check the recorded merge commit and target branch.' }
}

export interface MergeActions {
  label: string
  tone: 'good' | 'warn' | 'bad' | 'neutral'
  canApprove: boolean
  /** The approve button re-approves a stale approval (new native dialog in main). */
  approveIsReapprove: boolean
  canExecute: boolean
  canReject: boolean
  stale: boolean
  explanation: string
  confirmedMerged?: boolean
}

/**
 * Which merge controls apply. Main binds approval to exact revisions and shows
 * the native dialog; a stale approval can only be replaced by a new approval.
 * Display logic only: main re-checks everything on execute.
 */
export function mergeActions(integration: IntegrationView | null, merge: MergeView | null): MergeActions {
  const ready = integration?.status === 'ready'
  if (!merge) {
    return {
      label: ready ? 'Ready for merge approval' : 'No merge proposal',
      tone: 'neutral',
      canApprove: ready,
      approveIsReapprove: false,
      canExecute: false,
      canReject: false,
      stale: false,
      explanation: ready
        ? 'Integration is verified. Approving opens a native confirmation in Forge bound to the exact revisions.'
        : 'A merge proposal exists only after integration finished and verified successfully.',
    }
  }
  switch (merge.status) {
    case 'pending':
    case 'proposed':
      return {
        label: 'Awaiting merge approval',
        tone: 'warn',
        canApprove: true,
        approveIsReapprove: false,
        canExecute: false,
        canReject: true,
        stale: false,
        explanation: 'Approve opens a native confirmation; execution is a separate step.',
      }
    case 'approved':
      return {
        label: 'Approved — ready to merge',
        tone: 'good',
        canApprove: false,
        approveIsReapprove: false,
        canExecute: true,
        canReject: true,
        stale: false,
        explanation: 'Execute re-reads every bound revision; any change marks the approval stale and nothing is merged.',
      }
    case 'stale':
      return {
        label: 'Approval is stale',
        tone: 'bad',
        // Only with a successfully fetched, ready integration (a failed fetch is null => no re-approve).
        canApprove: ready,
        approveIsReapprove: true,
        canExecute: false,
        canReject: true,
        stale: true,
        explanation: merge.staleReason
          ? `The approved revisions changed: ${merge.staleReason}. Re-approve the current revisions to continue.`
          : 'The approved revisions changed. Re-approve the current revisions to continue.',
      }
    case 'consumed':
    case 'merged': {
      const confirmedMerged = hasCommitSha(merge.mergeCommitSha)
      return {
        label: confirmedMerged ? 'Merged' : 'Merge outcome unconfirmed',
        tone: confirmedMerged ? 'good' : 'warn',
        canApprove: false,
        approveIsReapprove: false,
        canExecute: false,
        canReject: false,
        stale: false,
        confirmedMerged,
        explanation: confirmedMerged
          ? `Merge commit ${shortHash(merge.mergeCommitSha)}.`
          : 'The approval is closed and has no recorded merge commit. Check the target branch to verify the outcome.',
      }
    }
    case 'rejected':
      return {
        label: 'Merge rejected',
        tone: 'bad',
        canApprove: false,
        approveIsReapprove: false,
        canExecute: false,
        canReject: false,
        stale: false,
        explanation: 'The merge was rejected. Nothing was merged.',
      }
    default:
      return {
        label: `Merge ${merge.status}`,
        tone: 'neutral',
        canApprove: false,
        approveIsReapprove: false,
        canExecute: false,
        canReject: false,
        stale: false,
        explanation: 'Unrecognized merge state; no action is offered.',
      }
  }
}
