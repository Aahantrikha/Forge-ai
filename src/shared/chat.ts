/** Renderer-facing contracts for persisted chat history. */

export type ChatMessageRole = 'user' | 'assistant'

/** Only terminal states are persisted; streaming placeholders stay in memory. */
export type PersistedChatMessageStatus = 'done' | 'aborted' | 'error'

export interface PersistedChatMessage {
  id: string
  sessionId: string
  role: ChatMessageRole
  content: string
  status: PersistedChatMessageStatus
  error: string | null
  createdAt: number
}

export interface ChatSessionSummary {
  id: string
  title: string
  agentId: string
  providerId: string
  workspacePath: string
  modelId: string
  providerSessionId: string
  status: 'active' | 'closed' | 'error'
  createdAt: number
  updatedAt: number
  messageCount: number
  lastMessageAt: number | null
}

export interface ChatSessionDetail extends ChatSessionSummary {
  messages: PersistedChatMessage[]
}

export interface SaveChatMessageInput {
  id: string
  sessionId: string
  role: ChatMessageRole
  content: string
  status: PersistedChatMessageStatus
  error?: string
  createdAt?: number
}
