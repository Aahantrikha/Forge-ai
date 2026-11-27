import type { AgentEvent } from '../../src/shared/agent'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ProviderAdapter } from '../models/provider-adapter'
import { EXECUTION_PROFILES } from '../opencode/execution-profiles'
import type { ReviewerPort, ReviewerResponse, ReviewRequest } from './ports'
import { buildReviewPrompt } from './reviewer'

/**
 * Real independent reviewer over the hardened OpenCode stack.
 *
 * - Uses the existing main-process `chat` execution profile: Forge tools
 *   read_file / list_directory / search_codebase only, every native tool
 *   denied by server config and the permission mediator. No run_command, no
 *   write_file / edit_file. No new, wider profile is introduced.
 * - The tool root is the task worktree (the verified head), so the reviewer
 *   can inspect the actual tree but nothing else.
 * - Every review is a NEW provider session; its id is the reviewer agent
 *   instance id, so it can never equal the implementing agent instance.
 * - The output is returned raw; VerificationService parses it strictly.
 */

export const REVIEWER_EXECUTION_PROFILE = 'chat' as const
export const DEFAULT_REVIEW_TIMEOUT_MS = 5 * 60_000

// Guard at module load: the reviewer must never be able to run commands or write.
const REVIEWER_TOOLS = EXECUTION_PROFILES[REVIEWER_EXECUTION_PROFILE].forgeTools
if (REVIEWER_TOOLS.some((tool) => !['read_file', 'list_directory', 'search_codebase'].includes(tool))) {
  throw new Error('The reviewer execution profile must be read-only.')
}

export type ReviewerAdapter = Pick<ProviderAdapter, 'createSession' | 'submitPrompt' | 'cancel'>

export interface OpencodeReviewerOptions {
  adapter: ReviewerAdapter
  /** Subscribes to the adapter's event sink; returns an unsubscribe function. */
  subscribe(listener: (event: AgentEvent) => void): () => void
  modelId?: string
  timeoutMs?: number
}

export class OpencodeReviewer implements ReviewerPort {
  constructor(private readonly options: OpencodeReviewerOptions) {}

  async review(request: ReviewRequest): Promise<ReviewerResponse> {
    const session = await this.options.adapter.createSession({
      workspacePath: request.worktreePath,
      executionProfile: REVIEWER_EXECUTION_PROFILE,
      title: `Forge review ${request.taskId.slice(0, 8)} @ ${request.headCommit.slice(0, 10)}`,
      ...(this.options.modelId ? { modelId: this.options.modelId } : {}),
    })
    const reviewerAgentId = `opencode-session:${session.id}`
    if (request.excludedAgentIds.includes(reviewerAgentId) || request.excludedAgentIds.includes(session.id)) {
      await this.options.adapter.cancel(session.id).catch(() => undefined)
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Reviewer session collides with the implementing agent instance.')
    }

    let text = ''
    let unsubscribe: () => void = () => undefined
    const finished = new Promise<void>((resolve, reject) => {
      unsubscribe = this.options.subscribe((event) => {
        if (event.sessionId !== session.id) return
        if (event.type === 'text_delta') text += event.delta
        else if (event.type === 'done') resolve()
        else if (event.type === 'error') reject(new ForgeErrorImpl('PROVIDER_ERROR', `Reviewer run failed: ${event.error}`))
      })
    })
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ForgeErrorImpl('TIMEOUT', `Reviewer did not finish within ${timeoutMs}ms.`)), timeoutMs)
      timer.unref?.()
    })
    const aborted = new Promise<never>((_, reject) => {
      request.signal?.addEventListener('abort', () => reject(new ForgeErrorImpl('CONFLICT', 'Review aborted.')), { once: true })
    })
    try {
      await this.options.adapter.submitPrompt({
        sessionId: session.id,
        prompt: buildReviewPrompt(request),
        workspacePath: request.worktreePath,
        executionProfile: REVIEWER_EXECUTION_PROFILE,
        ...(this.options.modelId ? { modelId: this.options.modelId } : {}),
      })
      await Promise.race([finished, timeout, aborted])
    } catch (error) {
      await this.options.adapter.cancel(session.id).catch(() => undefined)
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      unsubscribe()
    }
    return { reviewerAgentId, modelId: session.modelId ?? this.options.modelId ?? null, rawOutput: text }
  }
}
