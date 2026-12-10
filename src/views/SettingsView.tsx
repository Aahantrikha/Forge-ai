import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AGENTS } from '../app/agents'
import { forgeApi } from '../shared/bridge'
import type { AppInfo, CacheCleanupPreview, CacheCleanupResult, StorageUsageSnapshot } from '../shared/ipc'
import { DatabaseIcon, ForgeMark } from '../components/icons'

/**
 * Settings view in Milestone 1 doubles as a security self-report: it shows the
 * values the main process actually configured (context isolation, sandbox,
 * whitelisted IPC channels) rather than static copy — §9 transparency.
 */
export function SettingsView() {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [loadState, setLoadState] = useState<'idle' | 'error-not-electron'>('idle')
  const [storageUsage, setStorageUsage] = useState<StorageUsageSnapshot | null>(null)
  const [storageState, setStorageState] = useState<'loading' | 'ready' | 'error'>('loading')
  const storageRequest = useRef(0)

  const refreshStorageUsage = useCallback((forceRefresh = false) => {
    const request = ++storageRequest.current
    const settings = forgeApi?.settings
    if (!settings) {
      setStorageState('error')
      return
    }
    setStorageState('loading')
    void settings.getStorageUsage(forceRefresh).then((usage) => {
      if (request !== storageRequest.current) return
      setStorageUsage(usage)
      setStorageState('ready')
    }).catch(() => {
      if (request === storageRequest.current) setStorageState('error')
    })
  }, [])

  useEffect(() => {
    const api = forgeApi?.app
    if (!api) {
      setLoadState('error-not-electron')
      return
    }
    let active = true
    void api
      .getInfo()
      .then((next) => {
        if (active) setInfo(next)
      })
      .catch(() => {
        if (active) setLoadState('error-not-electron')
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    refreshStorageUsage()
  }, [refreshStorageUsage])

  return (
    <section className="view" aria-label="Settings">
      <header className="view-header">
        <h1 className="view-title">Settings</h1>
        <span className="view-sub">Runtime status, provider availability, security, and local storage</span>
      </header>
      <div className="view-body">
        <div className="settings-grid">
          <div className="panel">
            <h2 className="settings-section-title">About</h2>
            {loadState === 'error-not-electron' ? (
              <div className="callout callout-neutral">
                Runtime info is unavailable outside Electron. Launch the desktop app (`npm run dev`) to see it.
              </div>
            ) : info ? (
              <>
                <SettingRow
                  name="Forge AI"
                  detail={`Electron ${info.electronVersion} · ${info.platform}${info.isDevelopment ? ' · development' : ''}`}
                  check={<span className="kv-version">v{info.version}</span>}
                />
                <SettingRow
                  name="IPC surface"
                  detail="Whitelisted channels declared in src/shared/ipc.ts"
                  check={<span className="kv-version">{info.security.ipcChannels.length} channels</span>}
                />
              </>
            ) : (
              <div className="callout callout-neutral">Loading runtime info…</div>
            )}
          </div>

          <div className="panel">
            <h2 className="settings-section-title">Security</h2>
            {info ? (
              <>
                <SettingRow
                  name="Context isolation"
                  detail="Renderer globals are isolated from the preload environment"
                  check={<Check good={info.security.contextIsolationEnabled} label={info.security.contextIsolationEnabled ? 'Enabled' : 'Disabled'} />}
                />
                <SettingRow
                  name="Renderer sandbox"
                  detail="Chromium sandbox enforced for the renderer process"
                  check={<Check good={info.security.sandboxEnabled} label={info.security.sandboxEnabled ? 'Enabled' : 'Disabled'} />}
                />
                <SettingRow
                  name="Node integration"
                  detail="The renderer must have no direct Node access"
                  check={<Check good={!info.security.nodeIntegrationEnabled} label={info.security.nodeIntegrationEnabled ? 'Enabled (unsafe)' : 'Disabled'} />}
                />
                <SettingRow
                  name="IPC whitelist"
                  detail={info.security.ipcChannels.join(', ')}
                  check={<Check good label="Enforced" />}
                />
              </>
            ) : (
              <div className="callout callout-neutral">
                Loading security status…
              </div>
            )}
          </div>

          <div className="panel">
            <h2 className="settings-section-title">Agents</h2>
            {AGENTS.map((agent) => (
              <SettingRow
                key={agent.id}
                name={agent.name}
                detail={`${agent.integration} — ${agent.notes}`}
                check={(
                  <span className={`badge ${agent.status === 'available' ? 'badge-primary' : 'badge-planned'}`}>
                    {agent.status === 'available' ? 'Available' : agent.plannedMilestone}
                  </span>
                )}
              />
            ))}
          </div>

          <StorageUsagePanel
            usage={storageUsage}
            state={storageState}
            onRefresh={() => refreshStorageUsage(true)}
          />
        </div>
      </div>
    </section>
  )
}

export function StorageUsagePanel({
  usage,
  state,
  onRefresh,
}: {
  usage: StorageUsageSnapshot | null
  state: 'loading' | 'ready' | 'error'
  onRefresh: () => void
}) {
  return (
    <div className="panel">
      <h2 className="settings-section-title">Persistence</h2>
      <div className="callout callout-neutral">
        <DatabaseIcon size={14} /> Chat and workflow data are stored locally in SQLite. Recent workspace
        locations are stored on this device. Artifacts and OpenCode data are also kept locally and can grow
        over time. This estimate covers Forge's local profile only; it does not include workspace folders.
        Provider credentials are managed separately.
      </div>
      {usage ? (
        <>
          <div role="status" aria-live="polite">
            <SettingRow
              name="Forge profile estimate"
              detail={`Logical file size across ${usage.scannedFiles.toLocaleString()} files${usage.incomplete ? '; scan is partial' : ''}. Measured ${new Date(usage.generatedAt).toLocaleTimeString()}; files can change during measurement.`}
              check={<span className="kv-version">{formatBytes(usage.totalBytes)}</span>}
            />
            <SettingRow name="Database and logs" check={<span className="kv-version">{formatBytes(usage.categories['database-and-logs'])}</span>} />
            <SettingRow name="Artifacts" check={<span className="kv-version">{formatBytes(usage.categories.artifacts)}</span>} />
            <SettingRow name="OpenCode data" check={<span className="kv-version">{formatBytes(usage.categories.opencode)}</span>} />
            <SettingRow name="Other profile files" check={<span className="kv-version">{formatBytes(usage.categories.other)}</span>} />
          </div>
          {state === 'error' ? <div className="callout callout-neutral" role="status">Could not refresh; showing the last measurement.</div> : null}
          {state === 'loading' ? <div className="callout callout-neutral" role="status" aria-live="polite">Refreshing Forge profile estimate…</div> : null}
        </>
      ) : (
        <div className="callout callout-neutral" role="status" aria-live="polite">
          {state === 'loading' ? 'Measuring Forge profile size…' : 'Forge profile size is unavailable.'}
        </div>
      )}
      <button type="button" className="btn btn-sm" aria-label="Refresh Forge profile size estimate" onClick={onRefresh} disabled={state === 'loading'}>
        {state === 'loading' ? 'Measuring…' : state === 'error' ? 'Retry measurement' : 'Refresh estimate'}
      </button>
      {forgeApi?.settings?.previewCacheCleanup && <CacheCleanup onCleared={onRefresh} />}
    </div>
  )
}

type CacheCleanupState =
  | { phase: 'idle' | 'measuring' | 'clearing' | 'expired' | 'previewError' | 'clearError' }
  | { phase: 'preview'; preview: CacheCleanupPreview }
  | { phase: 'done'; result: CacheCleanupResult }

function CacheCleanup({ onCleared }: { onCleared: () => void }) {
  const [state, setState] = useState<CacheCleanupState>({ phase: 'idle' })
  const busy = useRef(false)
  useEffect(() => {
    if (state.phase !== 'preview' || state.preview.estimatedBytes === 0) return
    const timer = setTimeout(() => {
      setState(current => current === state ? { phase: 'expired' } : current)
    }, Math.max(0, state.preview.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [state])
  const measure = async () => {
    const settings = forgeApi?.settings
    if (!settings || busy.current) return
    busy.current = true
    setState({ phase: 'measuring' })
    try {
      setState({ phase: 'preview', preview: await settings.previewCacheCleanup() })
    } catch {
      setState({ phase: 'previewError' })
    } finally {
      busy.current = false
    }
  }
  const clear = async () => {
    const settings = forgeApi?.settings
    if (!settings || busy.current || state.phase !== 'preview') return
    busy.current = true
    setState({ phase: 'clearing' })
    try {
      const result = await settings.clearCache({ previewId: state.preview.previewId })
      setState({ phase: 'done', result })
      onCleared()
    } catch {
      setState({ phase: 'clearError' })
    } finally {
      busy.current = false
    }
  }
  return <CacheCleanupControls state={state} onPreview={measure} onConfirm={clear} onCancel={() => setState({ phase: 'idle' })} />
}

export function CacheCleanupControls({ state, onPreview, onConfirm, onCancel }: {
  state: CacheCleanupState
  onPreview: () => void
  onConfirm: () => void
  onCancel: () => void
}) {
  const preview = state.phase === 'preview' ? state.preview : null
  const result = state.phase === 'done' ? state.result : null
  return (
    <section aria-label="Network cache">
      <h3 className="settings-section-title">Network cache</h3>
      <p className="row-detail">Forge caches network responses on this device. Clearing them may require downloading them again.</p>
      <div role="status" aria-live="polite">
        {state.phase === 'measuring' && 'Measuring network cache…'}
        {state.phase === 'clearing' && 'Clearing network cache…'}
        {state.phase === 'previewError' && 'Could not measure the network cache. Try previewing again.'}
        {state.phase === 'expired' && 'The estimate expired. Preview again before clearing the cache.'}
        {state.phase === 'clearError' && 'Cleanup could not be confirmed. Preview again to check the current cache size.'}
        {preview && (preview.estimatedBytes === 0 ? 'The network cache is empty.' :
          `Clear an estimated ${formatBytes(preview.estimatedBytes)} of cached network responses?`)}
        {result && (result.observedAfterBytes === null || result.estimatedFreedBytes === null
          ? 'Cache cleared. The remaining size could not be measured.'
          : `Cache cleared. Estimated reduction: ${formatBytes(result.estimatedFreedBytes)}. Remaining cache: ${formatBytes(result.observedAfterBytes)}.`)}
      </div>
      <div className="ag-actions">
        {preview && preview.estimatedBytes > 0 ? <>
          <button type="button" className="btn btn-sm" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onConfirm}>Clear network cache</button>
        </> : <button type="button" className="btn btn-sm" disabled={state.phase === 'measuring' || state.phase === 'clearing'} onClick={onPreview}>
          Preview cache cleanup
        </button>}
      </div>
    </section>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = units[0]
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024
    unit = units[index]
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`
}

interface SettingRowProps {
  name: string
  detail?: string
  check: ReactNode
}

function SettingRow({ name, detail, check }: SettingRowProps) {
  return (
    <div className="setting-row">
      <div className="row-main">
        <div className="row-name">{name}</div>
        {detail ? <div className="row-detail">{detail}</div> : null}
      </div>
      {check}
    </div>
  )
}

function Check({ good, label }: { good: boolean; label: string }) {
  return <span className="row-check good" style={!good ? { color: 'var(--danger)' } : undefined}>{good ? '✓' : '✗'} {label}</span>
}

/** Sidebar for the settings view: static panel index. */
export function SettingsSidebar() {
  return (
    <>
      <div className="sidebar-header">
        <span className="sidebar-title">Configuration</span>
      </div>
      <div className="sidebar-body">
        <div className="sidebar-section">
          <EmptyStateSettings />
        </div>
      </div>
    </>
  )
}

function EmptyStateSettings() {
  return (
    <div className="empty-state compact">
      <div className="empty-icon"><ForgeMark size={26} /></div>
      <h3>Forge AI</h3>
      <p>Local-first, open-source desktop AI coding environment for Windows.</p>
      <p className="empty-hint">OpenCode is available. OpenAI Codex and Gemini integrations are planned.</p>
    </div>
  )
}
