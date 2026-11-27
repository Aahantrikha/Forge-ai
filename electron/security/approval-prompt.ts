import type { BrowserWindow } from 'electron'
import type { Approval } from '../../src/shared/domain'

/**
 * Native, main-process-only approval prompt. The renderer can observe the
 * approval request but can never decide it: `expectedHash` is not a secret,
 * so a renderer-side decide API would allow self-approval.
 */

export interface ApprovalPromptOptions {
  type: 'warning'
  buttons: string[]
  defaultId: number
  cancelId: number
  title: string
  message: string
  detail: string
  noLink: boolean
}

export interface MessageBoxResult {
  response: number
}

export interface ApprovalDialogs {
  showMessageBox(options: ApprovalPromptOptions): Promise<MessageBoxResult>
  showMessageBox(parent: BrowserWindow, options: ApprovalPromptOptions): Promise<MessageBoxResult>
}

export type ApprovalDecision = 'approved' | 'rejected'

const MAX_LISTED_FILES = 20

export function buildApprovalPrompt(approval: Approval): ApprovalPromptOptions {
  // Review B1: never show a partial list of what is being approved. When the
  // list cannot be shown in full, show the exact count and where to see it.
  const tooMany = approval.affectedFiles.length > MAX_LISTED_FILES
  const changedPaths = approval.affectedFiles.length
    ? [
        `Changed paths (${approval.affectedFiles.length}):`,
        ...(tooMany ? [] : approval.affectedFiles.map((file) => `  - ${JSON.stringify(file)}`)),
        ...(tooMany ? ['  The complete list is in the approval record; this dialog lists only the count.'] : []),
      ].join('\n')
    : null
  const detail = [
    approval.reason,
    approval.proposedCommand ? `Command: ${approval.proposedCommand}` : null,
    `Impact: ${approval.impact}`,
    changedPaths,
    `Scope: workflow ${approval.workflowId} | agent ${approval.agentId ?? 'none'} | task ${approval.taskId ?? 'none'}`,
    `Approval ID: ${approval.id}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n\n')

  return {
    type: 'warning',
    buttons: ['Approve', 'Reject'],
    defaultId: 1,
    cancelId: 1,
    title: 'Forge AI approval required',
    message: approval.requestedAction,
    detail,
    noLink: true,
  }
}

export function decisionFromMessageBoxResponse(response: number): ApprovalDecision {
  return response === 0 ? 'approved' : 'rejected'
}

export async function promptForApproval(
  approval: Approval,
  dialogs: ApprovalDialogs,
  parent: BrowserWindow | null
): Promise<ApprovalDecision> {
  const options = buildApprovalPrompt(approval)
  const result = parent
    ? await dialogs.showMessageBox(parent, options)
    : await dialogs.showMessageBox(options)
  return decisionFromMessageBoxResponse(result.response)
}
