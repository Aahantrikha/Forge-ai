import type { ChatSessionSummary, PersistedChatMessage, SaveChatMessageInput } from '../src/shared/chat'
import { ForgeErrorImpl } from '../src/shared/errors'
import type { ChatHistoryRepository } from './persistence/repositories'

export interface CreateChatSessionInput {
  modelSessionId: string
  providerSessionId: string
  title: string
  agentId: string
  providerId: string
  workspacePath: string
  modelId: string
}

/** Main-process facade for durable chat history. All writes are validated here. */
export class ChatHistoryService {
  constructor(private readonly repository: ChatHistoryRepository) {}

  createSession(input: CreateChatSessionInput): ChatSessionSummary {
    return this.repository.createSession(input)
  }

  listSessions(): ChatSessionSummary[] {
    return this.repository.listSessions()
  }

  getSession(sessionId: string): ChatSessionSummary | null {
    return this.repository.getSession(sessionId)
  }

  getMessages(sessionId: string): PersistedChatMessage[] {
    this.requireSession(sessionId)
    return this.repository.listMessages(sessionId)
  }

  saveMessage(input: SaveChatMessageInput): PersistedChatMessage {
    const session = this.requireSession(input.sessionId)
    if (input.role === 'user' && session.title === 'New chat' && session.messageCount === 0) {
      const title = input.content.trim().slice(0, 60)
      if (title) this.repository.updateTitle(input.sessionId, title)
    }
    const saved = this.repository.saveMessage(input)
    this.repository.touchSession(input.sessionId, saved.createdAt)
    return saved
  }

  private requireSession(sessionId: string): ChatSessionSummary {
    const session = this.repository.getSession(sessionId)
    if (!session) {
      throw new ForgeErrorImpl('NOT_FOUND', `Chat session "${sessionId}" was not found.`, { sessionId })
    }
    return session
  }
}
