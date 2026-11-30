export type RendererTarget =
  | { kind: 'dev-server'; url: string }
  | { kind: 'packaged-file' }

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Packaged builds always load their bundled renderer; dev servers must be loopback HTTP origins. */
export function resolveRendererTarget(isPackaged: boolean, configuredUrl: string | undefined): RendererTarget {
  if (isPackaged || !configuredUrl) return { kind: 'packaged-file' }

  try {
    const url = new URL(configuredUrl)
    if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password) {
      return { kind: 'packaged-file' }
    }
    return { kind: 'dev-server', url: url.href }
  } catch {
    return { kind: 'packaged-file' }
  }
}
