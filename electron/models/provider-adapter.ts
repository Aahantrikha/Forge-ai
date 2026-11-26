import type {
  AgentAuthStatus,
  AgentCapabilities,
  AgentEvent,
  AgentModel,
  AgentSession,
  CreateSessionOptions,
  ProviderId,
  SubmitPromptOptions,
} from '../../src/shared/agent'

export interface ProviderSession extends AgentSession {
  providerId: ProviderId
}

/**
 * Main-process-owned security ceiling for a session. Never accepted from the
 * renderer and distinct from user-customizable Agent Profiles.
 */
export type ProviderExecutionProfile = 'planner' | 'chat' | 'worker'

export interface ProviderCreateSessionOptions extends CreateSessionOptions {
  /** Required by providers that can execute tools; they refuse a session without one. */
  executionProfile?: ProviderExecutionProfile
  workflowId?: string
  agentId?: string
  taskId?: string
  correlationId?: string
}

export interface ProviderSubmitPromptOptions extends SubmitPromptOptions {
  /**
   * The profile the trusted caller expects this session to have. Providers that
   * can execute tools refuse a prompt without one, or for a session bound to a
   * different profile, so one entry point can never drive another's session.
   */
  executionProfile?: ProviderExecutionProfile
  workflowId?: string
  agentId?: string
  taskId?: string
  correlationId?: string
}

export interface ProviderAdapter {
  readonly id: ProviderId
  readonly capabilities: AgentCapabilities
  checkAuth(): Promise<AgentAuthStatus>
  listModels(): Promise<AgentModel[]>
  createSession(options: ProviderCreateSessionOptions): Promise<ProviderSession>
  submitPrompt(options: ProviderSubmitPromptOptions): Promise<void>
  cancel(sessionId: string, workspacePath?: string): Promise<void>
  dispose(): Promise<void>
}

export type ProviderEventSink = (event: AgentEvent) => void

export type ProviderAdapterFactory = (onEvent: ProviderEventSink) => ProviderAdapter
