import {
  AgentMessageSchema,
  newId,
  type AgentMessage,
  type AgentMessagePage as AgentMessageHistoryPage,
  type CreateMessageInput,
} from '../../../src/shared/domain'
import type { ForgeDatabase } from '../database'

interface MessageRow {
  id: string
  workflow_id: string
  sender_id: string
  receiver_id: string | null
  type: string
  task_id: string | null
  content: string
  correlation_id: string | null
  created_at: number
}

interface CursorMessageRow extends MessageRow { cursor: number }

/** Worker inbox cursor moves forward; renderer history pages backward from newest. */
interface AgentMessageInboxPage {
  messages: AgentMessage[]
  cursor: number
  hasMore: boolean
}

function map(row: MessageRow): AgentMessage {
  return AgentMessageSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    type: row.type,
    taskId: row.task_id,
    content: row.content,
    correlationId: row.correlation_id,
    createdAt: row.created_at,
  })
}

export class MessageRepository {
  private readonly closedInboxes = new Set<string>()

  constructor(private readonly store: ForgeDatabase) {}

  /** Called synchronously after the final inbox poll, before commit can yield. */
  closeInbox(agentId: string): void {
    this.closedInboxes.add(agentId)
  }

  isInboxClosed(agentId: string): boolean {
    return this.closedInboxes.has(agentId)
  }

  create(input: CreateMessageInput): AgentMessage {
    const id = input.id ?? newId()
    const createdAt = Date.now()
    this.store.db
      .prepare(`
        INSERT OR IGNORE INTO agent_messages (
          id, workflow_id, sender_id, receiver_id, type, task_id, content, correlation_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.workflowId,
        input.senderId,
        input.receiverId ?? null,
        input.type,
        input.taskId ?? null,
        input.content,
        input.correlationId ?? null,
        createdAt
      )
    return this.getById(id)!
  }

  getById(id: string): AgentMessage | null {
    const row = this.store.db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as MessageRow | undefined
    return row ? map(row) : null
  }

  listByWorkflow(workflowId: string): AgentMessage[] {
    return (
      this.store.db
        .prepare('SELECT * FROM agent_messages WHERE workflow_id = ? ORDER BY created_at ASC')
        .all(workflowId) as MessageRow[]
    ).map(map)
  }

  /** Newest bounded workflow page, returned in chronological order with a stable rowid cursor. */
  listWorkflowPage(workflowId: string, beforeCursor?: number, limit = 50): AgentMessageHistoryPage {
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const rows = beforeCursor === undefined
      ? this.store.db.prepare(`
          SELECT rowid AS cursor, * FROM agent_messages
          WHERE workflow_id = ?
          ORDER BY rowid DESC LIMIT ?
        `).all(workflowId, boundedLimit + 1) as CursorMessageRow[]
      : this.store.db.prepare(`
          SELECT rowid AS cursor, * FROM agent_messages
          WHERE workflow_id = ? AND rowid < ?
          ORDER BY rowid DESC LIMIT ?
        `).all(workflowId, beforeCursor, boundedLimit + 1) as CursorMessageRow[]
    const hasMore = rows.length > boundedLimit
    const page = rows.slice(0, boundedLimit)
    return {
      messages: page.map(map).reverse(),
      nextCursor: hasMore && page.length > 0 ? page[page.length - 1].cursor : null,
      hasMore,
    }
  }

  listByTask(workflowId: string, taskId: string): AgentMessage[] {
    return (
      this.store.db
        .prepare('SELECT * FROM agent_messages WHERE workflow_id = ? AND task_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(workflowId, taskId) as MessageRow[]
    ).map(map)
  }

  listByReceiver(receiverId: string, workflowId: string): AgentMessage[] {
    return (
      this.store.db
        .prepare('SELECT * FROM agent_messages WHERE receiver_id = ? AND workflow_id = ? ORDER BY created_at ASC')
        .all(receiverId, workflowId) as MessageRow[]
    ).map(map)
  }

  /** Direct messages to this worker plus workflow broadcasts, newest 50 in chronological display order. */
  listVisibleToAgent(agentId: string, workflowId: string, _taskId: string | null, limit = 50): AgentMessage[] {
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    return (
      this.store.db
        .prepare(`
          SELECT * FROM agent_messages
          WHERE workflow_id = ? AND (
            receiver_id = ? OR
            receiver_id IS NULL
          )
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `)
        .all(workflowId, agentId, boundedLimit) as MessageRow[]
    ).map(map).reverse()
  }

  /** Stable insertion cursor for messages visible before a worker turn begins. */
  latestVisibleCursor(agentId: string, workflowId: string): number {
    const row = this.store.db.prepare(`
      SELECT COALESCE(MAX(rowid), 0) AS cursor FROM agent_messages
      WHERE workflow_id = ? AND (receiver_id = ? OR receiver_id IS NULL)
    `).get(workflowId, agentId) as { cursor: number }
    return row.cursor
  }

  /** Chronological inbox page; cursor belongs to this agent and workflow only. */
  listVisiblePage(agentId: string, workflowId: string, cursor = 0, limit = 50): AgentMessageInboxPage {
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const rows = this.store.db.prepare(`
      SELECT rowid AS cursor, * FROM agent_messages
      WHERE workflow_id = ? AND rowid > ? AND (receiver_id = ? OR receiver_id IS NULL)
      ORDER BY rowid ASC LIMIT ?
    `).all(workflowId, cursor, agentId, boundedLimit + 1) as CursorMessageRow[]
    const page = rows.slice(0, boundedLimit)
    return {
      messages: page.map(map),
      cursor: page.length > 0 ? page[page.length - 1].cursor : cursor,
      hasMore: rows.length > boundedLimit,
    }
  }
}
