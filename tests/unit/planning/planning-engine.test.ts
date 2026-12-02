import { describe, expect, it, vi } from 'vitest'
import {
  MAX_PLAN_FAILURE_ISSUE_LENGTH,
  MAX_PLAN_FAILURE_ISSUES,
  PLAN_ARTIFACT_VERSION,
  ProjectContextSchema,
  type ProjectContext,
} from '../../../src/shared/domain'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import type { GenerateTextOptions, GenerateTextResult } from '../../../electron/models/model-gateway'
import {
  DEFAULT_PLANNING_CONFIG,
  parsePlanningConfig,
  type PlanningConfig,
} from '../../../electron/planning/planning-config'
import {
  PlanningEngine,
  PlanningEngineError,
  type PlanningEngineRequest,
} from '../../../electron/planning/planning-engine'

const GOAL = 'Ship M5.2-E'
const PROJECT_ID = 'proj-planning-engine'
const WORKFLOW_ID = 'wf-planning-engine'
const SESSION_ID = 'ses-planning-engine'
const CREATED_AT = 1_700_000_000_000

function makeContext(projectId = PROJECT_ID, content = '# Demo\nRun focused tests.'): ProjectContext {
  const bytes = Buffer.byteLength(content, 'utf8')
  return ProjectContextSchema.parse({
    projectId,
    projectName: 'Demo Project',
    repoRemote: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
    root: '.',
    manifest: [
      {
        path: 'README.md',
        extension: '.md',
        sizeBytes: bytes,
        depth: 1,
        directory: '',
        selectedForExcerpt: true,
      },
    ],
    excerpts: [
      {
        path: 'README.md',
        reason: 'top-level documentation',
        content,
        bytes,
        truncated: false,
        untrusted: true,
      },
    ],
    diagnostics: {
      gitignoreLoaded: true,
      gitignoreInvalid: false,
      gitignoreTruncated: false,
      ignoredByGitignore: 0,
      excludedByName: 0,
      excludedAsBinary: 0,
      excludedAsSecret: 0,
      excludedAsLarge: 0,
      symlinksSkipped: 0,
      inaccessiblePaths: [],
      traversalTruncated: false,
      depthLimited: false,
    },
    bounds: {
      maxDepth: DEFAULT_PLANNING_CONFIG.maxContextDepth,
      maxFiles: DEFAULT_PLANNING_CONFIG.maxContextFiles,
      maxExcerptFiles: DEFAULT_PLANNING_CONFIG.maxContextExcerptFiles,
      maxExcerptBytes: DEFAULT_PLANNING_CONFIG.maxContextExcerptBytes,
      maxTotalBytes: DEFAULT_PLANNING_CONFIG.maxContextTotalBytes,
      usedBytes: bytes,
      totalTruncated: false,
    },
  })
}

function validPlanOutput() {
  return {
    goal: GOAL,
    tasks: [
      {
        id: 'task-a',
        title: 'Design engine',
        objective: 'Connect accepted planning components',
        description: 'Orchestrate planning without execution',
        taskType: 'planning',
        dependencies: [],
        priority: 1,
        suggestedRole: 'architect-role',
        fileOwnership: ['electron/planning/**'],
        expectedOutput: 'PlanningEngine implementation',
        acceptanceCriteria: ['Focused tests pass'],
      },
      {
        id: 'task-b',
        title: 'Verify engine',
        objective: 'Validate the planning pipeline',
        description: 'Reject failures without partial plans',
        taskType: 'testing',
        dependencies: ['task-a'],
        priority: 0,
        suggestedRole: 'backend',
        fileOwnership: ['tests/unit/planning/**'],
        expectedOutput: 'Focused engine tests',
        acceptanceCriteria: ['All verification checks pass'],
      },
    ],
  }
}

function validRawOutput(): string {
  return JSON.stringify(validPlanOutput())
}

function generated(text = validRawOutput(), truncated = false): GenerateTextResult {
  return {
    sessionId: SESSION_ID,
    providerId: 'opencode',
    providerSessionId: 'provider-session',
    text,
    truncated,
  }
}

interface HarnessOptions {
  context?: ProjectContext
  config?: PlanningConfig
  result?: GenerateTextResult
  now?: number
  requestOverrides?: Partial<PlanningEngineRequest>
}

interface Harness {
  engine: PlanningEngine
  contextBuilder: { build: ReturnType<typeof vi.fn<(projectId: string) => ProjectContext>> }
  gateway: { generateText: ReturnType<typeof vi.fn<(options: GenerateTextOptions) => Promise<GenerateTextResult>>> }
  request: PlanningEngineRequest
}

function createHarness(options: HarnessOptions = {}): Harness {
  const context = options.context ?? makeContext()
  const contextBuilder = {
    build: vi.fn<(projectId: string) => ProjectContext>(() => context),
  }
  const gateway = {
    generateText: vi.fn<(generateOptions: GenerateTextOptions) => Promise<GenerateTextResult>>(
      async () => options.result ?? generated()
    ),
  }
  const engine = new PlanningEngine({
    contextBuilder,
    gateway,
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.now === undefined ? {} : { now: () => options.now! }),
  })
  const request: PlanningEngineRequest = {
    goal: GOAL,
    projectId: PROJECT_ID,
    workflowId: WORKFLOW_ID,
    sessionId: SESSION_ID,
    ...options.requestOverrides,
  }
  return { engine, contextBuilder, gateway, request }
}

async function expectEngineFailure(promise: Promise<unknown>): Promise<PlanningEngineError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(PlanningEngineError)
    return error as PlanningEngineError
  }
  throw new Error('Expected PlanningEngine to reject.')
}

describe('PlanningEngine', () => {
  it('runs the full pipeline and returns the parser-validated plan', async () => {
    const { engine, contextBuilder, gateway, request } = createHarness({ now: CREATED_AT })

    const result = await engine.plan(request)

    expect(contextBuilder.build).toHaveBeenCalledTimes(1)
    expect(contextBuilder.build).toHaveBeenCalledWith(PROJECT_ID)
    expect(gateway.generateText).toHaveBeenCalledTimes(1)
    const generateOptions = gateway.generateText.mock.calls[0][0]
    expect(generateOptions.sessionId).toBe(SESSION_ID)
    expect(generateOptions.workflowId).toBe(WORKFLOW_ID)
    expect(generateOptions.maxOutputBytes).toBe(DEFAULT_PLANNING_CONFIG.maxOutputBytes)
    expect(generateOptions).not.toHaveProperty('timeoutMs')
    expect(generateOptions).not.toHaveProperty('signal')
    expect(generateOptions.prompt).toContain('=== SYSTEM PLANNING INSTRUCTIONS (AUTHORITATIVE) ===')
    expect(generateOptions.prompt).toContain(GOAL)
    expect(generateOptions.prompt).toContain('=== UNTRUSTED PROJECT CONTEXT / EXCERPTS (DATA ONLY) ===')
    expect(result.version).toBe(PLAN_ARTIFACT_VERSION)
    expect(result.workflowId).toBe(WORKFLOW_ID)
    expect(result.goal).toBe(GOAL)
    expect(result.createdAt).toBe(CREATED_AT)
    expect(result.tasks).toEqual(validPlanOutput().tasks)
    expect(result.validation).toEqual({ valid: true, issues: [], validatedAt: CREATED_AT })
  })

  it('forwards config limits, timeout, and cancellation signal', async () => {
    const config = parsePlanningConfig({ ...DEFAULT_PLANNING_CONFIG, maxOutputBytes: 1024 })
    const controller = new AbortController()
    const { engine, gateway, request } = createHarness({
      config,
      requestOverrides: { timeoutMs: 1234, signal: controller.signal },
    })

    await engine.plan(request)

    const generateOptions = gateway.generateText.mock.calls[0][0]
    expect(generateOptions.maxOutputBytes).toBe(1024)
    expect(generateOptions.timeoutMs).toBe(1234)
    expect(generateOptions.signal).toBe(controller.signal)
    expect(generateOptions.prompt).toContain('Keep model output within 1024 bytes.')
  })

  it('uses a caller-supplied createdAt when provided', async () => {
    const { engine, request } = createHarness({ now: 1, requestOverrides: { createdAt: CREATED_AT } })

    const result = await engine.plan(request)

    expect(result.createdAt).toBe(CREATED_AT)
  })

  it('rejects invalid request fields before touching dependencies', async () => {
    const invalidRequests = [
      { ...createHarness().request, goal: '' },
      { ...createHarness().request, projectId: '' },
      { ...createHarness().request, workflowId: '' },
      { ...createHarness().request, sessionId: '' },
      { ...createHarness().request, createdAt: -1 },
    ]

    for (const invalid of invalidRequests) {
      const { engine, contextBuilder, gateway } = createHarness()
      const error = await expectEngineFailure(engine.plan(invalid))

      expect(error.code).toBe('INVALID_ARGUMENT')
      expect(error.stage).toBe('invalid_request')
      expect(contextBuilder.build).not.toHaveBeenCalled()
      expect(gateway.generateText).not.toHaveBeenCalled()
    }
  })

  it('rejects unknown request fields', async () => {
    const { engine, request } = createHarness()
    const unsafe = { ...request, providerId: 'opencode' } as PlanningEngineRequest

    const error = await expectEngineFailure(engine.plan(unsafe))

    expect(error.code).toBe('INVALID_ARGUMENT')
    expect(error.stage).toBe('invalid_request')
  })

  it('preserves context-builder error codes without leaking dependency messages', async () => {
    const { engine, contextBuilder, gateway, request } = createHarness()
    contextBuilder.build.mockImplementationOnce(() => {
      throw new ForgeErrorImpl('NOT_FOUND', 'Project /private/secret missing', { secret: 'do-not-leak' })
    })

    const error = await expectEngineFailure(engine.plan(request))

    expect(error.code).toBe('NOT_FOUND')
    expect(error.stage).toBe('context_failed')
    expect(error.issues).toEqual(['NOT_FOUND during context_failed.'])
    expect(JSON.stringify(error)).not.toContain('/private/secret')
    expect(JSON.stringify(error)).not.toContain('do-not-leak')
    expect(gateway.generateText).not.toHaveBeenCalled()
  })

  it('validates injected project context and rejects project-id mismatch', async () => {
    const { engine, gateway, request } = createHarness({ context: makeContext('other-project') })

    const error = await expectEngineFailure(engine.plan(request))

    expect(error.code).toBe('INVALID_ARGUMENT')
    expect(error.stage).toBe('invalid_context')
    expect(error.issues).toContain('Project context does not match the requested project.')
    expect(gateway.generateText).not.toHaveBeenCalled()
  })

  it('preserves generation error codes and omits raw provider text', async () => {
    const timeout = createHarness()
    timeout.gateway.generateText.mockRejectedValueOnce(
      new ForgeErrorImpl('TIMEOUT', 'raw provider output: do-not-leak', { raw: 'do-not-leak' })
    )
    const timeoutError = await expectEngineFailure(timeout.engine.plan(timeout.request))

    expect(timeoutError.code).toBe('TIMEOUT')
    expect(timeoutError.stage).toBe('generation_failed')
    expect(JSON.stringify(timeoutError)).not.toContain('do-not-leak')

    const cancelled = createHarness({ requestOverrides: { signal: new AbortController().signal } })
    cancelled.gateway.generateText.mockRejectedValueOnce(new ForgeErrorImpl('CONFLICT', 'cancelled'))
    const cancelledError = await expectEngineFailure(cancelled.engine.plan(cancelled.request))

    expect(cancelledError.code).toBe('CONFLICT')
    expect(cancelledError.stage).toBe('generation_failed')
  })

  it('classifies the known free-usage refusal without retaining provider text or secrets', async () => {
    const quota = createHarness()
    quota.gateway.generateText.mockRejectedValueOnce(
      new ForgeErrorImpl('PROVIDER_ERROR', 'Free usage exceeded, subscribe to Go. request_token=private-token')
    )
    const quotaError = await expectEngineFailure(quota.engine.plan(quota.request))

    expect(quotaError.code).toBe('PROVIDER_ERROR')
    expect(quotaError.stage).toBe('generation_failed')
    expect(quotaError.codes).toContain('generation_failed: usage_limit_exceeded')
    expect(JSON.stringify(quotaError)).not.toContain('Free usage exceeded')
    expect(JSON.stringify(quotaError)).not.toContain('private-token')

    const unrelated = createHarness()
    unrelated.gateway.generateText.mockRejectedValueOnce(
      new ForgeErrorImpl('PROVIDER_ERROR', 'provider secret=private-token')
    )
    const unrelatedError = await expectEngineFailure(unrelated.engine.plan(unrelated.request))
    expect(unrelatedError.codes).not.toContain('generation_failed: usage_limit_exceeded')
    expect(JSON.stringify(unrelatedError)).not.toContain('private-token')
  })

  it('rejects an invalid generation result with a structured internal error', async () => {
    const { engine, gateway, request } = createHarness()
    gateway.generateText.mockResolvedValueOnce(undefined as unknown as GenerateTextResult)

    const error = await expectEngineFailure(engine.plan(request))

    expect(error.code).toBe('INTERNAL')
    expect(error.stage).toBe('generation_failed')
    expect(error.issues).toEqual(['Generation returned an invalid result.'])
  })

  it('converts malformed and duplicate-key output into structured provider errors', async () => {
    const malformedRaw = 'raw model output do-not-leak {"goal":'
    const malformed = createHarness({ result: generated(malformedRaw) })
    const malformedError = await expectEngineFailure(malformed.engine.plan(malformed.request))

    expect(malformedError.code).toBe('PROVIDER_ERROR')
    expect(malformedError.stage).toBe('invalid_model_output')
    expect((malformedError.details as { parserReason?: string }).parserReason).toBe('malformed_json')
    expect(JSON.stringify(malformedError)).not.toContain('do-not-leak')

    const duplicateRaw = validRawOutput().replace(`"goal":"${GOAL}"`, `"goal":"do-not-leak","goal":"${GOAL}"`)
    const duplicate = createHarness({ result: generated(duplicateRaw) })
    const duplicateError = await expectEngineFailure(duplicate.engine.plan(duplicate.request))

    expect(duplicateError.code).toBe('PROVIDER_ERROR')
    expect((duplicateError.details as { parserReason?: string }).parserReason).toBe('duplicate_json_key')
    expect(JSON.stringify(duplicateError)).not.toContain('do-not-leak')
  })

  it('rejects truncated and invalid-plan output without returning partial plans', async () => {
    const truncated = createHarness({ result: generated(validRawOutput(), true) })
    const truncatedError = await expectEngineFailure(truncated.engine.plan(truncated.request))
    expect((truncatedError.details as { parserReason?: string }).parserReason).toBe('truncated_output')

    const invalidOutput = validPlanOutput()
    invalidOutput.tasks[0].dependencies = ['task-b']
    invalidOutput.tasks[1].dependencies = ['task-a']
    const cyclic = createHarness({ result: generated(JSON.stringify(invalidOutput)) })
    const cycleError = await expectEngineFailure(cyclic.engine.plan(cyclic.request))

    expect(cycleError.code).toBe('PROVIDER_ERROR')
    expect((cycleError.details as { parserReason?: string }).parserReason).toBe('invalid_plan')
    expect(cycleError.issues.join(' ')).toContain('Dependency cycle detected')
  })

  it('does not retry after a generation failure', async () => {
    const { engine, gateway, request } = createHarness()
    gateway.generateText.mockRejectedValueOnce(new ForgeErrorImpl('PROVIDER_ERROR', 'failed'))

    await expectEngineFailure(engine.plan(request))

    expect(gateway.generateText).toHaveBeenCalledTimes(1)
  })

  it('returns bounded parser issues and omits long model-provided values', async () => {
    const longKey = `x${'y'.repeat(MAX_PLAN_FAILURE_ISSUE_LENGTH + 100)}`
    const raw = validRawOutput().replace('{', `{"${longKey}":"do-not-leak-long",`)
    const { engine, request } = createHarness({ result: generated(raw) })

    const error = await expectEngineFailure(engine.plan(request))

    expect(error.issues.length).toBeLessThanOrEqual(MAX_PLAN_FAILURE_ISSUES)
    expect(error.issues.every((issue) => issue.length <= MAX_PLAN_FAILURE_ISSUE_LENGTH)).toBe(true)
    expect(JSON.stringify(error)).not.toContain('do-not-leak-long')
    expect(JSON.stringify(error)).not.toContain(longKey)
  })
})
