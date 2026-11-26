import type {
  ChatSessionSummary,
  PersistedChatMessage,
  SaveChatMessageInput,
} from '../../../src/shared/chat'
import { newId } from '../../../src/shared/domain'
import type { ForgeDatabase } from '../database'
import { now } from './helpers'

interface ChatSessionRow {
  id: string
  model_session_id: string
  provider_session_id: string
  title: string
  agent_id: string
  provider_id: string
  workspace_path: string
  model_id: string
  status: string
  created_at: number
  updated_at: number
}

interface ChatSessionStatsRow {
  message_count: number
  last_message_at: number | null
}

interface ChatMessageRow {
  id: string
  session_id: string
  role: string
  content: string
  status: string
  error: string | null
  created_at: number
}

interface CreateChatSessionInput {
  modelSessionId: string
  providerSessionId: string
  title: string
  agentId: string
  providerId: string
  workspacePath: string
  modelId: string
}

function mapSession(row: ChatSessionRow, stats: ChatSessionStatsRow): ChatSessionSummary {
  return {
    id: row.id,
    title: row.title,
    agentId: row.agent_id,
    providerId: row.provider_id,
    workspacePath: row.workspace_path,
    modelId: row.model_id,
    providerSessionId: row.provider_session_id,
    status: row.status as ChatSessionSummary['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: stats.message_count,
    lastMessageAt: stats.last_message_at,
  }
}

function mapMessage(row: ChatMessageRow): PersistedChatMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as PersistedChatMessage['role'],
    content: row.content,
    status: row.status as PersistedChatMessage['status'],
    error: row.error,
    createdAt: row.created_at,
  }
}

export class ChatHistoryRepository {
  constructor(private readonly store: ForgeDatabase) {}

  createSession(input: CreateChatSessionInput): ChatSessionSummary {
    const id = newId()
    const timestamp = now()
    this.store.db
      .prepare(`
        INSERT INTO chat_sessions (
          id, model_session_id, provider_session_id, title, agent_id, provider_id,
          workspace_path, model_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      `)
      .run(
        id,
        input.modelSessionId,
        input.providerSessionId,
        input.title,
        input.agentId,
        input.providerId,
        input.workspacePath,
        input.modelId,
        timestamp,
        timestamp
      )
    return this.getSession(id)!
  }

  getSession(sessionId: string): ChatSessionSummary | null {
    const row = this.store.db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sessionId) as
      | ChatSessionRow
      | undefined
    if (!row) return null
    const stats = this.store.db
      .prepare('SELECT COUNT(*) AS message_count, MAX(created_at) AS last_message_at FROM chat_messages WHERE session_id = ?')
      .get(sessionId) as ChatSessionStatsRow
    return mapSession(row, stats)
  }

  listSessions(): ChatSessionSummary[] {
    const rows = this.store.db
      .prepare(`
        SELECT s.*, COUNT(m.id) AS message_count, MAX(m.created_at) AS last_message_at
        FROM chat_sessions s
        LEFT JOIN chat_messages m ON m.session_id = s.id
        GROUP BY s.id
        ORDER BY COALESCE(MAX(m.created_at), s.updated_at) DESC, s.created_at DESC
      `)
      .all() as Array<ChatSessionRow & ChatSessionStatsRow>
    return rows.map((row) => mapSession(row, row))
  }

  saveMessage(input: SaveChatMessageInput): PersistedChatMessage {
    const createdAt = input.createdAt ?? now()
    this.store.db
      .prepare(`
        INSERT INTO chat_messages (id, session_id, role, content, status, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          status = excluded.status,
          error = excluded.error,
          created_at = excluded.created_at
      `)
      .run(input.id, input.sessionId, input.role, input.content, input.status, input.error ?? null, createdAt)
    return this.getMessage(input.id)!
  }

  getMessage(messageId: string): PersistedChatMessage | null {
    const row = this.store.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(messageId) as
      | ChatMessageRow
      | undefined
    return row ? mapMessage(row) : null
  }

  listMessages(sessionId: string): PersistedChatMessage[] {
    const rows = this.store.db
      .prepare('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as ChatMessageRow[]
    return rows.map(mapMessage)
  }

  updateTitle(sessionId: string, title: string): void {
    this.store.db.prepare('UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?').run(title, now(), sessionId)
  }

  touchSession(sessionId: string, updatedAt = now()): void {
    this.store.db.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(updatedAt, sessionId)
  }
}
