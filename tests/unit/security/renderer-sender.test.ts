import { describe, expect, it } from 'vitest'
import { assertRendererSender } from '../../../electron/security/renderer-sender'

function fixture(url = 'http://127.0.0.1:5173/') {
  const document = new URL(url)
  const frame = { url, origin: document.origin, detached: false, isDestroyed: () => false }
  const contents = { mainFrame: frame, isDestroyed: () => false }
  const win = { webContents: contents, isDestroyed: () => false }
  const event = { sender: contents, senderFrame: frame }
  return { document, frame, contents, win, event }
}

describe('renderer IPC identity', () => {
  it.each(['http://[::1]:5173/forge/?dev=1', 'file:///C:/Forge%20AI/resources/app.asar/dist/index.html'])(
    'accepts the live top-level document including fragment navigation at %s', url => {
      const { document, frame, win, event } = fixture(url)
      frame.url += '#settings'
      expect(() => assertRendererSender(event, win, document)).not.toThrow()
    },
  )

  it('accepts equivalent Node and Chromium encodings of a Windows short path', () => {
    const { event, frame, win, document } = fixture('file:///C:/EXAMPL%7E1/Forge%20%231/index.html')
    frame.url = 'file:///C:/EXAMPL~1/Forge%20%231/index.html'
    frame.origin = 'file://'
    expect(() => assertRendererSender(event, win, document)).not.toThrow()
  })

  it('uses the current window across closure and recreation', () => {
    const previous = fixture()
    const current = fixture()
    expect(() => assertRendererSender(previous.event, null, previous.document)).toThrow()
    expect(() => assertRendererSender(previous.event, current.win, current.document)).toThrow()
    expect(() => assertRendererSender(current.event, current.win, current.document)).not.toThrow()
  })

  it('requires both the expected contents and its current main frame', () => {
    const { event, win, document, frame, contents } = fixture()
    for (const other of [
      { ...event, sender: { ...contents } },
      { ...event, senderFrame: { ...frame } },
      { ...event, senderFrame: null },
    ]) {
      expect(() => assertRendererSender(other, win, document)).toThrow()
    }
  })

  it('rejects stale windows, contents and frames', () => {
    const { event, win, contents, frame, document } = fixture()
    for (const object of [win, contents, frame]) {
      object.isDestroyed = () => true
      expect(() => assertRendererSender(event, win, document)).toThrow()
      object.isDestroyed = () => false
    }
    frame.detached = true
    expect(() => assertRendererSender(event, win, document)).toThrow()
  })

  it('returns a permission error when Electron cannot resolve the sender frame', () => {
    const { event, win, document } = fixture()
    Object.defineProperty(event, 'senderFrame', { get() { throw new Error('disposed') } })
    expect(() => assertRendererSender(event, win, document)).toThrowError(
      expect.objectContaining({ code: 'PERMISSION_DENIED' }),
    )
  })

  it.each([
    ['file:///C:/Forge/index.html', 'file:///C:/Elsewhere/index.html'],
    ['file:///C:/Forge/index.html', 'file:///C:/Forge/index.html?other'],
    ['http://localhost:5173/', 'http://localhost:5174/'],
    ['http://localhost:5173/', 'http://localhost:5173/other'],
    ['http://localhost:5173/', 'about:blank'],
    ['http://localhost:5173/', ''],
  ])('checks the loaded document against %s', (expected, actual) => {
    const { event, frame, win, document } = fixture(expected)
    frame.url = actual
    expect(() => assertRendererSender(event, win, document)).toThrow()
  })

  it('checks the effective development origin', () => {
    const { event, frame, win, document } = fixture()
    frame.origin = 'null'
    expect(() => assertRendererSender(event, win, document)).toThrow()
  })
})
