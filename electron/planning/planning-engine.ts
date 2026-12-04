import { z } from 'zod'
import {
  CreatePlanRequestSchema,
  MAX_PLAN_FAILURE_ISSUE_LENGTH,
  MAX_PLAN_FAILURE_ISSUES,
  ModelSessionIdSchema,
  ProjectContextSchema,
  ProjectIdSchema,
  TimestampSchema,
  WorkflowIdSchema,
  type PlanArtifact,
  type ProjectContext,
} from '../../src/shared/domain'
import { ForgeErrorImpl, type ForgeErrorCode } from '../../src/shared/errors'
import type { GenerateTextResult, ModelGateway } from '../models/model-gateway'
import { buildPlannerPrompt, parsePlannerOutput, type PlannerParseError } from './planner-io'
import { DEFAULT_PLANNING_CONFIG, parsePlanningConfig, type PlanningConfig } from './planning-config'
import type { ProjectContextBuilder } from './project-context-builder'

/** Main-process-owned request. Renderer-supplied security/config fields are absent by design. */
const PlanningEngineRequestSchema = z
  .object({
    goal: CreatePlanRequestSchema.shape.goal,
    projectId: ProjectIdSchema,
    workflowId: WorkflowIdSchema,
    sessionId: ModelSessionIdSchema,
    createdAt: TimestampSchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
    signal: z.custom<AbortSignal>((value) => value instanceof AbortSignal).optional(),
  })
  .strict()

export type PlanningEngineRequest = z.infer<typeof PlanningEngineRequestSchema>

export interface PlanningEngineDependencies {
  contextBuilder: Pick<ProjectContextBuilder, 'build'>
  gateway: Pick<ModelGateway, 'generateText'>
  config?: PlanningConfig
  now?: () => number
}

export type PlanningEngineFailureReason =
  | 'invalid_request'
  | 'invalid_context'
  | 'context_failed'
  | 'prompt_failed'
  | 'generation_failed'
  | 'invalid_model_output'

/** Fixed, model-free classification for the known OpenCode free-usage refusal. */
export const PLANNER_USAGE_LIMIT_CODE = 'generation_failed: usage_limit_exceeded'
export const PLANNER_USAGE_LIMIT_MESSAGE =
  "The model provider's free usage limit has been reached. Subscribe to Go or switch to a model with available usage, then retry planning."

function isKnownUsageLimitError(error: ForgeErrorImpl): boolean {
  if (error.code !== 'PROVIDER_ERROR') return false
  // Inspect only to select fixed guidance. The provider message is never copied
  // into diagnostics, persisted workflow state, or a renderer-facing error.
  return /free usage exceeded/i.test(error.message) && /\bsubscribe to go\b/i.test(error.message)
}

export class PlanningEngineError extends ForgeErrorImpl {
  readonly stage: PlanningEngineFailureReason
  readonly reason: PlanningEngineFailureReason
  readonly issues: string[]
  /** Model-free diagnostics (schema path + code, or fixed categories). Safe to persist/emit. */
  readonly codes: string[]

  constructor(
    code: ForgeErrorCode,
    stage: PlanningEngineFailureReason,
    issues: Iterable<string>,
    details: Record<string, unknown> = {},
    codes: Iterable<string> = [`${stage}: ${code.toLowerCase()}`]
  ) {
    const bounded = boundedPlanningIssues(issues)
    super(code, `Planning failed during ${stage}.`, {
      stage,
      reason: stage,
      issues: bounded,
      ...details,
    })
    this.stage = stage
    this.reason = stage
    this.issues = bounded
    this.codes = boundedPlanningIssues(codes)
  }
}

function boundedPlanningIssues(issues: Iterable<string>): string[] {
  const result: string[] = []
  for (const issue of issues) {
    const bounded =
      issue.length > MAX_PLAN_FAILURE_ISSUE_LENGTH
        ? `${issue.slice(0, MAX_PLAN_FAILURE_ISSUE_LENGTH - 1)}…`
        : issue
    if (!result.includes(bounded)) result.push(bounded)
    if (result.length >= MAX_PLAN_FAILURE_ISSUES) break
  }
  return result
}

function zodIssues(error: z.ZodError): string[] {
  return boundedPlanningIssues(
    error.issues.map((issue) => {
      const path = issue.path.map((part) => String(part)).join('.')
      return path ? `${path}: ${issue.message}` : issue.message
    })
  )
}

function dependencyError(error: unknown, stage: PlanningEngineFailureReason): PlanningEngineError {
  if (error instanceof ForgeErrorImpl) {
    const codes = stage === 'generation_failed' && isKnownUsageLimitError(error)
      ? [PLANNER_USAGE_LIMIT_CODE]
      : [`${stage}: ${error.code.toLowerCase()}`]
    return new PlanningEngineError(error.code, stage, [`${error.code} during ${stage}.`], {}, codes)
  }
  return new PlanningEngineError('INTERNAL', stage, [`Operation failed during ${stage}.`])
}

function parserError(error: PlannerParseError): PlanningEngineError {
  return new PlanningEngineError(
    'PROVIDER_ERROR',
    'invalid_model_output',
    error.issues,
    { parserReason: error.reason },
    error.codes ?? [`output: ${error.reason}`]
  )
}

/**
 * Orchestrates planning only. It never persists artifacts, creates tasks,
 * schedules work, dispatches agents, executes commands, or evaluates approvals.
 */
export class PlanningEngine {
  private readonly config: PlanningConfig
  private readonly now: () => number

  constructor(private readonly dependencies: PlanningEngineDependencies) {
    this.config = parsePlanningConfig(dependencies.config ?? DEFAULT_PLANNING_CONFIG)
    this.now = dependencies.now ?? Date.now
  }

  async plan(input: PlanningEngineRequest): Promise<PlanArtifact> {
    const requestResult = PlanningEngineRequestSchema.safeParse(input)
    if (!requestResult.success) {
      throw new PlanningEngineError('INVALID_ARGUMENT', 'invalid_request', zodIssues(requestResult.error))
    }
    const request = requestResult.data

    const createdAt = request.createdAt ?? this.now()
    const createdAtResult = TimestampSchema.safeParse(createdAt)
    if (!createdAtResult.success) {
      throw new PlanningEngineError('INVALID_ARGUMENT', 'invalid_request', ['createdAt must be a non-negative integer.'])
    }

    let projectContext: ProjectContext
    try {
      projectContext = this.dependencies.contextBuilder.build(request.projectId)
    } catch (error) {
      throw dependencyError(error, 'context_failed')
    }

    const contextResult = ProjectContextSchema.safeParse(projectContext)
    if (!contextResult.success) {
      throw new PlanningEngineError('INVALID_ARGUMENT', 'invalid_context', zodIssues(contextResult.error))
    }
    if (contextResult.data.projectId !== request.projectId) {
      throw new PlanningEngineError('INVALID_ARGUMENT', 'invalid_context', [
        'Project context does not match the requested project.',
      ])
    }

    let prompt: string
    try {
      prompt = buildPlannerPrompt({
        goal: request.goal,
        workflowId: request.workflowId,
        projectContext: contextResult.data,
        config: this.config,
      })
    } catch (error) {
      throw dependencyError(error, 'prompt_failed')
    }

    let generated: GenerateTextResult
    try {
      generated = await this.dependencies.gateway.generateText({
        sessionId: request.sessionId,
        // Deny-all ceiling: a chat or worker session handed to the planner is
        // refused before any prompt is sent, so planning can never run with tools.
        executionProfile: 'planner',
        prompt,
        workflowId: request.workflowId,
        maxOutputBytes: this.config.maxOutputBytes,
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
    } catch (error) {
      throw dependencyError(error, 'generation_failed')
    }
    if (typeof generated?.text !== 'string' || typeof generated.truncated !== 'boolean') {
      throw new PlanningEngineError('INTERNAL', 'generation_failed', ['Generation returned an invalid result.'])
    }

    let parsed: ReturnType<typeof parsePlannerOutput>
    try {
      parsed = parsePlannerOutput({
        goal: request.goal,
        workflowId: request.workflowId,
        createdAt: createdAtResult.data,
        config: this.config,
        rawOutput: generated.text,
        truncated: generated.truncated,
      })
    } catch (error) {
      throw dependencyError(error, 'invalid_model_output')
    }

    if (!parsed.ok) throw parserError(parsed.error)
    return parsed.plan
  }
}
