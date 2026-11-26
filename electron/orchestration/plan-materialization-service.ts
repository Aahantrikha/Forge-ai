import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  CreatePlanResultSchema,
  type Artifact,
  type CreatePlanResult,
  type EventDraft,
  type ForgeEvent,
  type PlanArtifact,
  type ProposedTask,
  type Task,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { PlanArtifactService, type PreparedPlanArtifact } from './plan-artifact-service'
import { validatePlanArtifact } from './plan-validator'

const MAX_REQUESTED_BY_LENGTH = 128
const MAX_ISSUES = 20
const MAX_ISSUE_LENGTH = 200
const DEFAULT_MAX_ATTEMPTS = 3

/**
 * Main-process only. The renderer may supply a previously accepted plan, but
 * workflow identity is always supplied separately by trusted main-process code.
 */
const MaterializePlanInputSchema = z
  .object({
    plan: z.unknown(),
    trustedWorkflowId: z.string().min(1).max(512),
    requestedBy: z.string().min(1).max(MAX_REQUESTED_BY_LENGTH),
  })
  .strict()

/** Marks errors whose messages and details are safe to cross the main boundary. */
class PublicMaterializationError extends ForgeErrorImpl {}

/** Files this attempt is known to have created; only these may be compensated. */
interface FileOwnership {
  tempFilePath: string | null
  finalFilePath: string | null
}

export interface PlanMaterializationServiceOptions {
  database: ForgeDatabase
  repositories: Repositories
  events: TypedEventBus
  planArtifacts: PlanArtifactService
  now?: () => number
}

type MaterializationOutcome =
  | { idempotent: true }
  | { idempotent: false; artifact: Artifact; events: ForgeEvent[] }

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(String(value))
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

/**
 * SHA-256 of the canonical plan JSON. Excludes validation.validatedAt so
 * retries with a refreshed timestamp are identical. Exported: plan approval
 * is bound to exactly this fingerprint (PlanReviewService).
 */
export function planFingerprint(plan: PlanArtifact): string {
  return sha256(
    canonicalJson({
      version: plan.version,
      workflowId: plan.workflowId,
      goal: plan.goal,
      createdAt: plan.createdAt,
      planningMetadata: plan.planningMetadata,
      tasks: plan.tasks,
      validation: { valid: plan.validation.valid, issues: plan.validation.issues },
    })
  )
}

function deterministicId(prefix: string, ...parts: string[]): string {
  const hash = sha256(parts.join('\u0000')).slice(0, 32)
  return `${prefix}-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  )
}

/**
 * The artifact service owns the main-controlled directory. It is read from the
 * constructed instance so this narrow remediation does not require changing
 * the artifact service or context wiring.
 */
function artifactDirectoryOf(planArtifacts: PlanArtifactService): string {
  const options = (planArtifacts as unknown as { options?: { artifactDirectory?: unknown } }).options
  const directory = options?.artifactDirectory
  if (typeof directory !== 'string' || directory.length === 0) throw publicInternal()
  return directory
}

function buildPreparedArtifact(
  plan: PlanArtifact,
  artifactId: string,
  artifactDirectory: string
): PreparedPlanArtifact {
  const name = `plan-${artifactId}-v${plan.version}.json`
  const content = `${JSON.stringify(plan, null, 2)}\n`
  return {
    plan,
    artifactId,
    name,
    filePath: path.join(artifactDirectory, name),
    tempFilePath: path.join(artifactDirectory, `.${name}.tmp`),
    content,
    checksum: sha256(content),
    sizeBytes: Buffer.byteLength(content, 'utf8'),
  }
}

function safeIssue(text: string): string {
  const allowed = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:/[]() -'
  const singleLine = text.replace(/[\r\n\t]+/g, ' ')
  const printable = [...singleLine].map((char) => (allowed.includes(char) ? char : '?')).join('')
  return printable.length > MAX_ISSUE_LENGTH ? `${printable.slice(0, MAX_ISSUE_LENGTH - 1)}…` : printable
}

function safeIssues(issues: Iterable<string>): string[] {
  const result: string[] = []
  for (const issue of issues) {
    const bounded = safeIssue(issue)
    if (!result.includes(bounded)) result.push(bounded)
    if (result.length >= MAX_ISSUES) break
  }
  return result
}

function zodIssues(error: z.ZodError): string[] {
  return safeIssues(
    error.issues.map((issue) => {
      const path = issue.path.map((part) => (typeof part === 'number' ? `[${part}]` : String(part))).join('.')
      return `${path || 'input'}: ${String(issue.code)}`
    })
  )
}

function publicInvalid(message = 'Plan materialization request is invalid.', issues: string[] = []): PublicMaterializationError {
  return new PublicMaterializationError('INVALID_ARGUMENT', message, issues.length ? { issues } : undefined)
}

function publicNotFound(): PublicMaterializationError {
  return new PublicMaterializationError('NOT_FOUND', 'Workflow is not available.')
}

function publicConflict(): PublicMaterializationError {
  return new PublicMaterializationError('CONFLICT', 'Plan cannot be materialized in the current workflow state.')
}

function publicInternal(): PublicMaterializationError {
  return new PublicMaterializationError('INTERNAL', 'Plan materialization failed.')
}

function toPublicError(error: unknown): ForgeErrorImpl {
  if (error instanceof PublicMaterializationError) return error
  if (error instanceof z.ZodError) return publicInvalid('Plan materialization request is invalid.', zodIssues(error))
  if (error instanceof ForgeErrorImpl) {
    if (error.code === 'NOT_FOUND') return publicNotFound()
    if (error.code === 'CONFLICT') return publicConflict()
    if (error.code === 'INVALID_ARGUMENT') return publicInvalid()
    return publicInternal()
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String((error as { code: unknown }).code)
    if (code.startsWith('SQLITE_CONSTRAINT')) return publicConflict()
  }
  return publicInternal()
}

function resolvedExecutionLimits(task: ProposedTask) {
  return {
    timeoutMs: task.executionLimits?.timeoutMs ?? 600_000,
    tokenBudget: task.executionLimits?.tokenBudget ?? 100_000,
    maxRetries: task.executionLimits?.maxRetries ?? 2,
    maxRecursionDepth: task.executionLimits?.maxRecursionDepth ?? 2,
  }
}

function taskMatchesDurableState(task: Task, proposed: ProposedTask, workflowId: string): boolean {
  return (
    task.id === proposed.id &&
    task.workflowId === workflowId &&
    task.parentTaskId === null &&
    task.objective === proposed.objective &&
    task.description === proposed.description &&
    task.taskType === proposed.taskType &&
    task.status === 'pending' &&
    sameJson(task.dependencies, proposed.dependencies) &&
    task.expectedOutput === proposed.expectedOutput &&
    sameJson(task.acceptanceCriteria, proposed.acceptanceCriteria) &&
    sameJson(task.fileOwnership, proposed.fileOwnership) &&
    task.priority === proposed.priority &&
    task.assignedAgentId === null &&
    task.attemptCount === 0 &&
    task.maxAttempts === DEFAULT_MAX_ATTEMPTS &&
    sameJson(task.executionLimits, resolvedExecutionLimits(proposed)) &&
    task.resultSummary === null &&
    task.startedAt === null &&
    task.completedAt === null
  )
}

/**
 * Materializes an already accepted PlanArtifact into durable artifact, task,
 * workflow, and event state. It never plans, approves, schedules, or executes.
 */
export class PlanMaterializationService {
  private readonly now: () => number

  constructor(private readonly options: PlanMaterializationServiceOptions) {
    this.now = options.now ?? Date.now
  }

  materialize(input: unknown): CreatePlanResult {
    const ownership: FileOwnership = { tempFilePath: null, finalFilePath: null }
    let prepared: PreparedPlanArtifact | undefined
    let committed = false
    try {
      const request = MaterializePlanInputSchema.parse(input)
      const plan = this.revalidate(request.plan)
      if (plan.workflowId !== request.trustedWorkflowId) {
        throw publicInvalid('Plan workflow does not match the trusted workflow.')
      }

      const timestamp = this.now()
      if (!Number.isInteger(timestamp) || timestamp < 0) throw publicInternal()
      const acceptedPlan: PlanArtifact = {
        ...plan,
        validation: {
          valid: true,
          issues: [],
          validatedAt: plan.validation.validatedAt ?? timestamp,
        },
      }
      const fingerprint = planFingerprint(acceptedPlan)
      const artifactId = deterministicId('plan', request.trustedWorkflowId, fingerprint)
      prepared = buildPreparedArtifact(acceptedPlan, artifactId, artifactDirectoryOf(this.options.planArtifacts))

      const existingArtifact = this.options.repositories.artifacts.getById(artifactId)
      const finalExists = fs.existsSync(prepared.filePath)
      if (finalExists) {
        if (
          !existingArtifact ||
          existingArtifact.kind !== 'plan' ||
          existingArtifact.workflowId !== request.trustedWorkflowId ||
          existingArtifact.name !== prepared.name ||
          existingArtifact.filePath !== prepared.filePath
        ) {
          // Unknown or mismatched file at the deterministic path: preserve it.
          throw publicConflict()
        }
      } else if (existingArtifact) {
        // Committed state already references a missing artifact; do not repair.
        throw publicConflict()
      } else {
        this.writeOwnedTemp(prepared, ownership)
      }

      const preparedArtifact = prepared
      const outcome = this.options.database.transaction((): MaterializationOutcome => {
        const workflow = this.options.repositories.workflows.getById(request.trustedWorkflowId)
        if (!workflow) throw publicNotFound()

        for (const proposed of acceptedPlan.tasks) {
          const existing = this.options.repositories.tasks.getById(proposed.id)
          if (existing && existing.workflowId !== request.trustedWorkflowId) throw publicConflict()
        }

        const artifact = this.options.repositories.artifacts.getById(artifactId)
        const tasks = this.options.repositories.tasks.listByWorkflow(request.trustedWorkflowId)
        const finalExistsInTransaction = fs.existsSync(preparedArtifact.filePath)
        const hasPriorState =
          artifact !== null ||
          workflow.planArtifactId !== null ||
          workflow.status !== 'planning' ||
          tasks.length > 0 ||
          finalExistsInTransaction

        if (!hasPriorState) {
          if (!ownership.tempFilePath) this.writeOwnedTemp(preparedArtifact, ownership)
          const createdArtifact = this.commitMaterialization(
            acceptedPlan,
            preparedArtifact,
            workflow.id,
            timestamp,
            ownership
          )
          return { idempotent: false, ...createdArtifact }
        }

        if (
          this.matchesCommittedState(
            acceptedPlan,
            artifactId,
            preparedArtifact,
            workflow.status,
            workflow.planArtifactId,
            tasks
          )
        ) {
          return { idempotent: true }
        }
        throw publicConflict()
      })

      committed = true
      if (outcome.idempotent) {
        this.cleanupOwnedFiles(ownership)
      } else {
        // The final file is now committed state and is no longer owned by this attempt.
        ownership.finalFilePath = null
        for (const event of outcome.events) this.options.events.dispatch(event)
      }

      const storedPlan = this.options.planArtifacts.load(artifactId)
      return CreatePlanResultSchema.parse({
        workflowId: request.trustedWorkflowId,
        planArtifactId: artifactId,
        taskIds: acceptedPlan.tasks.map((task) => task.id),
        plan: storedPlan,
      })
    } catch (error) {
      if (!committed) this.cleanupOwnedFiles(ownership)
      throw toPublicError(error)
    }
  }

  private revalidate(input: unknown): PlanArtifact {
    let result
    try {
      result = validatePlanArtifact(input)
    } catch (error) {
      if (error instanceof z.ZodError) throw publicInvalid('Plan materialization request is invalid.', zodIssues(error))
      throw publicInvalid()
    }
    if (!result.valid) throw publicInvalid('Plan materialization request is invalid.', ['plan: invalid_dependency_graph'])
    if (!result.plan.validation.valid || result.plan.validation.issues.length > 0) {
      throw publicInvalid('Plan materialization request is invalid.', ['plan.validation: plan_not_accepted'])
    }
    return result.plan
  }

  private writeOwnedTemp(prepared: PreparedPlanArtifact, ownership: FileOwnership): void {
    let descriptor: number | undefined
    let failure: unknown
    try {
      descriptor = fs.openSync(prepared.tempFilePath, 'wx')
      ownership.tempFilePath = prepared.tempFilePath
      fs.writeFileSync(descriptor, prepared.content, 'utf8')
    } catch (error) {
      failure = error
    } finally {
      if (descriptor !== undefined) {
        try {
          fs.closeSync(descriptor)
        } catch (error) {
          if (failure === undefined) failure = error
        }
      }
    }

    if (failure !== undefined) {
      this.cleanupOwnedFiles(ownership)
      if (isErrnoCode(failure, 'EEXIST')) throw publicConflict()
      throw failure
    }
  }

  private commitMaterialization(
    plan: PlanArtifact,
    prepared: PreparedPlanArtifact,
    workflowId: string,
    timestamp: number,
    ownership: FileOwnership
  ): { artifact: Artifact; events: ForgeEvent[] } {
    this.options.planArtifacts.renameArtifactFile(prepared)
    ownership.finalFilePath = prepared.filePath
    ownership.tempFilePath = null
    const artifact = this.options.planArtifacts.createArtifact(prepared)

    for (const proposed of plan.tasks) {
      this.options.repositories.tasks.create({
        id: proposed.id,
        workflowId,
        objective: proposed.objective,
        description: proposed.description,
        taskType: proposed.taskType,
        dependencies: [...proposed.dependencies],
        expectedOutput: proposed.expectedOutput,
        acceptanceCriteria: [...proposed.acceptanceCriteria],
        fileOwnership: [...proposed.fileOwnership],
        priority: proposed.priority,
        maxAttempts: DEFAULT_MAX_ATTEMPTS,
        executionLimits: resolvedExecutionLimits(proposed),
      })
    }

    const events: ForgeEvent[] = []
    for (const draft of this.eventDrafts(plan, artifact, timestamp)) {
      events.push(this.options.repositories.events.append(draft))
    }

    // Guarded compare-and-set (planning -> awaiting_approval). A workflow that
    // was cancelled or failed meanwhile is refused (CONFLICT) and the whole
    // materialization rolls back. The transition appends the audit
    // `workflow:updated` event in the same transaction.
    const transition = this.options.repositories.workflows.transitionStatus(workflowId, 'planning', 'awaiting_approval', {
      patch: { planArtifactId: artifact.id },
      reason: 'plan materialized',
      actor: 'system',
      correlationId: artifact.id,
    })
    events.push(transition.event)
    return { artifact, events }
  }

  private eventDrafts(plan: PlanArtifact, artifact: Artifact, timestamp: number): EventDraft[] {
    const common = { workflowId: artifact.workflowId, occurredAt: timestamp }
    const drafts: EventDraft[] = [
      {
        ...common,
        eventId: deterministicId('evt', artifact.id, 'plan_created'),
        type: 'workflow:plan_created',
        payload: { artifactId: artifact.id, version: plan.version },
      },
      {
        ...common,
        eventId: deterministicId('evt', artifact.id, 'plan_validated'),
        type: 'workflow:plan_validated',
        payload: { artifactId: artifact.id, valid: true, issues: [] },
      },
      {
        ...common,
        eventId: deterministicId('evt', artifact.id, 'artifact_created'),
        type: 'artifact:created',
        payload: {
          artifactId: artifact.id,
          kind: artifact.kind,
          name: artifact.name,
          checksum: artifact.checksum,
          sizeBytes: artifact.sizeBytes,
        },
      },
    ]

    for (const proposed of plan.tasks) {
      drafts.push({
        ...common,
        eventId: deterministicId('evt', artifact.id, 'task_created', proposed.id),
        taskId: proposed.id,
        type: 'task:created',
        payload: { taskId: proposed.id },
      })
    }
    // The workflow:updated event is written by the guarded status transition.
    return drafts
  }

  private matchesCommittedState(
    plan: PlanArtifact,
    artifactId: string,
    prepared: PreparedPlanArtifact,
    workflowStatus: string,
    workflowPlanArtifactId: string | null,
    tasks: Task[]
  ): boolean {
    if (workflowStatus !== 'awaiting_approval' || workflowPlanArtifactId !== artifactId) return false

    const artifact = this.options.repositories.artifacts.getById(artifactId)
    if (
      !artifact ||
      artifact.workflowId !== plan.workflowId ||
      artifact.kind !== 'plan' ||
      artifact.name !== prepared.name ||
      artifact.filePath !== prepared.filePath
    ) {
      return false
    }

    let content: string
    try {
      content = fs.readFileSync(prepared.filePath, 'utf8')
    } catch {
      return false
    }
    if (artifact.checksum !== sha256(content) || artifact.sizeBytes !== Buffer.byteLength(content, 'utf8')) return false

    try {
      if (planFingerprint(this.options.planArtifacts.load(artifactId)) !== planFingerprint(plan)) return false
    } catch {
      return false
    }

    if (tasks.length !== plan.tasks.length) return false
    for (const proposed of plan.tasks) {
      const task = tasks.find((candidate) => candidate.id === proposed.id)
      if (!task || !taskMatchesDurableState(task, proposed, plan.workflowId)) return false
    }

    const expectedArtifact: Artifact = { ...artifact, checksum: artifact.checksum ?? prepared.checksum }
    for (const draft of this.eventDrafts(plan, expectedArtifact, 0)) {
      const stored = this.options.repositories.events.getById(draft.eventId!)
      if (
        !stored ||
        stored.type !== draft.type ||
        stored.workflowId !== draft.workflowId ||
        (stored.taskId ?? null) !== (draft.taskId ?? null) ||
        !sameJson(stored.payload, draft.payload)
      ) {
        return false
      }
    }
    return true
  }

  private cleanupOwnedFiles(ownership: FileOwnership): void {
    for (const filePath of [ownership.tempFilePath, ownership.finalFilePath]) {
      if (!filePath) continue
      try {
        fs.rmSync(filePath, { force: true })
      } catch {
        // Best-effort compensation; never mask the original failure.
      }
    }
    ownership.tempFilePath = null
    ownership.finalFilePath = null
  }
}
