import type { AgentModel } from '../../shared/agent'
import type { ModelCatalogEntry } from '../../shared/ipc'
import { parseModelKey } from './profile-form'

/**
 * Pure view-model for the searchable model picker. Forge's own OpenCode
 * server can return >10,000 models for a single provider, so the picker never
 * renders the whole catalog: it filters (search + Free/All) and caps the
 * rendered matches. The internal model key format (`${providerId}/${model.id}`)
 * is unchanged; only the *display* avoids repeating the provider prefix that
 * catalog ids already carry (e.g. id `opencode/big-pickle`).
 */

export type ModelFilter = 'free' | 'all'
export type ModelKeyFormat = 'model-config' | 'agent-model'
export type ModelPricing = 'free' | 'paid' | 'unknown'

export const MODEL_PRICING_LABELS: Record<ModelPricing, string> = {
  free: 'Free',
  paid: 'Paid',
  unknown: 'Price unknown',
}

export function modelPricing(model: AgentModel): ModelPricing {
  const pricing = 'pricing' in model ? model.pricing : undefined
  if (pricing === 'free' || pricing === 'paid' || pricing === 'unknown') return pricing
  // Older providers normalized missing rates to zero, which cannot establish free pricing.
  const cost = model.cost
  const rates = [cost?.input, cost?.output, cost?.cacheRead, cost?.cacheWrite]
  return rates.some((rate) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0) ? 'paid' : 'unknown'
}

export function chatModelSelection(
  selectedId: string,
  models: readonly AgentModel[] | null,
): { label: string; unavailable: boolean; pricing: ModelPricing | null } {
  const model = models?.find((candidate) => candidate.id === selectedId)
  return {
    label: model?.name || selectedId,
    unavailable: models !== null && !model,
    pricing: model ? modelPricing(model) : null,
  }
}

export const DEFAULT_MODEL_FILTER: ModelFilter = 'free'
export const MODEL_PICKER_CAP = 200
export const MODEL_SEARCH_DEBOUNCE_MS = 150

export interface ModelPickerItem {
  /** Model config key for delivery or the exact AgentModel id for Chat. */
  key: string
  name: string
  /** Catalog id as displayed (already provider-qualified). */
  displayId: string
  providerId: string
  pricing: ModelPricing
  /** Lower-cased "name id provider" haystack, computed once per catalog. */
  searchText: string
}

export interface PinnedSelection {
  key: string
  label: string
  /** False when the selected key is not in the live catalog (no substitution). */
  inCatalog: boolean
  /** True when the selection is in the catalog but excluded by the current search / chip. */
  hiddenByFilter: boolean
  item: ModelPickerItem | null
}

export interface ModelPickerView {
  pinned: PinnedSelection | null
  /** At most `cap` matches, never including the pinned selection. */
  matches: ModelPickerItem[]
  /** Total number of matches (excluding the pinned selection). */
  total: number
  /** Matches not rendered because of the cap. */
  hidden: number
}

/** Provider-qualified id for display; never doubles the provider prefix. */
export function modelDisplayId(providerId: string, modelId: string): string {
  if (!providerId) return modelId
  return modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`
}

/** Display id for a stored key (`provider/modelId`), without the doubled prefix. */
export function displayIdForKey(key: string): string {
  const parsed = parseModelKey(key)
  return parsed ? modelDisplayId(parsed.providerId, parsed.modelId) : key.trim()
}

export function modelLabel(item: Pick<ModelPickerItem, 'name' | 'displayId'>): string {
  return item.name && item.name !== item.displayId ? `${item.name} · ${item.displayId}` : item.displayId
}

export function buildModelPickerItems(
  catalog: readonly ModelCatalogEntry[] | null | undefined,
  keyFormat: ModelKeyFormat = 'model-config',
): ModelPickerItem[] {
  const items: ModelPickerItem[] = []
  const seen = new Set<string>()
  for (const entry of catalog ?? []) {
    for (const model of entry.models) {
      const providerId = model.providerId || entry.providerId
      const key = keyFormat === 'agent-model' ? model.id : `${providerId}/${model.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const displayId = modelDisplayId(providerId, model.id)
      const name = model.name || model.id
      items.push({
        key,
        name,
        displayId,
        providerId,
        pricing: modelPricing(model),
        searchText: `${name}\u0000${displayId}\u0000${providerId}`.toLowerCase(),
      })
    }
  }
  return items
}

/** Describes a stored key against the live catalog (used for "Current:" labels). */
export function describeModelKey(key: string, items: readonly ModelPickerItem[] | null): { label: string; inCatalog: boolean; item: ModelPickerItem | null } {
  const item = items?.find((candidate) => candidate.key === key) ?? null
  if (item) return { label: modelLabel(item), inCatalog: true, item }
  return { label: displayIdForKey(key), inCatalog: false, item: null }
}

function queryTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function matchesTerms(item: ModelPickerItem, terms: readonly string[]): boolean {
  for (const term of terms) if (!item.searchText.includes(term)) return false
  return true
}

export function filterModelPickerItems(
  items: readonly ModelPickerItem[],
  options: { query?: string; filter?: ModelFilter; selectedKey?: string | null; cap?: number; keyFormat?: ModelKeyFormat } = {}
): ModelPickerView {
  const filter = options.filter ?? DEFAULT_MODEL_FILTER
  const cap = Math.max(0, options.cap ?? MODEL_PICKER_CAP)
  const terms = queryTerms(options.query ?? '')
  const selectedKey = options.selectedKey?.trim() || null

  const matches: ModelPickerItem[] = []
  let total = 0
  let selectedItem: ModelPickerItem | null = null
  let selectedMatched = false
  for (const item of items) {
    const isSelected = selectedKey !== null && item.key === selectedKey
    if (isSelected) selectedItem = item
    if (filter === 'free' && item.pricing !== 'free') continue
    if (terms.length > 0 && !matchesTerms(item, terms)) continue
    if (isSelected) {
      selectedMatched = true
      continue
    }
    total += 1
    if (matches.length < cap) matches.push(item)
  }

  let pinned: PinnedSelection | null = null
  if (selectedKey) {
    pinned = selectedItem
      ? { key: selectedKey, label: modelLabel(selectedItem), inCatalog: true, hiddenByFilter: !selectedMatched, item: selectedItem }
      : {
          key: selectedKey,
          label: options.keyFormat === 'agent-model' ? selectedKey : displayIdForKey(selectedKey),
          inCatalog: false,
          hiddenByFilter: false,
          item: null,
        }
  }
  return { pinned, matches, total, hidden: total - matches.length }
}
