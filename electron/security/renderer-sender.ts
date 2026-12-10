import { fileURLToPath } from 'node:url'
import { ForgeErrorImpl } from '../../src/shared/errors'

type Frame = Pick<Electron.WebFrameMain, 'url' | 'origin' | 'isDestroyed' | 'detached'>
type Contents = Pick<Electron.WebContents, 'isDestroyed'> & { readonly mainFrame: Frame }
type Window = Pick<Electron.BrowserWindow, 'isDestroyed'> & { readonly webContents: Contents }

function isExpectedDocument(frame: Frame, expected: URL): boolean {
  const actual = new URL(frame.url)
  if (expected.protocol === 'file:') {
    // Chromium and Node can serialize the same Windows path with different percent escapes.
    return actual.protocol === 'file:' && actual.host === expected.host && actual.search === expected.search &&
      fileURLToPath(actual) === fileURLToPath(expected)
  }
  actual.hash = ''
  return actual.href === expected.href && frame.origin === expected.origin
}

/** Electron may detach a frame between IPC delivery and dispatch to the handler. */
export function assertRendererSender(
  event: { readonly sender: Contents; readonly senderFrame: Frame | null },
  win: Window | null,
  expectedDocument: URL,
): void {
  try {
    if (win && !win.isDestroyed()) {
      const contents = win.webContents
      const frame = event.senderFrame
      if (event.sender === contents && !contents.isDestroyed() && frame &&
          !frame.isDestroyed() && !frame.detached && frame === contents.mainFrame &&
          isExpectedDocument(frame, expectedDocument)) return
    }
  } catch {
    // Disposed Electron objects can throw from property getters.
  }
  throw new ForgeErrorImpl('PERMISSION_DENIED', 'IPC requires the current Forge document.')
}
