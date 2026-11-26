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
  now?: () => number
}

export interface SavedPlan {
  plan: PlanArtifact
  artifact: Artifact
}

/** Artifact content prepared on disk but not yet committed to the database. */
export interface PreparedPlanArtifact {
  plan: PlanArtifact
  artifactId: string
  name: string
  filePath: string
  tempFilePath: string
  content: string
  checksum: string
  sizeBytes: number
}

export interface PreparePlanArtifactOptions {
  artifactId?: string
}

/**
 * Persists validated plan output as a versioned JSON artifact and associates it
 * with Workflow.planArtifactId. Planning itself lives in a later milestone.
 */
export class PlanArtifactService {
  private readonly now: () => number

  constructor(private readonly options: PlanArtifactServiceOptions) {
    fs.mkdirSync(options.artifactDirectory, { recursive: true })
    this.now = options.now ?? Date.now
  }

  save(input: unknown): SavedPlan {
    const prepared = this.prepare(input)
    let committed = false
    try {
      const artifact = this.options.database.transaction(() => {
        this.renameArtifactFile(prepared)
        const created = this.createArtifact(prepared)
        const updated = this.options.repositories.workflows.update(prepared.plan.workflowId, {
          planArtifactId: created.id,
        })
        if (!updated) {
          throw new ForgeErrorImpl(
            'NOT_FOUND',
            `Workflow "${prepared.plan.workflowId}" disappeared while saving its plan.`,
            { workflowId: prepared.plan.workflowId }
          )
        }
        return created
      })
      committed = true

      this.options.events.emitTyped({
        workflowId: prepared.plan.workflowId,
        type: 'workflow:plan_validated',
        payload: { artifactId: artifact.id, valid: true, issues: [] },
      })
      this.options.events.emitTyped({
        workflowId: prepared.plan.workflowId,
        type: 'workflow:plan_created',
        payload: { artifactId: artifact.id, version: prepared.plan.version },
      })

      return { plan: prepared.plan, artifact }
    } catch (error) {
      if (!committed) this.cleanupPrepared(prepared)
      throw error
    }
  }

  /**
   * Validates a plan, resolves its workflow, and writes the versioned JSON to a
   * temporary file. The caller must either commit the prepared artifact inside
   * a transaction or call cleanupPrepared().
   */
  prepare(input: unknown, options: PreparePlanArtifactOptions = {}): PreparedPlanArtifact {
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
      validation: {
        valid: true,
        issues: [],
        validatedAt: validation.plan.validation.validatedAt ?? this.now(),
      },
    }
    const artifactId = options.artifactId ?? newId()
    const name = `plan-${artifactId}-v${plan.version}.json`
    const filePath = path.join(this.options.artifactDirectory, name)
    const tempFilePath = path.join(this.options.artifactDirectory, `.${name}.tmp`)
    const content = `${JSON.stringify(plan, null, 2)}\n`
    try {
      fs.writeFileSync(tempFilePath, content, 'utf8')
    } catch (error) {
      try {
        fs.rmSync(tempFilePath, { force: true })
      } catch {
        // Preserve the original filesystem error.
      }
      throw error
    }

    return {
      plan,
      artifactId,
      name,
      filePath,
      tempFilePath,
      content,
      checksum: createHash('sha256').update(content, 'utf8').digest('hex'),
      sizeBytes: Buffer.byteLength(content, 'utf8'),
    }
  }

  /** Creates the artifact row. The caller must already be inside a transaction. */
  createArtifact(prepared: PreparedPlanArtifact): Artifact {
    return this.options.repositories.artifacts.create({
      id: prepared.artifactId,
      workflowId: prepared.plan.workflowId,
      kind: 'plan',
      name: prepared.name,
      filePath: prepared.filePath,
      checksum: prepared.checksum,
      sizeBytes: prepared.sizeBytes,
    })
  }

  /** Moves the prepared file into place. The caller must already be inside a transaction. */
  renameArtifactFile(prepared: PreparedPlanArtifact): void {
    fs.renameSync(prepared.tempFilePath, prepared.filePath)
  }

  /** Removes files created by a failed preparation or transaction. */
  cleanupPrepared(prepared: PreparedPlanArtifact): void {
    for (const filePath of [prepared.tempFilePath, prepared.filePath]) {
      try {
        fs.rmSync(filePath, { force: true })
      } catch {
        // Best-effort compensation; never mask the original failure.
      }
    }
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
