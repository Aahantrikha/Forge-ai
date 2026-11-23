import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  newId,
  PlanArtifactSchema,
  PLAN_ARTIFACT_VERSION,
  type Artifact,
  type PlanArtifact,
} from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { TypedEventBus } from '../coordination/event-bus'
import type { ForgeDatabase } from '../persistence/database'
import type { Repositories } from '../persistence/repositories'
import { validatePlanArtifact } from './plan-validator'

export interface PlanArtifactServiceOptions {
  database: ForgeDatabase
  repositories: Repositories
  events: TypedEventBus
  artifactDirectory: string
}

export interface SavedPlan {
  plan: PlanArtifact
  artifact: Artifact
}

/**
 * Persists validated plan output as a versioned JSON artifact and associates it
 * with Workflow.planArtifactId. Planning itself lives in a later milestone.
 */
export class PlanArtifactService {
  constructor(private readonly options: PlanArtifactServiceOptions) {
    fs.mkdirSync(options.artifactDirectory, { recursive: true })
  }

  save(input: unknown): SavedPlan {
    const validation = validatePlanArtifact(input)
    if (!validation.valid) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Plan artifact failed validation.', {
        issues: validation.issues,
      })
    }

    const workflow = this.options.repositories.workflows.getById(validation.plan.workflowId)
    if (!workflow) {
      throw new ForgeErrorImpl('NOT_FOUND', `Workflow "${validation.plan.workflowId}" does not exist.`, {
        workflowId: validation.plan.workflowId,
      })
    }

    const plan: PlanArtifact = {
      ...validation.plan,
      validation: { valid: true, issues: [], validatedAt: Date.now() },
    }
    const artifactId = newId()
    const name = `plan-${plan.workflowId}-${artifactId}-v${plan.version}.json`
    const filePath = path.join(this.options.artifactDirectory, name)
    const content = `${JSON.stringify(plan, null, 2)}\n`
    fs.writeFileSync(filePath, content, 'utf8')

    const artifact = this.options.database.transaction(() => {
      const created = this.options.repositories.artifacts.create({
        id: artifactId,
        workflowId: plan.workflowId,
        kind: 'plan',
        name,
        filePath,
        checksum: createHash('sha256').update(content, 'utf8').digest('hex'),
        sizeBytes: Buffer.byteLength(content, 'utf8'),
      })
      const updated = this.options.repositories.workflows.update(plan.workflowId, { planArtifactId: created.id })
      if (!updated) {
        throw new ForgeErrorImpl('NOT_FOUND', `Workflow "${plan.workflowId}" disappeared while saving its plan.`, {
          workflowId: plan.workflowId,
        })
      }
      return created
    })

    this.options.events.emitTyped({
      workflowId: plan.workflowId,
      type: 'workflow:plan_validated',
      payload: { artifactId: artifact.id, valid: true, issues: [] },
    })
    this.options.events.emitTyped({
      workflowId: plan.workflowId,
      type: 'workflow:plan_created',
      payload: { artifactId: artifact.id, version: plan.version },
    })

    return { plan, artifact }
  }

  load(artifactId: string): PlanArtifact {
    const artifact = this.options.repositories.artifacts.getById(artifactId)
    if (!artifact || artifact.kind !== 'plan') {
      throw new ForgeErrorImpl('NOT_FOUND', `Plan artifact "${artifactId}" does not exist.`, { artifactId })
    }
    const content = fs.readFileSync(artifact.filePath, 'utf8')
    return PlanArtifactSchema.parse(JSON.parse(content) as unknown)
  }
}

export { PLAN_ARTIFACT_VERSION }
