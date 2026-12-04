import { useEffect, useState } from 'react'
import { forgeApi } from '../shared/bridge'
import type { WorkspaceInfo } from '../shared/workspace'
import { ForgeMark, SidebarToggleIcon } from './icons'

/** App version from the existing app:get-info channel; null outside Electron or on failure. */
function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    const api = forgeApi?.app
    if (!api) return
    let active = true
    api.getInfo().then(
      (info) => {
        if (active && typeof info?.version === 'string' && info.version) setVersion(info.version)
      },
      () => {
        // Badge simply stays hidden; Settings surfaces runtime-info errors.
      }
    )
    return () => {
      active = false
    }
  }, [])
  return version
}

interface TitleBarProps {
  sidebarOpen: boolean
  workspace?: WorkspaceInfo | null
  activeFileName?: string | null
  isDirty?: boolean
  onToggleSidebar: () => void
}

/**
 * Top header bar: sidebar toggle, branding, app version, and active workspace/file.
 * Native window controls are handled by the OS window frame.
 */
export function TitleBar({
  sidebarOpen,
  workspace,
  activeFileName,
  isDirty,
  onToggleSidebar,
}: TitleBarProps) {
  const version = useAppVersion()
  return (
    <header className="titlebar">
      <div className="titlebar-left">
        <button
          type="button"
          className={`icon-btn${sidebarOpen ? ' is-on' : ''}`}
          onClick={onToggleSidebar}
          title={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
          aria-label={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
        >
          <SidebarToggleIcon size={16} />
        </button>
        <span className="brand-mark">
          <ForgeMark size={13} />
        </span>
        <span className="brand-name">Forge AI</span>
        {version ? (
          <span className="brand-stage" title={`Forge AI version ${version}`}>
            v{version}
          </span>
        ) : null}
        {workspace ? (
          <span className="titlebar-workspace-chip" title={workspace.path}>
            {workspace.name}
          </span>
        ) : null}
        {activeFileName ? (
          <span
            className={`titlebar-file-chip${isDirty ? ' is-dirty' : ''}`}
            title={isDirty ? `${activeFileName} — unsaved changes` : activeFileName}
          >
            {activeFileName}
            {isDirty ? <span className="dirty-dot" aria-label="Unsaved changes" /> : null}
          </span>
        ) : null}
      </div>
    </header>
  )
}
