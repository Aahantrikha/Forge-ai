import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { Approval } from '../../../src/shared/domain'
import {
  buildApprovalPrompt,
  decisionFromMessageBoxResponse,
  promptForApproval,
  type ApprovalDialogs,
} from '../../../electron/security/approval-prompt'

const approval: Approval = {
  id: 'appr-1',
  workflowId: 'wf-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  actionType: 'command_execution',
  requestedAction: 'Execute command: node --version',
  reason: 'Sensitive command execution requires explicit human approval.',
  affectedFiles: ['src/a.ts', 'src/b.ts'],
  proposedCommand: 'node --version',
  impact: 'Runs node in the worktree with the agent scoped permissions.',
  actionPayloadHash: 'hash-1',
  proposedPatchRef: null,
  status: 'pending',
  requestedBy: 'agent-1',
  decidedBy: null,
  decisionNote: null,
  expiresAt: null,
  createdAt: 1,
  updatedAt: 1,
  decidedAt: null,
}

describe('main-process approval prompt', () => {
  it('shows the authoritative approval details and defaults to rejecting', () => {
    const prompt = buildApprovalPrompt(approval)

    expect(prompt.type).toBe('warning')
    expect(prompt.buttons).toEqual(['Approve', 'Reject'])
    expect(prompt.defaultId).toBe(1)
    expect(prompt.cancelId).toBe(1)
    expect(prompt.message).toBe(approval.requestedAction)
    expect(prompt.detail).toContain(approval.reason)
    expect(prompt.detail).toContain(`Command: ${approval.proposedCommand}`)
    expect(prompt.detail).toContain(`Impact: ${approval.impact}`)
    expect(prompt.detail).toContain('Changed paths (2)')
    expect(prompt.detail).toContain('src/a.ts')
    expect(prompt.detail).toContain('src/b.ts')
    expect(prompt.detail).toContain('Approval ID: appr-1')
  })

  it('only treats the first button as approval', () => {
    expect(decisionFromMessageBoxResponse(0)).toBe('approved')
    expect(decisionFromMessageBoxResponse(1)).toBe('rejected')
    expect(decisionFromMessageBoxResponse(-1)).toBe('rejected')
  })

  it('parents the native dialog to the main window when available', async () => {
    const parent = {} as BrowserWindow
    const showMessageBox = vi.fn().mockResolvedValue({ response: 0 })
    const dialogs = { showMessageBox } as unknown as ApprovalDialogs

    await expect(promptForApproval(approval, dialogs, parent)).resolves.toBe('approved')
    expect(showMessageBox).toHaveBeenCalledWith(parent, expect.objectContaining({ message: approval.requestedAction }))
  })

  it('falls back to an unparented dialog before the window exists', async () => {
    const showMessageBox = vi.fn().mockResolvedValue({ response: 1 })
    const dialogs = { showMessageBox } as unknown as ApprovalDialogs

    await expect(promptForApproval(approval, dialogs, null)).resolves.toBe('rejected')
    expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ message: approval.requestedAction }))
  })
})
