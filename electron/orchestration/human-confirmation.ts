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

const MAX_DETAIL = 6_000
const CANCEL_LABEL = 'Cancel'

function bounded(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Production implementation: a modal native message box on the main window,
 * Cancel is the default and the escape button; only button 0 (the explicit
 * confirm label) confirms.
 */
export function createDialogConfirmation<W>(showMessageBox: ShowMessageBox<W>, getWindow: () => W | null): HumanConfirmation {
  return {
    async confirm(request) {
      try {
        const result = await showMessageBox(
          {
            type: 'warning',
            title: bounded(request.title, 120),
            message: bounded(request.message, 500),
            detail: bounded(request.detail, MAX_DETAIL),
            buttons: [bounded(request.confirmLabel, 40), CANCEL_LABEL],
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

/** Shortens user-supplied text for display in a confirmation dialog. */
export function displayText(value: string, max = 300): string {
  return bounded(value.replace(/[\r\n\t]+/g, ' ').trim(), max)
}
