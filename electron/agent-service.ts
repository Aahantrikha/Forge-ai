import type { BrowserWindow } from 'electron'
import { IpcChannels } from '../src/shared/ipc'
import type {
  AgentAuthStatus,
  AgentEvent,
  AgentId,
  AgentModel,
  AgentSession,
  CreateSessionOptions,
  SubmitPromptOptions,
} from '../src/shared/agent'
import { ForgeErrorImpl } from '../src/shared/errors'
import type { ChatHistoryService } from './chat-history-service'
import type { GatewaySession, ModelGateway } from './models/model-gateway'

export class AgentService {
  private readonly getWindow: () => BrowserWindow | null
  private readonly gateway: ModelGateway
  private readonly history: ChatHistoryService

  constructor(getWindow: () => BrowserWindow | null, gateway: ModelGateway, history: ChatHistoryService) {
    this.getWindow = getWindow
    this.gateway = gateway
    this.history = history
  }

  broadcastEvent(event: AgentEvent): void {
    const win = this.getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(IpcChannels.agentEvent, event)
    }
  }

  async checkAuth(agentId: AgentId): Promise<AgentAuthStatus> {
    try {
      return await this.gateway.checkAuth(agentId)
    } catch {
      const milestone = agentId === 'codex' ? 'Milestone 4' : 'Milestone 5'
      const name = agentId === 'codex' ? 'OpenAI Codex' : 'Gemini via Antigravity CLI'
      return {
        agentId,
        providerId: agentId,
        state: 'unauthenticated',
        connectedProviders: [],
        details: `${name} adapter is scheduled for ${milestone}. No simulated credentials or fake activity.`,
        loginMethod: 'none',
      }
    }
  }

  async listModels(agentId: AgentId): Promise<AgentModel[]> {
    try {
      const catalogs = await this.gateway.listModels(agentId)
      return catalogs.flatMap((catalog) => catalog.models)
    } catch {
      return []
    }
  }

  async createSession(agentId: AgentId, options: CreateSessionOptions): Promise<AgentSession> {
    const session = await this.gateway.createSession({
      providerId: agentId,
      workspacePath: options.workspacePath,
      modelId: options.modelId,
      title: options.title,
      // Chat is always the read-only chat profile; the renderer cannot choose another.
      executionProfile: 'chat',
    })
    const chatSession = this.history.createSession({
      modelSessionId: session.id,
      providerSessionId: session.providerSessionId,
      title: options.title?.trim() || 'New chat',
      agentId,
      providerId: session.providerId,
      workspacePath: session.workspacePath,
      modelId: session.modelId,
    })
    return this.toAgentSession(session, chatSession.id)
  }

  async submitPrompt(agentId: AgentId, options: SubmitPromptOptions): Promise<void> {
    this.requireChatSession(agentId, options.sessionId)
    await this.gateway.submitPrompt({
      providerId: agentId,
      sessionId: options.sessionId,
      prompt: options.prompt,
      modelId: options.modelId,
      // Chat can only ever drive a chat-profile session. Non-chat sessions are
      // refused here (chat-history ownership), by the gateway (in-process
      // profile, or the profile derived from the persisted record: agent =>
      // worker, workflow without agent => planner) and by the provider
      // (binding profile; rebind never resumes a planner or agent session as chat).
      executionProfile: 'chat',
      // The workspace root is the one persisted when main created the session.
      // A renderer-supplied path on a later prompt must not be able to change it.
    })
  }

  async cancel(agentId: AgentId, sessionId: string, workspacePath?: string): Promise<void> {
    this.requireChatSession(agentId, sessionId)
    await this.gateway.cancel(sessionId, agentId, 'chat')
    void workspacePath
  }

  /**
   * The renderer names sessions by ID. Only sessions main itself created
   * through the chat entry point (and recorded in chat history) qualify; an
   * agent's or the planner's session ID is refused before any provider call.
   */
  private requireChatSession(agentId: AgentId, sessionId: string): void {
    const owned = this.history
      .listSessions()
      .some((session) => session.providerSessionId === sessionId && session.agentId === agentId)
    if (!owned) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Chat can only act on chat sessions it created.', { sessionId })
    }
  }

  async dispose(): Promise<void> {
    await this.gateway.dispose()
  }

  private toAgentSession(session: GatewaySession, chatSessionId?: string): AgentSession {
    return {
      id: session.providerSessionId,
      agentId: session.providerId as AgentId,
      providerId: session.providerId,
      workspacePath: session.workspacePath,
      modelId: session.modelId,
      createdAt: session.record.createdAt,
      chatSessionId,
    }
  }
}
