import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ChatHistoryService } from '../../../electron/chat-history-service'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { withTempContext } from '../../helpers'

function createDurableSession(
  context: ReturnType<typeof createForgeContext>,
  service: ChatHistoryService,
  suffix: string
) {
  const modelSession = context.repositories.modelSessions.create({
    providerId: 'opencode',
    modelId: 'opencode/big-pickle',
    providerSessionId: `ses-${suffix}`,
    workspacePath: 'C:\\repo\\demo',
  })
  return service.createSession({
    modelSessionId: modelSession.id,
    providerSessionId: `ses-${suffix}`,
    title: `Chat ${suffix}`,
    agentId: 'opencode',
    providerId: 'opencode',
    workspacePath: 'C:\\repo\\demo',
    modelId: 'opencode/big-pickle',
  })
}

describe('chat history persistence', () => {
  it('persists a durable session with user and terminal assistant messages', () => {
    withTempContext((context) => {
      const service = new ChatHistoryService(context.repositories.chatHistory)
      const chatSession = createDurableSession(context, service, 'one')

      service.saveMessage({
        id: 'user-1',
        sessionId: chatSession.id,
        role: 'user',
        content: 'Reply REPRO-ONE',
        status: 'done',
        createdAt: 100,
      })
      service.saveMessage({
        id: 'assistant-1',
        sessionId: chatSession.id,
        role: 'assistant',
        content: 'REPRO-ONE',
        status: 'done',
        createdAt: 200,
      })

      const listed = service.listSessions()
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({
        id: chatSession.id,
        title: 'Chat one',
        workspacePath: 'C:\\repo\\demo',
        messageCount: 2,
        lastMessageAt: 200,
      })
      expect(service.getMessages(chatSession.id).map((message) => [message.role, message.content, message.status])).toEqual([
        ['user', 'Reply REPRO-ONE', 'done'],
        ['assistant', 'REPRO-ONE', 'done'],
      ])

      const association = context.database.db
        .prepare('SELECT model_session_id FROM chat_sessions WHERE id = ?')
        .get(chatSession.id) as { model_session_id: string }
      const modelSession = context.database.db
        .prepare('SELECT provider_session_id, workspace_path FROM model_sessions WHERE id = ?')
        .get(association.model_session_id)
      expect(modelSession).toMatchObject({ provider_session_id: 'ses-one', workspace_path: 'C:\\repo\\demo' })
    })
  })

  it('keeps new sessions isolated from older sessions', () => {
    withTempContext((context) => {
      const service = new ChatHistoryService(context.repositories.chatHistory)
      const first = createDurableSession(context, service, 'first')
      const second = createDurableSession(context, service, 'second')

      service.saveMessage({
        id: 'first-user',
        sessionId: first.id,
        role: 'user',
        content: 'first prompt',
        status: 'done',
        createdAt: 100,
      })
      service.saveMessage({
        id: 'second-user',
        sessionId: second.id,
        role: 'user',
        content: 'second prompt',
        status: 'done',
        createdAt: 200,
      })
      service.saveMessage({
        id: 'second-assistant',
        sessionId: second.id,
        role: 'assistant',
        content: 'second reply',
        status: 'done',
        createdAt: 300,
      })

      expect(service.listSessions().map((session) => session.title)).toEqual(['Chat second', 'Chat first'])
      expect(service.getMessages(first.id).map((message) => message.content)).toEqual(['first prompt'])
      expect(service.getMessages(second.id).map((message) => message.content)).toEqual(['second prompt', 'second reply'])
      expect(service.getSession(first.id)?.messageCount).toBe(1)
      expect(service.getSession(second.id)?.messageCount).toBe(2)
    })
  })

  it('survives restart and never persists streaming placeholders', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-chat-restart-'))
    const first = createForgeContext(dir)
    try {
      const service = new ChatHistoryService(first.repositories.chatHistory)
      const chatSession = createDurableSession(first, service, 'restart')
      service.saveMessage({
        id: 'restart-user',
        sessionId: chatSession.id,
        role: 'user',
        content: 'will this survive?',
        status: 'done',
        createdAt: 100,
      })
      service.saveMessage({
        id: 'restart-error',
        sessionId: chatSession.id,
        role: 'assistant',
        content: '',
        status: 'error',
        error: 'provider failed',
        createdAt: 200,
      })
      service.saveMessage({
        id: 'restart-aborted',
        sessionId: chatSession.id,
        role: 'assistant',
        content: 'partial',
        status: 'aborted',
        createdAt: 300,
      })
    } finally {
      disposeForgeContext(first)
    }

    const second = createForgeContext(dir)
    try {
      const service = new ChatHistoryService(second.repositories.chatHistory)
      const sessions = service.listSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0]).toMatchObject({ title: 'Chat restart', messageCount: 3 })
      expect(service.getMessages(sessions[0].id).map((message) => message.status)).toEqual([
        'done',
        'error',
        'aborted',
      ])
      const statuses = second.database.db.prepare('SELECT DISTINCT status FROM chat_messages ORDER BY status').all()
      expect(statuses).toEqual([{ status: 'aborted' }, { status: 'done' }, { status: 'error' }])
    } finally {
      disposeForgeContext(second)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('derives a readable title from the first user message without overwriting later prompts', () => {
    withTempContext((context) => {
      const service = new ChatHistoryService(context.repositories.chatHistory)
      const modelSession = context.repositories.modelSessions.create({
        providerId: 'opencode',
        modelId: 'opencode/big-pickle',
        providerSessionId: 'ses-title',
        workspacePath: 'C:\\repo\\demo',
      })
      const chatSession = service.createSession({
        modelSessionId: modelSession.id,
        providerSessionId: 'ses-title',
        title: 'New chat',
        agentId: 'opencode',
        providerId: 'opencode',
        workspacePath: 'C:\\repo\\demo',
        modelId: 'opencode/big-pickle',
      })

      service.saveMessage({
        id: 'title-user-1',
        sessionId: chatSession.id,
        role: 'user',
        content: 'Explain the persistence lifecycle',
        status: 'done',
        createdAt: 100,
      })
      expect(service.getSession(chatSession.id)?.title).toBe('Explain the persistence lifecycle')

      service.saveMessage({
        id: 'title-user-2',
        sessionId: chatSession.id,
        role: 'user',
        content: 'A different follow-up prompt',
        status: 'done',
        createdAt: 200,
      })
      expect(service.getSession(chatSession.id)?.title).toBe('Explain the persistence lifecycle')
    })
  })

  it('rejects messages associated with an unknown chat session', () => {
    withTempContext((context) => {
      const service = new ChatHistoryService(context.repositories.chatHistory)
      expect(() =>
        service.saveMessage({
          id: 'orphan',
          sessionId: 'missing-session',
          role: 'user',
          content: 'orphan',
          status: 'done',
        })
      ).toThrow(/Chat session "missing-session" was not found/)
    })
  })
})
