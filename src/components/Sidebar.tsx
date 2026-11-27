import type { AgentTab } from '../app/agent-workspace'
import type { ViewId } from '../app/navigation'
import { AgentsSidebar } from '../views/agents/AgentsSidebar'
import type { AgentSession } from '../shared/agent'
import type { ChatSessionSummary } from '../shared/chat'
import type { FileTreeNode, OpenedFile, WorkspaceEntry, WorkspaceInfo, WorkspaceResult } from '../shared/workspace'
import { ChatSidebar } from '../views/ChatView'
import { HistorySidebar } from '../views/HistoryView'
import { SettingsSidebar } from '../views/SettingsView'
import { WorkspaceSidebar } from '../views/WorkspaceView'

interface SidebarProps {
  view: ViewId
  workspace: WorkspaceInfo | null
  tree: FileTreeNode | null
  activeFile: OpenedFile | null
  loading: boolean
  /** Passed through to sidebars that need the global new-chat action. */
  onNewChat: () => void
  activeSession: AgentSession | null
  newChatDisabled: boolean
  chatSessions: ChatSessionSummary[]
  historyLoading: boolean
  onOpenHistorySession: (session: ChatSessionSummary) => void
  onOpenFolder: () => Promise<void>
  onOpenFile: () => Promise<void>
  onSelectFile: (node: FileTreeNode) => Promise<void>
  onRefreshTree: () => Promise<void>
  onSwitchWorkspace: (path: string) => Promise<void>
  onCreateEntry: (parentPath: string, name: string, type: 'file' | 'directory') => Promise<WorkspaceResult<WorkspaceEntry> | null>
  onRenameEntry: (entryPath: string, newName: string) => Promise<WorkspaceResult<WorkspaceEntry> | null>
  onDeleteEntry: (entryPath: string) => Promise<void>
  /** Agent Workspace section (only used when view === 'agents'). */
  agentTab: AgentTab
  onAgentTab: (tab: AgentTab) => void
}

/** Contextual sidebar: content is owned by each view module and rendered by view id. */
export function Sidebar({
  view,
  workspace,
  tree,
  activeFile,
  loading,
  activeSession,
  newChatDisabled,
  chatSessions,
  historyLoading,
  onOpenHistorySession,
  onNewChat,
  onOpenFolder,
  onOpenFile,
  onSelectFile,
  onRefreshTree,
  onSwitchWorkspace,
  onCreateEntry,
  onRenameEntry,
  onDeleteEntry,
  agentTab,
  onAgentTab,
}: SidebarProps) {
  return (
    <div className="sidebar">
      {view === 'chat' ? (
        <ChatSidebar onNewChat={onNewChat} activeSession={activeSession} newChatDisabled={newChatDisabled} />
      ) : view === 'workspace' ? (
        <WorkspaceSidebar
          workspace={workspace}
          tree={tree}
          activeFile={activeFile}
          loading={loading}
          onOpenFolder={onOpenFolder}
          onOpenFile={onOpenFile}
          onSelectFile={onSelectFile}
          onRefreshTree={onRefreshTree}
          onSwitchWorkspace={onSwitchWorkspace}
          onCreateEntry={onCreateEntry}
          onRenameEntry={onRenameEntry}
          onDeleteEntry={onDeleteEntry}
        />
      ) : view === 'agents' ? (
        <AgentsSidebar tab={agentTab} onTab={onAgentTab} />
      ) : view === 'history' ? (
        <HistorySidebar
          sessions={chatSessions}
          loading={historyLoading}
          onOpenSession={onOpenHistorySession}
        />
      ) : (
        <SettingsSidebar />
      )}
    </div>
  )
}
