import {
  CreatePlanCommandRequestSchema,
  type CancelPlanningResult,
  type CreatePlanCommandResult,
  type PlanArtifact,
  type Workflow,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { GatewayCreateSessionOptions, ModelGateway } from '../models/model-gateway'
import type { StructuredLogger } from '../observability/logger'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import {
  PlanningEngine,
  PlanningEngineError,
  PLANNER_USAGE_LIMIT_CODE,
  PLANNER_USAGE_LIMIT_MESSAGE,
} from '../planning/planning-engine'
import type { PlanningConfig } from '../planning/planning-config'
import { dependencyIssueCodes } from '../planning/planner-io'
import type { ProjectContextBuilder } from '../planning/project-context-builder'
import { readRepositoryHead } from './git-repository'
import { planFingerprint, type PlanMaterializationService } from './plan-materialization-service'
import { validatePlanArtifact } from './plan-validator'
import type { ProjectRegistry } from './project-registry'

/**
 * The ONLY execution profile a planner session may use (deny-all: any tool
 * request fails the run). Fixed in code; never accepted from any caller.
 */
export const PLANNER_EXECUTION_PROFILE = 'planner' as const
export const DEFAULT_PLANNING_TIMEOUT_MS = 10 * 60 * 1000
const PLANNER_PROVIDER = 'opencode'
const CANCELLED_REASON = 'Planning cancelled by user.'
const INTERRUPTED_REASON = 'Planning was interrupted (the application stopped before the plan was ready).'

export type PlannerGateway = Pick<ModelGateway, 'createSession' | 'generateText' | 'cancel'>

/**
 * True for provider events of a planner session (workflow-bound, no agent;
 * the same identity rule the gateway uses). Their raw model output must never
 * be forwarded to the renderer: only the validated, persisted plan is.
 */
export function isPlannerProviderEvent(event: { workflowId?: string | null; agentId?: string | null }): boolean {
  return Boolean(event.workflowId) && !event.agentId
}

export interface CreatePlanCommandOptions {
  database: ForgeDatabase
  repositories: Pick<Repositories, 'workflows' | 'events'>
  events: TypedEventBus
  projects: Pick<ProjectRegistry, 'resolveTrusted'>
  gateway: PlannerGateway
  contextBuilder: Pick<ProjectContextBuilder, 'build'>
  materializer: Pick<PlanMaterializationService, 'materialize'>
  planningConfig?: PlanningConfig
  /** Read at session creation so a saved model change applies to the next plan. */
  plannerModelId?: string | (() => string)
  timeoutMs?: number
  logger?: Pick<StructuredLogger, 'info' | 'warn' | 'error'>
  now?: () => number
}

interface ActiveRun {
  projectId: string
  workflowId: string | null
  controller: AbortController
  done: Promise<unknown>
}

class PlanningCancelledError extends ForgeErrorImpl {
  constructor(workflowId: string) {
    super('CONFLICT', CANCELLED_REASON, { workflowId, reason: 'cancelled' })
  }
}

/**
 * Prefixes every planner-chosen task id (and dependency) with the workflow id.
 * Task ids are global primary keys, so two plans that both name a task "t1"
 * would otherwise collide. The persisted plan artifact carries the prefixed
 * ids, so task.id === proposedTask.id still holds. Idempotent.
 */
export function namespacePlanTaskIds(plan: PlanArtifact, workflowId: string): PlanArtifact {
  const prefix = `${workflowId}.`
  if (plan.tasks.every((task) => task.id.startsWith(prefix))) return plan
  const map = (id: string) => (id.startsWith(prefix) ? id : `${prefix}${id}`)
  return {
    ...plan,
    planningMetadata: { ...(plan.planningMetadata ?? {}), source: 'create-plan', taskIdPrefix: prefix },
    tasks: plan.tasks.map((task) => ({ ...task, id: map(task.id), dependencies: task.dependencies.map(map) })),
  }
}

/** `<schema path>: <code>` with a strict charset; anything else is dropped. */
const SAFE_CODE = /^[A-Za-z0-9_.?-]{1,120}: [a-z_]{1,64}$/

/**
 * Model-free diagnostics of a planning failure. NEVER uses PlanningEngineError
 * `issues` (they may quote model-chosen text, e.g. an unrecognized key);
 * only the stage and structured codes (schema path + zod issue code / fixed
 * categories), each re-checked against SAFE_CODE.
 */
export function safePlanningCodes(error: PlanningEngineError): string[] {
  return error.codes.filter((code) => SAFE_CODE.test(code)).slice(0, 10)
}

function failureReason(error: unknown): { reason: string; stage: string | null; issues: string[] } {
  if (error instanceof PlanningEngineError) {
    const issues = safePlanningCodes(error)
    if (issues.includes(PLANNER_USAGE_LIMIT_CODE)) {
      return { reason: PLANNER_USAGE_LIMIT_MESSAGE, stage: error.stage, issues }
    }
    const reason = `Planning failed during ${error.stage}${issues.length ? `: ${issues.slice(0, 3).join('; ')}` : '.'}`
    return { reason, stage: error.stage, issues }
  }
  return { reason: 'Planning failed: internal error.', stage: null, issues: [] }
}

/**
 * Trusted, main-process-owned create-plan command (M5.2-H).
 *
 *  1. resolve the project by id (stored path re-validated with PathGuard + git root check);
 *  2. create the workflow ('planning') with baseBranch/baseCommit from HEAD;
 *  3. create a NEW restricted planner session (deny-all 'planner' profile only);
 *  4. run PlanningEngine with the ProjectContextBuilder;
 *  5. validate (validatePlanArtifact + dependency validation);
 *  6. materialize (transactional, idempotent);
 *  7. suggested roles stay in the persisted artifact (never assignments);
 *  8. leave the workflow at 'awaiting_approval'. Nothing is assigned, dispatched or executed.
 *
 * Failure: workflow -> 'failed' (bounded reason), planner session closed, no partial
 * tasks. Cancellation (cancel(workflowId)) aborts the planner run -> 'cancelled'.
 * At most one planning run per project.
 */
export class CreatePlanCommand {
  private readonly byProject = new Map<string, ActiveRun>()
  private readonly byWorkflow = new Map<string, ActiveRun>()
  private readonly engine: PlanningEngine
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(private readonly options: CreatePlanCommandOptions) {
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PLANNING_TIMEOUT_MS
    this.engine = new PlanningEngine({
      contextBuilder: options.contextBuilder,
      gateway: options.gateway,
      ...(options.planningConfig ? { config: options.planningConfig } : {}),
      now: this.now,
    })
  }

  isPlanning(workflowId: string): boolean {
    return this.byWorkflow.has(workflowId)
  }

  async execute(input: unknown): Promise<CreatePlanCommandResult> {
    const parsed = CreatePlanCommandRequestSchema.safeParse(input)
    if (!parsed.success) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'create-plan accepts only { projectId, goal }.', {
        issues: parsed.error.issues.slice(0, 10).map((issue) => `${issue.path.join('.') || 'input'}: ${issue.code}`),
      })
    }
    const { projectId, goal } = parsed.data

    // Reserve the per-project slot synchronously, before any await.
    if (this.byProject.has(projectId) || this.hasPersistedPlanningRun(projectId)) {
      throw new ForgeErrorImpl('CONFLICT', 'A planning run is already in progress for this project.', { projectId })
    }
    let settle!: () => void
    const run: ActiveRun = {
      projectId,
      workflowId: null,
      controller: new AbortController(),
      done: new Promise<void>((resolve) => {
        settle = resolve
      }),
    }
    this.byProject.set(projectId, run)
    try {
      // Step 1: trusted project resolution. The renderer never supplies a path.
      const { root } = await this.options.projects.resolveTrusted(projectId)
      const head = await readRepositoryHead(root)

      // Step 2: the workflow, with its base recorded from HEAD.
      const workflow = this.options.database.transaction(() => {
        const created = this.options.repositories.workflows.create({
          projectId,
          objective: goal,
          baseCommit: head.commit,
          baseBranch: head.branch,
          metadata: { createdBy: 'create-plan' },
        })
        const event = this.options.repositories.events.append({
          workflowId: created.id,
          type: 'workflow:created',
          payload: { objective: goal, projectId },
        })
        return { created, event }
      })
      this.options.events.dispatch(workflow.event)
      run.workflowId = workflow.created.id
      this.byWorkflow.set(workflow.created.id, run)

      return await this.plan(run, workflow.created, root, goal)
    } finally {
      this.byProject.delete(projectId)
      if (run.workflowId) this.byWorkflow.delete(run.workflowId)
      settle()
    }
  }

  private hasPersistedPlanningRun(projectId: string): boolean {
    return this.options.repositories.workflows.listByProject(projectId).some((workflow) => workflow.status === 'planning')
  }

  private throwIfCancelled(run: ActiveRun, workflowId: string): void {
    if (run.controller.signal.aborted) throw new PlanningCancelledError(workflowId)
  }

  private async plan(run: ActiveRun, workflow: Workflow, root: string, goal: string): Promise<CreatePlanCommandResult> {
    const signal = run.controller.signal
    let sessionId: string | null = null
    try {
      this.throwIfCancelled(run, workflow.id)
      // Step 3: always a NEW planner session (persisted planner sessions are never resumed).
      const configured = this.options.plannerModelId
      const modelId = typeof configured === 'function' ? configured() : configured
      const sessionOptions: GatewayCreateSessionOptions = {
        providerId: PLANNER_PROVIDER,
        executionProfile: PLANNER_EXECUTION_PROFILE,
        workspacePath: root,
        workflowId: workflow.id,
        title: `Forge planner ${workflow.id}`,
        ...(modelId ? { modelId } : {}),
      }
      const session = await this.options.gateway.createSession(sessionOptions)
      sessionId = session.id
      this.throwIfCancelled(run, workflow.id)

      // Step 4: planning (the engine also pins executionProfile 'planner' on generation).
      const proposed = await this.engine.plan({
        goal,
        projectId: workflow.projectId,
        workflowId: workflow.id,
        sessionId: session.id,
        timeoutMs: this.timeoutMs,
        signal,
      })
      this.throwIfCancelled(run, workflow.id)

      // Step 5: validation (schema + dependency graph) of exactly what will be persisted.
      const validated = validatePlanArtifact(namespacePlanTaskIds(proposed, workflow.id))
      if (!validated.valid) {
        throw new PlanningEngineError('PROVIDER_ERROR', 'invalid_model_output', validated.issues, {}, dependencyIssueCodes(validated.issues))
      }
      this.throwIfCancelled(run, workflow.id)

      // Step 6: transactional, idempotent materialization (guarded planning -> awaiting_approval).
      const result = this.options.materializer.materialize({
        plan: validated.plan,
        trustedWorkflowId: workflow.id,
        requestedBy: 'user',
      })

      // Step 8: the workflow must now await approval; nothing else happened.
      const after = this.options.repositories.workflows.getById(workflow.id)
      if (after?.status !== 'awaiting_approval') {
        throw new ForgeErrorImpl('INTERNAL', 'Plan was materialized but the workflow is not awaiting approval.', {
          workflowId: workflow.id,
        })
      }
      this.options.logger?.info('planning:plan-ready', { workflowId: workflow.id, tasks: result.taskIds.length })
      return {
        workflowId: workflow.id,
        planArtifactId: result.planArtifactId,
        taskIds: result.taskIds,
        status: 'awaiting_approval',
        planFingerprint: planFingerprint(result.plan),
      }
    } catch (error) {
      const cancelled = signal.aborted || error instanceof PlanningCancelledError
      this.recordFailure(workflow.id, error, cancelled)
      if (cancelled) throw new PlanningCancelledError(workflow.id)
      if (error instanceof PlanningEngineError) {
        // Re-thrown without the engine's free-text issues: only stage + safe codes cross to IPC.
        const publicMessage = error.codes.includes(PLANNER_USAGE_LIMIT_CODE)
          ? PLANNER_USAGE_LIMIT_MESSAGE
          : `Planning failed during ${error.stage}.`
        throw new ForgeErrorImpl(error.code, publicMessage, {
          workflowId: workflow.id,
          stage: error.stage,
          issues: safePlanningCodes(error),
        })
      }
      const code = error instanceof ForgeErrorImpl ? error.code : 'INTERNAL'
      throw new ForgeErrorImpl(code, 'Planning failed. Review the workflow status and retry.', { workflowId: workflow.id })
    } finally {
      if (sessionId) await this.closeSession(sessionId)
    }
  }

  /** Single-use planner session: always closed (released and record closed) afterwards. */
  private async closeSession(sessionId: string): Promise<void> {
    try {
      await this.options.gateway.cancel(sessionId, PLANNER_PROVIDER, PLANNER_EXECUTION_PROFILE)
    } catch (error) {
      this.options.logger?.warn('planning:session-close-failed', {
        sessionId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private recordFailure(workflowId: string, error: unknown, cancelled: boolean): void {
    const current = this.options.repositories.workflows.getById(workflowId)
    if (!current || current.status !== 'planning') return
    const at = this.now()
    try {
      if (cancelled) {
        const transition = this.options.repositories.workflows.transitionStatus(workflowId, 'planning', 'cancelled', {
          actor: 'user',
          reason: CANCELLED_REASON,
          patch: { cancelRequestedAt: at, failureReason: CANCELLED_REASON, completedAt: at },
        })
        this.options.events.dispatch(transition.event)
        return
      }
      const failure = failureReason(error)
      const events = this.options.database.transaction(() => {
        const transition = this.options.repositories.workflows.transitionStatus(workflowId, 'planning', 'failed', {
          actor: 'system',
          reason: failure.reason,
          patch: { failureReason: failure.reason, completedAt: at },
        })
        const planFailed = this.options.repositories.events.append({
          workflowId,
          type: 'workflow:plan_failed',
          payload: {
            reason: failure.reason,
            ...(failure.stage ? { stage: failure.stage } : {}),
            ...(failure.issues.length ? { issues: failure.issues } : {}),
          },
        })
        return [transition.event, planFailed]
      })
      for (const event of events) this.options.events.dispatch(event)
      this.options.logger?.warn('planning:failed', { workflowId, stage: failure.stage })
    } catch (recordError) {
      this.options.logger?.error('planning:failure-not-recorded', {
        workflowId,
        message: recordError instanceof Error ? recordError.message : String(recordError),
      })
    }
  }

  /**
   * Aborts the active planner run of a workflow and waits for it to unwind
   * (-> 'cancelled'). A 'planning' workflow with no live run (orphaned by a
   * crash) is cancelled directly.
   */
  async cancel(workflowId: string): Promise<CancelPlanningResult> {
    const run = this.byWorkflow.get(workflowId)
    if (run) {
      run.controller.abort()
      await run.done
      const workflow = this.options.repositories.workflows.getById(workflowId)
      return { workflowId, status: workflow?.status ?? 'cancelled', cancelled: workflow?.status === 'cancelled' }
    }
    const workflow = this.options.repositories.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow does not exist.', { workflowId })
    if (workflow.status !== 'planning') {
      throw new ForgeErrorImpl('CONFLICT', `Workflow is "${workflow.status}", not planning.`, { workflowId, status: workflow.status })
    }
    this.recordFailure(workflowId, null, true)
    const after = this.options.repositories.workflows.getById(workflowId)
    return { workflowId, status: after?.status ?? workflow.status, cancelled: after?.status === 'cancelled' }
  }

  /**
   * Shutdown: aborts every in-flight planner run (each unwinds to 'cancelled'
   * and closes its planner session) and waits for them, bounded by timeoutMs.
   */
  async abortAll(timeoutMs = 5_000): Promise<void> {
    const runs = [...this.byProject.values()]
    for (const run of runs) run.controller.abort()
    if (runs.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(runs.map((run) => run.done)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  /** Startup: a 'planning' workflow with no live run can never finish; fail it. */
  recoverInterrupted(): string[] {
    const recovered: string[] = []
    for (const workflow of this.options.repositories.workflows.list()) {
      if (workflow.status !== 'planning' || this.byWorkflow.has(workflow.id)) continue
      try {
        const at = this.now()
        const transition = this.options.repositories.workflows.transitionStatus(workflow.id, 'planning', 'failed', {
          actor: 'system',
          reason: INTERRUPTED_REASON,
          patch: { failureReason: INTERRUPTED_REASON, completedAt: at },
        })
        this.options.events.dispatch(transition.event)
        recovered.push(workflow.id)
      } catch (error) {
        this.options.logger?.warn('planning:recover-failed', {
          workflowId: workflow.id,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return recovered
  }
}
