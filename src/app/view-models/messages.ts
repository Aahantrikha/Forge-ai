import type { AgentMessage, ListAgentMessagePageRequest } from '../../shared/domain'

export interface MessageAgentLabel {
  id: string
  role: string
}

export interface MessageTaskLabel {
  id: string
  title: string | null
  objective: string
}

export interface MessageTimelineRow {
  message: AgentMessage
  senderLabel: string
  receiverLabel: string
  taskLabel: string | null
}

/** A task-detail timeline is workflow-scoped so broadcasts and cross-task handoffs remain visible. */
export function workflowMessagePageRequest(workflowId: string, beforeCursor?: number): ListAgentMessagePageRequest {
  return { workflowId, limit: 50, ...(beforeCursor === undefined ? {} : { beforeCursor }) }
}

/**
 * Merge adjacent message pages while preserving their database order and removing duplicate IDs.
 * `createdAt` is display metadata, not an ordering key: the wall clock can move backwards.
 */
export function mergeChronologicalMessages(...pages: ReadonlyArray<readonly AgentMessage[]>): AgentMessage[] {
  const unique = new Map<string, AgentMessage>()
  for (const page of pages) {
    for (const message of page) {
      if (!unique.has(message.id)) unique.set(message.id, message)
    }
  }
  return [...unique.values()]
}

export function buildMessageTimelineRows(
  messages: readonly AgentMessage[],
  agents: readonly MessageAgentLabel[],
  tasks: readonly MessageTaskLabel[]
): MessageTimelineRow[] {
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.role]))
  const taskNames = new Map(tasks.map((task) => [task.id, task.title || task.objective]))
  const displayAgent = (id: string) => agentNames.get(id) ?? id

  return messages.map((message) => ({
    message,
    senderLabel: message.senderId === 'user' ? 'Business Owner' : displayAgent(message.senderId),
    receiverLabel: message.receiverId ? displayAgent(message.receiverId) : 'workflow',
    taskLabel: message.taskId ? taskNames.get(message.taskId) ?? message.taskId : null,
  }))
}
