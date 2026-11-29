import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL_FILTER,
  MODEL_PICKER_CAP,
  MODEL_SEARCH_DEBOUNCE_MS,
  buildModelPickerItems,
  chatModelSelection,
  describeModelKey,
  displayIdForKey,
  filterModelPickerItems,
  modelDisplayId,
  modelPricing,
} from '../../../src/app/view-models/model-picker'
import { parseModelKey } from '../../../src/app/view-models/profile-form'
import type { AgentModel } from '../../../src/shared/agent'
import type { ModelCatalogEntry } from '../../../src/shared/ipc'

function model(key: string, name: string, isFree: boolean, providerId = 'opencode'): AgentModel & { pricing: 'free' | 'paid' } {
  // Mirrors the live catalog: ids are already provider-qualified.
  const pricing = isFree ? 'free' : 'paid'
  return { id: `${providerId}/${key}`, name, providerId, isFree, pricing, cost: { input: isFree ? 0 : 1, output: isFree ? 0 : 2 } }
}

const CATALOG: ModelCatalogEntry[] = [
  {
    providerId: 'opencode',
    models: [
      model('big-pickle', 'Big Pickle', true),
      model('grok-code', 'Grok Code Fast', true),
      model('claude-sonnet', 'Claude Sonnet', false),
      model('gpt-5', 'GPT-5', false),
    ],
  },
  { providerId: 'anthropic', models: [model('claude-haiku', 'Claude Haiku', false, 'anthropic')] },
]

/** 10,124 synthetic entries in one provider (943 free), like Forge's own server. */
function syntheticCatalog(total = 10_124, free = 943): ModelCatalogEntry[] {
  const models: AgentModel[] = []
  for (let i = 0; i < total; i += 1) {
    const vendor = ['acme', 'globex', 'initech', 'umbrella', 'hooli'][i % 5]
    models.push(model(`${vendor}/model-${i}`, `${vendor[0].toUpperCase()}${vendor.slice(1)} Model ${i}`, i < free))
  }
  return [{ providerId: 'opencode', models }]
}

describe('model-picker view-model', () => {
  const items = buildModelPickerItems(CATALOG)

  it('keeps the internal key format and displays the catalog id without a doubled provider prefix', () => {
    const pickle = items.find((item) => item.name === 'Big Pickle')!
    expect(pickle.key).toBe('opencode/opencode/big-pickle')
    expect(parseModelKey(pickle.key)).toEqual({ providerId: 'opencode', modelId: 'opencode/big-pickle' })
    expect(pickle.displayId).toBe('opencode/big-pickle')
    expect(describeModelKey(pickle.key, items)).toMatchObject({ label: 'Big Pickle · opencode/big-pickle', inCatalog: true })
    expect(modelDisplayId('openai', 'gpt-4o')).toBe('openai/gpt-4o')
    expect(displayIdForKey('opencode/opencode/big-pickle')).toBe('opencode/big-pickle')
  })

  it('defaults to the Free filter', () => {
    expect(DEFAULT_MODEL_FILTER).toBe('free')
    expect(MODEL_SEARCH_DEBOUNCE_MS).toBe(150)
    const view = filterModelPickerItems(items)
    expect(view.matches.map((item) => item.name)).toEqual(['Big Pickle', 'Grok Code Fast'])
    expect(filterModelPickerItems(items, { filter: 'all' }).total).toBe(5)
  })

  it('searches name, id and provider case-insensitively with all terms required', () => {
    expect(filterModelPickerItems(items, { query: 'PICKLE', filter: 'all' }).matches.map((item) => item.name)).toEqual(['Big Pickle'])
    expect(filterModelPickerItems(items, { query: 'opencode/gpt', filter: 'all' }).matches.map((item) => item.name)).toEqual(['GPT-5'])
    expect(filterModelPickerItems(items, { query: 'anthropic', filter: 'all' }).matches.map((item) => item.name)).toEqual(['Claude Haiku'])
    expect(filterModelPickerItems(items, { query: 'claude sonnet', filter: 'all' }).matches.map((item) => item.name)).toEqual(['Claude Sonnet'])
    expect(filterModelPickerItems(items, { query: '  ', filter: 'all' }).total).toBe(5)
    expect(filterModelPickerItems(items, { query: 'nothing-matches' }).total).toBe(0)
  })

  it('caps rendered matches and reports how many more there are', () => {
    const big = buildModelPickerItems(syntheticCatalog())
    const view = filterModelPickerItems(big, { filter: 'all' })
    expect(view.matches).toHaveLength(MODEL_PICKER_CAP)
    expect(view.total).toBe(10_124)
    expect(view.hidden).toBe(10_124 - MODEL_PICKER_CAP)
    const free = filterModelPickerItems(big)
    expect(free.total).toBe(943)
    expect(free.matches).toHaveLength(200)
    expect(filterModelPickerItems(big, { cap: 10 }).matches).toHaveLength(10)
  })

  it('pins the selected model at the top even when filtered out, without duplicating it', () => {
    const sonnet = 'opencode/opencode/claude-sonnet'
    const hidden = filterModelPickerItems(items, { selectedKey: sonnet })
    expect(hidden.pinned).toMatchObject({ key: sonnet, label: 'Claude Sonnet · opencode/claude-sonnet', inCatalog: true, hiddenByFilter: true })
    expect(hidden.matches.some((item) => item.key === sonnet)).toBe(false)

    const visible = filterModelPickerItems(items, { selectedKey: sonnet, filter: 'all' })
    expect(visible.pinned?.hiddenByFilter).toBe(false)
    expect(visible.matches.some((item) => item.key === sonnet)).toBe(false)
    expect(visible.total).toBe(4)

    expect(filterModelPickerItems(items, { selectedKey: '' }).pinned).toBeNull()
    expect(filterModelPickerItems(items, { selectedKey: null }).pinned).toBeNull()
  })

  it('marks a selection that is not in the live catalog and never substitutes another model', () => {
    const view = filterModelPickerItems(items, { selectedKey: 'opencode/opencode/retired-model' })
    expect(view.pinned).toEqual({ key: 'opencode/opencode/retired-model', label: 'opencode/retired-model', inCatalog: false, hiddenByFilter: false, item: null })
    expect(describeModelKey('openai/gpt-4o', items)).toEqual({ label: 'openai/gpt-4o', inCatalog: false, item: null })
    expect(describeModelKey('opencode/opencode/big-pickle', null).inCatalog).toBe(false)
  })

  it('handles empty / missing catalogs and duplicate entries', () => {
    expect(buildModelPickerItems(null)).toEqual([])
    expect(buildModelPickerItems([{ providerId: 'opencode', models: [] }])).toEqual([])
    const dup = buildModelPickerItems([CATALOG[0], CATALOG[0]])
    expect(dup).toHaveLength(4)
  })

  it('uses exact agent model IDs for Chat while retaining delivery model config keys', () => {
    const chatItems = buildModelPickerItems(CATALOG, 'agent-model')
    expect(chatItems[0].key).toBe('opencode/big-pickle')
    expect(items[0].key).toBe('opencode/opencode/big-pickle')
    const missingId = 'opencode/opencode/retired'
    const view = filterModelPickerItems(chatItems, { selectedKey: missingId, keyFormat: 'agent-model' })
    expect(view.pinned).toMatchObject({ key: missingId, label: missingId, inCatalog: false })
  })

  it('distinguishes an unavailable Chat selection from a catalog that has not loaded', () => {
    const unavailable = 'opencode/retired'
    expect(chatModelSelection(unavailable, CATALOG[0].models)).toEqual({ label: unavailable, unavailable: true, pricing: null })
    expect(chatModelSelection(unavailable, null)).toEqual({ label: unavailable, unavailable: false, pricing: null })
    expect(chatModelSelection('opencode/big-pickle', CATALOG[0].models))
      .toEqual({ label: 'Big Pickle', unavailable: false, pricing: 'free' })
  })

  it('classifies absent provenance conservatively and excludes unknown pricing from Free', () => {
    const legacyZero = { ...model('legacy', 'Legacy cost', true), pricing: undefined }
    const unknown = { ...model('unknown', 'Unknown cost', true), pricing: 'unknown' as const }
    const legacyPaid = { ...model('legacy-paid', 'Legacy paid', false), pricing: undefined }
    expect(modelPricing(legacyZero)).toBe('unknown')
    expect(modelPricing(unknown)).toBe('unknown')
    expect(modelPricing(legacyPaid)).toBe('paid')
    const priceItems = buildModelPickerItems([{ providerId: 'opencode', models: [CATALOG[0].models[0], legacyZero, unknown, legacyPaid] }])
    expect(filterModelPickerItems(priceItems).matches.map((item) => item.key)).toEqual(['opencode/opencode/big-pickle'])
    expect(filterModelPickerItems(priceItems, { filter: 'all' }).matches.map((item) => item.pricing))
      .toEqual(['free', 'unknown', 'unknown', 'paid'])
  })

  it('filters 10,124 entries in under 50 ms', () => {
    const big = buildModelPickerItems(syntheticCatalog())
    expect(big).toHaveLength(10_124)
    // Warm up once, then take the worst of several realistic queries.
    filterModelPickerItems(big, { query: 'model', filter: 'all' })
    const queries: Array<[string, 'free' | 'all']> = [
      ['', 'all'],
      ['', 'free'],
      ['hooli', 'all'],
      ['model 99', 'all'],
      ['UMBRELLA model-1', 'free'],
      ['zzz-no-match', 'all'],
    ]
    let worst = 0
    for (const [query, filter] of queries) {
      const started = performance.now()
      filterModelPickerItems(big, { query, filter, selectedKey: 'opencode/opencode/acme/model-5000' })
      worst = Math.max(worst, performance.now() - started)
    }
    expect(worst).toBeLessThan(50)
  })
})
