import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { DefaultModelSetting } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { ModelCatalogEntry } from '../../src/shared/model'
import { DEFAULT_TASK_MODEL, type ModelRef } from '../orchestration/agent-task-executor'

/**
 * Task W: the application's default model for Agent Profiles whose snapshot
 * names no model (`model: null`).
 *
 * - Stored by main in `<userData>/settings/default-model.json` (atomic write).
 * - set() validates against the LIVE model catalog: an unknown or unavailable
 *   model is refused, never stored.
 * - Until the user sets one, the documented application default
 *   (DEFAULT_TASK_MODEL) applies.
 * - Never substituted: the executor resolves exactly this model at dispatch
 *   time and fails the attempt with a `configuration` error if it is not
 *   available then (AgentTaskExecutor.resolveModel).
 */

const StoredSchema = z
  .object({ providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(256), updatedAt: z.number().int().nonnegative() })
  .strict()

export interface ModelCatalogSource {
  listModels(providerId?: string): Promise<ModelCatalogEntry[]>
}

export class DefaultModelSettings {
  private readonly file: string
  private current: ModelRef | null

  constructor(
    userDataPath: string,
    private readonly catalog: ModelCatalogSource,
    private readonly fallback: ModelRef = DEFAULT_TASK_MODEL
  ) {
    this.file = path.join(userDataPath, 'settings', 'default-model.json')
    this.current = this.load()
  }

  private load(): ModelRef | null {
    try {
      const parsed = StoredSchema.safeParse(JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown)
      return parsed.success ? { providerId: parsed.data.providerId, modelId: parsed.data.modelId } : null
    } catch {
      return null
    }
  }

  /** The effective default (user setting or the application default). */
  get(): DefaultModelSetting {
    const model = this.current ?? this.fallback
    return { providerId: model.providerId, modelId: model.modelId }
  }

  getOpenCodeModelId(): string {
    const selected = this.get()
    if (selected.providerId !== 'opencode') {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'Select an OpenCode model in Delivery Settings for planning and review.')
    }
    return selected.modelId
  }

  /** True when the user explicitly chose the default model. */
  get isUserSet(): boolean {
    return this.current !== null
  }

  /**
   * A live ModelRef for the executor: every read returns the CURRENT setting
   * (AgentTaskExecutor copies it with a spread at dispatch time).
   */
  liveRef(): ModelRef {
    const read = () => this.current ?? this.fallback
    return Object.freeze({
      get providerId() {
        return read().providerId
      },
      get modelId() {
        return read().modelId
      },
    })
  }

  async set(input: DefaultModelSetting): Promise<DefaultModelSetting> {
    if (!input.modelId.includes('/')) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'The model id must be fully qualified ("provider/model").', { reason: 'not_qualified' })
    }
    let catalog: ModelCatalogEntry[]
    try {
      catalog = await this.catalog.listModels(input.providerId)
    } catch (error) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'The model provider is not available.', {
        reason: error instanceof ForgeErrorImpl ? error.code : 'provider_unavailable',
      })
    }
    const available = catalog.some((entry) => entry.providerId === input.providerId && entry.models.some((model) => model.id === input.modelId))
    if (!available) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'The model is not in the live model list; nothing was changed.', { reason: 'model_unavailable' })
    }
    const stored = { providerId: input.providerId, modelId: input.modelId, updatedAt: Date.now() }
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temp, this.file)
    this.current = { providerId: stored.providerId, modelId: stored.modelId }
    return this.get()
  }
}
