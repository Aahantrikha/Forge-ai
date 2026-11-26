import type { ChatSessionSummary } from '../shared/chat'
import { EmptyState } from '../components/EmptyState'
import { DatabaseIcon, FolderIcon, HistoryIcon } from '../components/icons'

interface HistoryViewProps {
  sessions: ChatSessionSummary[]
  loading: boolean
  error: string | null
  onOpenSession: (session: ChatSessionSummary) => void
  onRefresh: () => void
}

interface HistorySidebarProps {
  sessions: ChatSessionSummary[]
  loading: boolean
  onOpenSession: (session: ChatSessionSummary) => void
}

function formatTimestamp(timestamp: number | null): string {
  if (!timestamp) return 'No messages'
  return new Date(timestamp).toLocaleString()
}

function SessionList({
  sessions,
  onOpenSession,
  compact = false,
}: {
  sessions: ChatSessionSummary[]
  onOpenSession: (session: ChatSessionSummary) => void
  compact?: boolean
}) {
  return (
    <div className={compact ? 'history-list compact' : 'history-list'}>
      {sessions.map((session) => (
        <button
          key={session.id}
          type="button"
          className="history-session"
          onClick={() => onOpenSession(session)}
          title={`Open ${session.title}`}
        >
          <span className="history-session-icon">
            <HistoryIcon size={compact ? 16 : 20} />
          </span>
          <span className="history-session-main">
            <span className="history-session-title">{session.title}</span>
            <span className="history-session-meta">
              {session.agentId} · {session.messageCount} {session.messageCount === 1 ? 'message' : 'messages'} ·{' '}
              {formatTimestamp(session.lastMessageAt ?? session.updatedAt)}
            </span>
            {!compact ? (
              <span className="history-session-path">
                <FolderIcon size={12} /> {session.workspacePath}
              </span>
            ) : null}
          </span>
        </button>
      ))}
    </div>
  )
}

/** Conversation history index backed by durable chat sessions. */
export function HistoryView({ sessions, loading, error, onOpenSession, onRefresh }: HistoryViewProps) {
  return (
    <section className="view" aria-label="History">
      <header className="view-header">
        <h1 className="view-title">History</h1>
        <span className="view-sub">Conversation history · SQLite</span>
        <button type="button" className="btn btn-sm" onClick={onRefresh} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>
      {error ? <div className="history-error" role="alert">{error}</div> : null}
      {sessions.length === 0 ? (
        <div className="centered-content">
          <EmptyState
            icon={<HistoryIcon size={36} />}
            title="No conversation history yet"
            body="Chats are saved here as you use them. Start a new chat and send a message to see it listed."
            hint={loading ? 'Loading history…' : undefined}
          />
        </div>
      ) : (
        <div className="history-content">
          <SessionList sessions={sessions} onOpenSession={onOpenSession} />
        </div>
      )}
    </section>
  )
}

/** Sidebar for the history view. */
export function HistorySidebar({ sessions, loading, onOpenSession }: HistorySidebarProps) {
  return (
    <>
      <div className="sidebar-header">
        <span className="sidebar-title">Archive</span>
      </div>
      <div className="sidebar-body">
        <div className="sidebar-section">
          {sessions.length === 0 ? (
            <EmptyState
              compact
              icon={<DatabaseIcon size={24} />}
              title={loading ? 'Loading sessions…' : 'No stored sessions'}
              body="Chats are saved here as soon as you send the first message."
            />
          ) : (
            <SessionList sessions={sessions} onOpenSession={onOpenSession} compact />
          )}
        </div>
      </div>
    </>
  )
}
