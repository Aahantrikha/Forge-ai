import { describe, expect, it } from 'vitest'
import { resolveRendererTarget } from '../../../electron/security/renderer-target'

describe('renderer origin selection', () => {
  it('always selects the bundled renderer in a packaged app, even when an env URL is set', () => {
    expect(resolveRendererTarget(true, 'http://localhost:5173')).toEqual({ kind: 'packaged-file' })
    expect(resolveRendererTarget(true, 'https://attacker.example')).toEqual({ kind: 'packaged-file' })
  })

  it('allows only loopback HTTP dev servers in an unpackaged app', () => {
    expect(resolveRendererTarget(false, 'http://localhost:5173')).toEqual({ kind: 'dev-server', url: 'http://localhost:5173/' })
    expect(resolveRendererTarget(false, 'http://127.0.0.1:5173')).toEqual({ kind: 'dev-server', url: 'http://127.0.0.1:5173/' })
    expect(resolveRendererTarget(false, 'http://[::1]:5173')).toEqual({ kind: 'dev-server', url: 'http://[::1]:5173/' })
  })

  it.each([
    'https://localhost:5173',
    'http://attacker.example',
    'http://127.0.0.2:5173',
    'http://user:pass@localhost:5173',
    'not a URL',
  ])('falls back to the bundled renderer for an untrusted dev URL (%s)', (url) => {
    expect(resolveRendererTarget(false, url)).toEqual({ kind: 'packaged-file' })
  })
})
