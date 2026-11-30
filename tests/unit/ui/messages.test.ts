import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../../../src/shared/domain'
import {
  buildMessageTimelineRows,
  mergeChronologicalMessages,
  workflowMessagePageRequest,
} from '../../../src/app/view-models/messages'

function message(patch: Partial<AgentMessage> = {}): AgentMessage {
  return {
    id: 'message-1',
    workflowId: 'workflow-1',
    senderId: 'agent-1',
    receiverId: null,
    type: 'handoff',
    taskId: 'task-1',
    content: 'The API is ready for review.',
    correlationId: null,
    createdAt: 1,
    ...patch,
  }
}

describe('workflow agent message timeline', () => {
  it('requests a bounded latest page while preserving workflow scope', () => {
    expect(workflowMessagePageRequest('workflow-1')).toEqual({ workflowId: 'workflow-1', limit: 50 })
    expect(workflowMessagePageRequest('workflow-1', 123)).toEqual({ workflowId: 'workflow-1', limit: 50, beforeCursor: 123 })
  })

  it('merges older, latest, and refreshed pages without duplicate messages', () => {
    const oldest = message({ id: 'message-1', createdAt: 1 })
    const newest = message({ id: 'message-2', createdAt: 2 })
    const arriving = message({ id: 'message-3', createdAt: 3 })

    expect(mergeChronologicalMessages([oldest, newest], [newest, arriving])).toEqual([oldest, newest, arriving])
  })

  it('preserves page order for messages with the same timestamp', () => {
    const first = message({ id: 'first', createdAt: 10 })
    const second = message({ id: 'second', createdAt: 10 })

    expect(mergeChronologicalMessages([first, second])).toEqual([first, second])
  })

  it('preserves database insertion order when the system clock moves backwards', () => {
    const earlierInsert = message({ id: 'message-1', createdAt: 10_000 })
    const laterInsert = message({ id: 'message-2', createdAt: 2_000 })

    expect(mergeChronologicalMessages([earlierInsert], [laterInsert])).toEqual([earlierInsert, laterInsert])
  })

  it('labels the sender, receiver, and originating task for cross-task messages', () => {
    const rows = buildMessageTimelineRows(
      [message({ senderId: 'agent-1', receiverId: 'agent-2', taskId: 'task-2' })],
      [
        { id: 'agent-1', role: 'backend engineer' },
        { id: 'agent-2', role: 'frontend engineer' },
      ],
      [
        { id: 'task-1', title: 'Build UI', objective: 'Build the user interface.' },
        { id: 'task-2', title: 'Implement API', objective: 'Implement the API.' },
      ]
    )

    expect(rows).toEqual([
      {
        message: message({ senderId: 'agent-1', receiverId: 'agent-2', taskId: 'task-2' }),
        senderLabel: 'backend engineer',
        receiverLabel: 'frontend engineer',
        taskLabel: 'Implement API',
      },
    ])
  })

  it('keeps workflow broadcasts and user messages understandable without task context', () => {
    const rows = buildMessageTimelineRows(
      [message({ senderId: 'user', receiverId: null, taskId: null, type: 'clarification' })],
      [],
      []
    )

    expect(rows[0]).toMatchObject({ senderLabel: 'Business Owner', receiverLabel: 'workflow', taskLabel: null })
  })
})
