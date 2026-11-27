import { ForgeErrorImpl } from '../../src/shared/errors'

/**
 * Main-owned human confirmation (review MAJOR-2, lead decision).
 *
 * Consistent with main.ts' approval model: decisions that authorize work are
 * confirmed by a human through a native dialog shown by the main process,
 * never by the renderer. A renderer request can only ASK; main shows what will
 * be authorized and records the decision only on an explicit confirm.
 */

export type HumanConfirmationKind =
  | 'approve_plan'
  | 'start_execution'
  | 'assignment_change'
  | 'renew_execution'
  // Task W
  | 'retry_task'
  | 'approve_verification_profile'
  | 'approve_merge'
  | 'reintegrate'

export interface HumanConfirmationRequest {
  kind: HumanConfirmationKind
  title: string
  message: string
  detail: string
  confirmLabel: string
}

export interface HumanConfirmation {
  /** Resolves true only on an explicit confirm. Any failure resolves false. */
  confirm(request: HumanConfirmationRequest): Promise<boolean>
}

/** Structural subset of Electron's dialog.showMessageBox (keeps electron out of this module). */
export interface MessageBoxOptionsLike {
  type: 'warning' | 'question' | 'info'
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
  noLink: boolean
}

export type ShowMessageBox<W> = (options: MessageBoxOptionsLike, parent: W | null) => Promise<{ response: number }>

export const MAX_DETAIL_CHARS = 6_000
const MAX_TITLE_CHARS = 120
const MAX_MESSAGE_CHARS = 500
const MAX_CONFIRM_LABEL_CHARS = 40
const CANCEL_LABEL = 'Cancel'

/**
 * Task W (review B1): a native dialog is the authorizing control. If anything
 * it would show does not fit in full, the confirmation is refused instead of
 * silently truncating bytes the human never approved.
 */
export function confirmationFits(request: HumanConfirmationRequest): boolean {
  return (
    request.title.length <= MAX_TITLE_CHARS &&
    request.message.length <= MAX_MESSAGE_CHARS &&
    request.detail.length <= MAX_DETAIL_CHARS &&
    request.confirmLabel.length <= MAX_CONFIRM_LABEL_CHARS
  )
}

export function assertConfirmationFits(request: HumanConfirmationRequest, message = 'confirmation is too large to display'): void {
  if (!confirmationFits(request)) throw new ForgeErrorImpl('INVALID_ARGUMENT', message)
}

/**
 * Production implementation: a modal native message box on the main window,
 * Cancel is the default and the escape button; only button 0 (the explicit
 * confirm label) confirms. Oversized requests are refused, never truncated.
 */
export function createDialogConfirmation<W>(showMessageBox: ShowMessageBox<W>, getWindow: () => W | null): HumanConfirmation {
  return {
    async confirm(request) {
      assertConfirmationFits(request)
      try {
        const result = await showMessageBox(
          {
            type: 'warning',
            title: request.title,
            message: request.message,
            detail: request.detail,
            buttons: [request.confirmLabel, CANCEL_LABEL],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
          },
          getWindow()
        )
        return result.response === 0
      } catch {
        return false
      }
    },
  }
}

/**
 * One-line display helper for non-authorizing labels. Approval details must
 * use exact rendering (JSON.stringify) instead, so nothing is dropped.
 */
export function displayText(value: string, max = 300): string {
  const flat = value.replace(/[\r\n\t]+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
