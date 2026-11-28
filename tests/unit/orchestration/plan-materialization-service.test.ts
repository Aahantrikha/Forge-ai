import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ForgeErrorImpl } from '../../../src/shared/errors'
import { CreatePlanResultSchema } from '../../../src/shared/domain'
import { PlanMaterializationService } from '../../../electron/orchestration/plan-materialization-service'
import { withTempContext } from '../../helpers'

function makePlan(workflowId: string, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    workflowId,
    goal: 'Ship the feature',
    createdAt: 1_700_000_000_000,
    planningMetadata: { source: 'accepted-plan', priority: 2 },
    tasks: [
      {
        id: 'task-a',
        title: 'Implement foundation',
        objective: 'Add the durable contracts',
        description: 'Add schemas and repositories',
        taskType: 'coding',
        dependencies: [],
        priority: 1,
        suggestedRole: 'backend',
        fileOwnership: ['electron/**'],
        expectedOutput: 'Working contracts',
        acceptanceCriteria: ['Tests pass'],
        executionLimits: { timeoutMs: 120_000 },
      },
      {
        id: 'task-b',
        title: 'Validate foundation',
        objective: 'Verify the contracts',
        description: 'Add focused tests',
        taskType: 'testing',
        dependencies: ['task-a'],
        priority: 0,
        suggestedRole: 'qa',
        fileOwnership: ['tests/**'],
        expectedOutput: 'Test evidence',
        acceptanceCriteria: ['All tests pass'],
      },
    ],
    validation: { valid: true, issues: [] },
    ...overrides,
  }
}

function input(plan: ReturnType<typeof makePlan>, workflowId = plan.workflowId, overrides: Record<string, unknown> = {}) {
  return { plan, trustedWorkflowId: workflowId, requestedBy: 'main', ...overrides }
}

function expectCode(fn: () => unknown, code: string): ForgeErrorImpl {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ForgeErrorImpl)
  expect((caught as ForgeErrorImpl).code).toBe(code)
  return caught as ForgeErrorImpl
}

function createWorkflow(context: Parameters<Parameters<typeof withTempContext>[0]>[0], id?: string) {
  const project = context.repositories.projects.upsert({ name: 'Demo', path: 'C:/repo/demo' })
  return context.repositories.workflows.create({
    ...(id ? { id } : {}),
    projectId: project.id,
    objective: 'Ship the feature',
  })
}

describe('PlanMaterializationService', () => {
  it('materializes an accepted plan into artifact, tasks, workflow, and committed events', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const events: string[] = []
      context.events.on('*', (event) => events.push(event.type))

      const result = context.planMaterializer.materialize(input(makePlan(workflow.id)))

      expect(CreatePlanResultSchema.safeParse(result).success).toBe(true)
      expect(result.workflowId).toBe(workflow.id)
      expect(result.taskIds).toEqual(['task-a', 'task-b'])

      const storedWorkflow = context.repositories.workflows.getById(workflow.id)
      expect(storedWorkflow).toMatchObject({ status: 'awaiting_approval', planArtifactId: result.planArtifactId })

      const artifact = context.repositories.artifacts.getById(result.planArtifactId)
      expect(artifact).toMatchObject({ kind: 'plan', workflowId: workflow.id })
      expect(artifact!.filePath.startsWith(path.join(dir, 'artifacts', 'plans'))).toBe(true)
      const content = fs.readFileSync(artifact!.filePath, 'utf8')
      expect(createHash('sha256').update(content).digest('hex')).toBe(artifact!.checksum)
      expect(Buffer.byteLength(content, 'utf8')).toBe(artifact!.sizeBytes)

      expect(events).toEqual(
        expect.arrayContaining([
          'workflow:plan_created',
          'workflow:plan_validated',
          'artifact:created',
          'task:created',
          'workflow:updated',
        ])
      )
      expect(events.filter((type) => type === 'task:created')).toHaveLength(2)
      for (const forbidden of [
        'workflow:plan_approved',
        'workflow:started',
        'task:ready',
        'task:assigned',
        'execution:queued',
        'agent:created',
        'approval:required',
        'worktree:created',
      ]) {
        expect(events).not.toContain(forbidden)
      }
    })
  })

  it('preserves supported task fields, task IDs, suggestedRole, and planning metadata', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      const plan = makePlan(workflow.id)
      const result = context.planMaterializer.materialize(input(plan))

      const tasks = context.repositories.tasks.listByWorkflow(workflow.id)
      expect(tasks.map((task) => task.id)).toEqual(['task-a', 'task-b'])
      expect(tasks[0]).toMatchObject({
        workflowId: workflow.id,
        parentTaskId: null,
        objective: 'Add the durable contracts',
        description: 'Add schemas and repositories',
        taskType: 'coding',
        status: 'pending',
        dependencies: [],
        expectedOutput: 'Working contracts',
        acceptanceCriteria: ['Tests pass'],
        fileOwnership: ['electron/**'],
        priority: 1,
        assignedAgentId: null,
        attemptCount: 0,
        maxAttempts: 3,
        executionLimits: {
          timeoutMs: 120_000,
          tokenBudget: 100_000,
          maxRetries: 2,
          maxRecursionDepth: 2,
        },
      })
      expect(tasks[1]).toMatchObject({
        id: 'task-b',
        dependencies: ['task-a'],
        status: 'pending',
        priority: 0,
      })

      const storedPlan = context.planArtifacts.load(result.planArtifactId)
      expect(storedPlan.planningMetadata).toEqual({ source: 'accepted-plan', priority: 2 })
      expect(storedPlan.tasks[0].title).toBe('Implement foundation')
      expect(storedPlan.tasks[0].suggestedRole).toBe('backend')
      expect(storedPlan.tasks[0].executionLimits).toEqual({ timeoutMs: 120_000 })
      expect(storedPlan.tasks[1].suggestedRole).toBe('qa')
    })
  })

  it('is idempotent for retries with a refreshed validatedAt and does not redeliver events', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      const plan = makePlan(workflow.id)
      const first = context.planMaterializer.materialize(input(plan))
      const eventsAfterFirst = context.repositories.events.listByWorkflow(workflow.id)
      const deliveredAfterFirst = eventsAfterFirst.map((event) => event.eventId)

      const retried = context.planMaterializer.materialize(
        input({
          ...plan,
          validation: { valid: true, issues: [], validatedAt: plan.createdAt + 5_000 },
        })
      )

      expect(retried).toEqual(first)
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(1)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(2)
      expect(context.repositories.events.listByWorkflow(workflow.id).map((event) => event.eventId)).toEqual(
        deliveredAfterFirst
      )
      const artifactFilePath = context.repositories.artifacts.getById(first.planArtifactId)!.filePath
      expect(fs.readdirSync(path.dirname(artifactFilePath)).sort()).toEqual([path.basename(artifactFilePath)])
    })
  })

  it('derives deterministic artifact and event IDs from accepted plan content', () => {
    let first: { artifactId: string; eventIds: string[] } | undefined
    let second: { artifactId: string; eventIds: string[] } | undefined
    // The status change is the guarded planning -> awaiting_approval transition
    // (WorkflowRepository.transitionStatus), which writes its own audit event
    // exactly once; the materializer's own events stay deterministic.
    const materializerEventIds = (context: Parameters<Parameters<typeof withTempContext>[0]>[0], workflowId: string) => {
      const events = context.repositories.events.listByWorkflow(workflowId)
      const transitions = events.filter((event) => event.type === 'workflow:updated')
      expect(transitions).toHaveLength(1)
      expect(transitions[0].payload).toMatchObject({ status: 'awaiting_approval', from: 'planning' })
      return events.filter((event) => event.type !== 'workflow:updated').map((event) => event.eventId)
    }

    withTempContext((context) => {
      const workflow = createWorkflow(context, 'wf-fixed-materialization')
      const result = context.planMaterializer.materialize(input(makePlan(workflow.id)))
      first = { artifactId: result.planArtifactId, eventIds: materializerEventIds(context, workflow.id) }
    })

    withTempContext((context) => {
      const workflow = createWorkflow(context, 'wf-fixed-materialization')
      const result = context.planMaterializer.materialize(input(makePlan(workflow.id)))
      second = { artifactId: result.planArtifactId, eventIds: materializerEventIds(context, workflow.id) }
    })

    expect(first!.artifactId).toBe(second!.artifactId)
    expect(first!.eventIds).toEqual(second!.eventIds)
  })

  it('rejects invalid schemas and invalid dependency graphs without side effects', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      const invalidSchema = makePlan(workflow.id, {
        tasks: [{ ...makePlan(workflow.id).tasks[0], objective: '' }],
      })
      expectCode(() => context.planMaterializer.materialize(input(invalidSchema)), 'INVALID_ARGUMENT')

      const cyclic = makePlan(workflow.id, {
        tasks: [
          { ...makePlan(workflow.id).tasks[0], dependencies: ['task-b'] },
          { ...makePlan(workflow.id).tasks[1], dependencies: ['task-a'] },
        ],
      })
      expectCode(() => context.planMaterializer.materialize(input(cyclic)), 'INVALID_ARGUMENT')

      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.workflows.getById(workflow.id)).toMatchObject({
        status: 'planning',
        planArtifactId: null,
      })
    })
  })

  it('rejects unknown fields, including renderer-supplied execution settings', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      expectCode(
        () =>
          context.planMaterializer.materialize(
            input(makePlan(workflow.id), workflow.id, {
              providerId: 'untrusted-provider',
              modelConfig: { providerId: 'p', modelId: 'm' },
              approval: { autoApprove: true },
            })
          ),
        'INVALID_ARGUMENT'
      )
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
    })
  })

  it('rejects a missing workflow and a plan/trusted workflow mismatch', () => {
    withTempContext((context) => {
      expectCode(
        () => context.planMaterializer.materialize(input(makePlan('wf-missing'))),
        'NOT_FOUND'
      )

      const workflow = createWorkflow(context)
      expectCode(
        () => context.planMaterializer.materialize(input(makePlan(workflow.id), 'wf-different')),
        'INVALID_ARGUMENT'
      )
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
    })
  })

  it('rejects a workflow that is not in a materializable state', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      context.repositories.workflows.update(workflow.id, { status: 'executing' })

      expectCode(() => context.planMaterializer.materialize(input(makePlan(workflow.id))), 'CONFLICT')
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
    })
  })

  it('rejects a global task ID collision before writing any state', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      const otherWorkflow = createWorkflow(context)
      context.repositories.tasks.create({
        id: 'task-a',
        workflowId: otherWorkflow.id,
        objective: 'Unrelated task',
        taskType: 'coding',
      })

      expectCode(() => context.planMaterializer.materialize(input(makePlan(workflow.id))), 'CONFLICT')
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
    })
  })

  it('rejects a conflicting retry with changed plan content', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      const plan = makePlan(workflow.id)
      const first = context.planMaterializer.materialize(input(plan))
      const eventsBefore = context.repositories.events.listByWorkflow(workflow.id).length

      const changed = makePlan(workflow.id, {
        tasks: plan.tasks.map((task, index) => (index === 0 ? { ...task, objective: 'Changed objective' } : task)),
      })
      expectCode(() => context.planMaterializer.materialize(input(changed)), 'CONFLICT')

      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(1)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(2)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(eventsBefore)
      expect(context.repositories.workflows.getById(workflow.id)?.planArtifactId).toBe(first.planArtifactId)
    })
  })

  it('preserves the committed artifact when an inconsistent retry is rejected', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const plan = makePlan(workflow.id)
      const first = context.planMaterializer.materialize(input(plan))
      const artifact = context.repositories.artifacts.getById(first.planArtifactId)!
      const originalContent = fs.readFileSync(artifact.filePath, 'utf8')
      const originalChecksum = artifact.checksum!
      const tasksBefore = context.repositories.tasks.listByWorkflow(workflow.id)
      const eventsBefore = context.repositories.events.listByWorkflow(workflow.id)

      context.repositories.workflows.update(workflow.id, { status: 'executing' })

      expectCode(() => context.planMaterializer.materialize(input(plan)), 'CONFLICT')

      expect(fs.existsSync(artifact.filePath)).toBe(true)
      expect(fs.readFileSync(artifact.filePath, 'utf8')).toBe(originalContent)
      expect(createHash('sha256').update(originalContent).digest('hex')).toBe(originalChecksum)
      expect(context.repositories.artifacts.getById(first.planArtifactId)?.checksum).toBe(originalChecksum)
      expect(context.repositories.workflows.getById(workflow.id)).toMatchObject({ status: 'executing' })
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(1)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toEqual(tasksBefore)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toEqual(eventsBefore)
      expect(fs.readdirSync(path.join(dir, 'artifacts', 'plans')).sort()).toEqual([path.basename(artifact.filePath)])
    })
  })

  it('rolls back partial database state and removes files when a later task creation fails', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const baseTasks = context.repositories.tasks
      const failingTasks = Object.create(Object.getPrototypeOf(baseTasks)) as typeof baseTasks
      Object.assign(failingTasks, baseTasks)
      let createCalls = 0
      failingTasks.create = (input) => {
        createCalls += 1
        if (createCalls === 2) throw new Error('secret filesystem path C:\\private\\model-output')
        return baseTasks.create(input)
      }
      const repositories = { ...context.repositories, tasks: failingTasks }
      const service = new PlanMaterializationService({
        database: context.database,
        repositories,
        events: context.events,
        planArtifacts: context.planArtifacts,
      })

      const error = expectCode(() => service.materialize(input(makePlan(workflow.id))), 'INTERNAL')
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('C:\\private')
      expect(context.repositories.workflows.getById(workflow.id)).toMatchObject({
        status: 'planning',
        planArtifactId: null,
      })
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(fs.readdirSync(path.join(dir, 'artifacts', 'plans'))).toHaveLength(0)
    })
  })

  it('compensates the artifact file when artifact row creation fails after rename', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const basePlanArtifacts = context.planArtifacts
      const failingPlanArtifacts = Object.create(Object.getPrototypeOf(basePlanArtifacts)) as typeof basePlanArtifacts
      Object.assign(failingPlanArtifacts, basePlanArtifacts)
      failingPlanArtifacts.createArtifact = () => {
        throw new Error('database failure with secret C:\\private\\db')
      }
      const service = new PlanMaterializationService({
        database: context.database,
        repositories: context.repositories,
        events: context.events,
        planArtifacts: failingPlanArtifacts,
      })

      const error = expectCode(() => service.materialize(input(makePlan(workflow.id))), 'INTERNAL')
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('C:\\private')
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(fs.readdirSync(path.join(dir, 'artifacts', 'plans'))).toHaveLength(0)
    })
  })

  it('rolls back and compensates when the workflow update fails', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const baseWorkflows = context.repositories.workflows
      const failingWorkflows = Object.create(Object.getPrototypeOf(baseWorkflows)) as typeof baseWorkflows
      Object.assign(failingWorkflows, baseWorkflows)
      // The status write is the guarded transition (planning -> awaiting_approval).
      failingWorkflows.transitionStatus = () => {
        throw new Error('secret C:\\private\\workflow')
      }
      const service = new PlanMaterializationService({
        database: context.database,
        repositories: { ...context.repositories, workflows: failingWorkflows },
        events: context.events,
        planArtifacts: context.planArtifacts,
      })

      const error = expectCode(() => service.materialize(input(makePlan(workflow.id))), 'INTERNAL')
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('C:\\private')
      expect(context.repositories.workflows.getById(workflow.id)).toMatchObject({
        status: 'planning',
        planArtifactId: null,
      })
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(fs.readdirSync(path.join(dir, 'artifacts', 'plans'))).toHaveLength(0)
    })
  })

  it('rolls back on event persistence failure and succeeds on retry without duplicates', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const plan = makePlan(workflow.id)
      const baseEvents = context.repositories.events
      const failingEvents = Object.create(Object.getPrototypeOf(baseEvents)) as typeof baseEvents
      Object.assign(failingEvents, baseEvents)
      failingEvents.append = () => {
        throw new Error('secret C:\\private\\events')
      }
      const failingService = new PlanMaterializationService({
        database: context.database,
        repositories: { ...context.repositories, events: failingEvents },
        events: context.events,
        planArtifacts: context.planArtifacts,
      })

      const error = expectCode(() => failingService.materialize(input(plan)), 'INTERNAL')
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('C:\\private')
      expect(context.repositories.workflows.getById(workflow.id)).toMatchObject({
        status: 'planning',
        planArtifactId: null,
      })
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(fs.readdirSync(path.join(dir, 'artifacts', 'plans'))).toHaveLength(0)

      const result = context.planMaterializer.materialize(input(plan))
      const artifact = context.repositories.artifacts.getById(result.planArtifactId)!
      expect(fs.existsSync(artifact.filePath)).toBe(true)
      expect(context.repositories.tasks.listByWorkflow(workflow.id).map((task) => task.id)).toEqual(['task-a', 'task-b'])
      const events = context.repositories.events.listByWorkflow(workflow.id)
      expect(events).toHaveLength(6)
      expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length)

      const retried = context.planMaterializer.materialize(input(plan))
      expect(retried).toEqual(result)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toEqual(events)
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(1)
      expect(fs.readdirSync(path.join(dir, 'artifacts', 'plans')).sort()).toEqual([path.basename(artifact.filePath)])
    })
  })

  it('preserves an unknown file at the deterministic artifact path and returns CONFLICT', () => {
    let deterministicName = ''
    withTempContext((context) => {
      const workflow = createWorkflow(context, 'wf-orphan-materialization')
      const result = context.planMaterializer.materialize(input(makePlan(workflow.id)))
      deterministicName = path.basename(context.repositories.artifacts.getById(result.planArtifactId)!.filePath)
    })

    withTempContext((context, dir) => {
      const workflow = createWorkflow(context, 'wf-orphan-materialization')
      const artifactDir = path.join(dir, 'artifacts', 'plans')
      const orphan = path.join(artifactDir, deterministicName)
      const orphanContent = 'unknown pre-existing file'
      fs.writeFileSync(orphan, orphanContent, 'utf8')

      expectCode(() => context.planMaterializer.materialize(input(makePlan(workflow.id))), 'CONFLICT')

      expect(fs.readFileSync(orphan, 'utf8')).toBe(orphanContent)
      expect(context.repositories.artifacts.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.tasks.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.events.listByWorkflow(workflow.id)).toHaveLength(0)
      expect(context.repositories.workflows.getById(workflow.id)).toMatchObject({
        status: 'planning',
        planArtifactId: null,
      })
      expect(fs.readdirSync(artifactDir).sort()).toEqual([deterministicName])
    })
  })

  it('returns bounded generic errors that never echo untrusted plan content', () => {
    withTempContext((context) => {
      const workflow = createWorkflow(context)
      const secret = 'TOP-SECRET-GOAL-CONTENT'
      const invalid = makePlan(workflow.id, {
        goal: secret,
        tasks: [{ ...makePlan(workflow.id).tasks[0], objective: secret, taskType: 'not-a-type' }],
      })

      const error = expectCode(() => context.planMaterializer.materialize(input(invalid)), 'INVALID_ARGUMENT')
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(secret)
      expect(JSON.stringify(error.details)).not.toContain(secret)
      expect((error.details?.issues as string[]).length).toBeLessThanOrEqual(20)
    })
  })

  it('does not clean up unrelated hard-crash orphan files', () => {
    withTempContext((context, dir) => {
      const workflow = createWorkflow(context)
      const artifactDir = path.join(dir, 'artifacts', 'plans')
      const orphan = path.join(artifactDir, 'orphan-from-crash.json')
      fs.writeFileSync(orphan, '{}', 'utf8')

      context.planMaterializer.materialize(input(makePlan(workflow.id)))

      expect(fs.existsSync(orphan)).toBe(true)
    })
  })
})
