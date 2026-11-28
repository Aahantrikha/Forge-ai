import type { ForgeDatabase } from '../database'
import { ProjectRepository } from './project-repository'
import { WorkflowRepository } from './workflow-repository'
import { TaskRepository } from './task-repository'
import { AgentRepository } from './agent-repository'
import { AgentTaskRepository } from './agent-task-repository'
import { MessageRepository } from './message-repository'
import { ArtifactRepository } from './artifact-repository'
import { ApprovalRepository } from './approval-repository'
import { EventRepository } from './event-repository'
import { ModelSessionRepository } from './model-session-repository'
import { ExecutionRecordRepository } from './execution-record-repository'
import { CheckpointRepository } from './checkpoint-repository'
import { WorktreeRepository } from './worktree-repository'
import { ChatHistoryRepository } from './chat-history-repository'
import { AgentProfileRepository } from './agent-profile-repository'
import { TaskAssignmentRepository } from './task-assignment-repository'
import { DispatchRepository } from './dispatch-repository'
import { VerificationRepository } from './verification-repository'
import { IntegrationRepository } from './integration-repository'

export interface Repositories {
  projects: ProjectRepository
  workflows: WorkflowRepository
  tasks: TaskRepository
  agents: AgentRepository
  agentTasks: AgentTaskRepository
  messages: MessageRepository
  artifacts: ArtifactRepository
  approvals: ApprovalRepository
  events: EventRepository
  modelSessions: ModelSessionRepository
  executions: ExecutionRecordRepository
  checkpoints: CheckpointRepository
  worktrees: WorktreeRepository
  chatHistory: ChatHistoryRepository
  agentProfiles: AgentProfileRepository
  taskAssignments: TaskAssignmentRepository
  dispatch: DispatchRepository
  verification: VerificationRepository
  integration: IntegrationRepository
}

export function createRepositories(store: ForgeDatabase): Repositories {
  return {
    projects: new ProjectRepository(store),
    workflows: new WorkflowRepository(store),
    tasks: new TaskRepository(store),
    agents: new AgentRepository(store),
    agentTasks: new AgentTaskRepository(store),
    messages: new MessageRepository(store),
    artifacts: new ArtifactRepository(store),
    approvals: new ApprovalRepository(store),
    events: new EventRepository(store),
    modelSessions: new ModelSessionRepository(store),
    executions: new ExecutionRecordRepository(store),
    checkpoints: new CheckpointRepository(store),
    worktrees: new WorktreeRepository(store),
    chatHistory: new ChatHistoryRepository(store),
    agentProfiles: new AgentProfileRepository(store),
    taskAssignments: new TaskAssignmentRepository(store),
    dispatch: new DispatchRepository(store),
    verification: new VerificationRepository(store),
    integration: new IntegrationRepository(store),
  }
}

export * from './project-repository'
export * from './workflow-repository'
export * from './task-repository'
export * from './agent-repository'
export * from './agent-task-repository'
export * from './message-repository'
export * from './artifact-repository'
export * from './approval-repository'
export * from './event-repository'
export * from './model-session-repository'
export * from './execution-record-repository'
export * from './checkpoint-repository'
export * from './worktree-repository'
export * from './chat-history-repository'
export * from './agent-profile-repository'
export * from './task-assignment-repository'
export * from './dispatch-repository'
export * from './verification-repository'
export * from './integration-repository'
