import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { isNotAvailable, type UiError } from '../../app/view-models/errors'
import {
  DEFAULT_MODEL_FILTER,
  MODEL_PICKER_CAP,
  MODEL_PRICING_LABELS,
  MODEL_SEARCH_DEBOUNCE_MS,
  buildModelPickerItems,
  filterModelPickerItems,
  type ModelFilter,
  type ModelKeyFormat,
  type ModelPricing,
  type ModelPickerItem,
} from '../../app/view-models/model-picker'
import type { ModelCatalogEntry } from '../../shared/ipc'
import { Empty, ErrorBanner } from './Common'

/**
 * Loading / error state for the live model catalog. The first model:list call
 * starts Forge's own OpenCode server, which can take several seconds.
 */
export function ModelCatalogStatus({ loading, hasData, error, onRetry }: { loading: boolean; hasData: boolean; error: UiError | null; onRetry: () => void }) {
  if (loading && !hasData) {
    return (
      <div className="ag-model-status" role="status" aria-live="polite">
        <span className="ag-spinner" aria-hidden="true" />
        <span>Starting model service…</span>
      </div>
    )
  }
  if (error) {
    return (
      <div className="ag-stack ag-model-error">
        <ErrorBanner error={error} />
        {!isNotAvailable(error) ? (
          <div>
            <button type="button" className="btn btn-sm" onClick={onRetry} disabled={loading}>
              {loading ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        ) : null}
      </div>
    )
  }
  return null
}

export function ModelPricingBadge({ pricing }: { pricing: ModelPricing }) {
  const tone = pricing === 'free' ? 'good' : pricing === 'paid' ? 'warn' : 'neutral'
  return <span className={`ag-pill ag-model-price ag-tone-${tone}`}>{MODEL_PRICING_LABELS[pricing]}</span>
}

type OptionRow =
  | { kind: 'default'; key: '' }
  | { kind: 'pinned'; key: string; label: string; note: string; item: ModelPickerItem | null }
  | { kind: 'item'; key: string; item: ModelPickerItem }

export interface ModelPickerProps {
  /** Accessible label for the search box / listbox. */
  label: string
  catalog: readonly ModelCatalogEntry[] | null
  /** Selected key in the format the caller's model API expects. */
  value: string
  onChange: (key: string) => void
  keyFormat?: ModelKeyFormat
  autoFocus?: boolean
  /** Offer an "App default" option (value ''), used by agent profiles. */
  allowAppDefault?: boolean
  disabled?: boolean
}

/**
 * Searchable, capped model picker (combobox + listbox). Never renders more
 * than MODEL_PICKER_CAP catalog rows, so a 10k-model catalog stays responsive.
 */
export function ModelPicker({ label, catalog, value, onChange, keyFormat = 'model-config', autoFocus = false, allowAppDefault = false, disabled = false }: ModelPickerProps) {
  const baseId = useId()
  const listId = `${baseId}-list`
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [filter, setFilter] = useState<ModelFilter>(DEFAULT_MODEL_FILTER)
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLUListElement | null>(null)

  useEffect(() => {
    const handle = window.setTimeout(() => setDebounced(query), MODEL_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [query])

  const items = useMemo(() => buildModelPickerItems(catalog, keyFormat), [catalog, keyFormat])
  const view = useMemo(
    () => filterModelPickerItems(items, { query: debounced, filter, selectedKey: value, cap: MODEL_PICKER_CAP, keyFormat }),
    [items, debounced, filter, value, keyFormat],
  )

  const rows = useMemo<OptionRow[]>(() => {
    const next: OptionRow[] = []
    if (allowAppDefault) next.push({ kind: 'default', key: '' })
    if (view.pinned) {
      const note = catalog === null ? 'Selected — catalog not loaded' : !view.pinned.inCatalog ? 'Selected — not available in live catalog' : view.pinned.hiddenByFilter ? 'Selected — hidden by current filter' : 'Selected'
      next.push({ kind: 'pinned', key: view.pinned.key, label: view.pinned.label, note, item: view.pinned.item })
    }
    for (const item of view.matches) next.push({ kind: 'item', key: item.key, item })
    return next
  }, [allowAppDefault, view, catalog])

  // Keep the active row in range when results change.
  useEffect(() => {
    setActive((current) => Math.min(current, Math.max(0, rows.length - 1)))
  }, [rows.length])

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)
    node?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const choose = (row: OptionRow | undefined) => {
    if (!row || disabled || (row.kind === 'pinned' && !row.item)) return
    onChange(row.key)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((current) => Math.min(current + 1, Math.max(0, rows.length - 1)))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((current) => Math.max(current - 1, 0))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setActive(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      setActive(Math.max(0, rows.length - 1))
    } else if (event.key === 'Enter') {
      // Never submit the surrounding form from the search box.
      event.preventDefault()
      choose(rows[active])
    } else if (event.key === 'Escape' && query) {
      event.preventDefault()
      setQuery('')
      setActive(0)
    }
  }

  const optionId = (index: number) => `${baseId}-opt-${index}`
  const freeCount = useMemo(() => items.filter((item) => item.pricing === 'free').length, [items])
  const catalogEmpty = catalog !== null && items.length === 0

  return (
    <div className="ag-model-picker">
      <div className="ag-row">
        <input
          className="ag-input ag-model-search"
          type="search"
          autoFocus={autoFocus}
          role="combobox"
          aria-label={`${label} search`}
          aria-expanded={true}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={rows.length > 0 ? optionId(active) : undefined}
          placeholder="Search by name, id or provider…"
          value={query}
          disabled={disabled}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
        />
        <div className="ag-segmented" role="group" aria-label={`${label} filter`}>
          {(['free', 'all'] as ModelFilter[]).map((chip) => (
            <button
              key={chip}
              type="button"
              aria-pressed={filter === chip}
              className={filter === chip ? 'active' : ''}
              disabled={disabled}
              onClick={() => {
                setFilter(chip)
                setActive(0)
              }}
            >
              {chip === 'free' ? `Free (${freeCount})` : `All (${items.length})`}
            </button>
          ))}
        </div>
      </div>
      {catalogEmpty ? <Empty>The model gateway returned no models.</Empty> : null}
      <ul ref={listRef} id={listId} role="listbox" aria-label={label} className="ag-model-list">
        {rows.map((row, index) => {
          const selected = row.key === value
          const className = `ag-model-option${index === active ? ' active' : ''}${selected ? ' selected' : ''}${row.kind === 'pinned' ? ' pinned' : ''}`
          return (
            <li
              key={`${row.kind}:${row.key}`}
              id={optionId(index)}
              data-index={index}
              role="option"
              aria-selected={selected}
              aria-disabled={disabled || (row.kind === 'pinned' && !row.item) || undefined}
              className={className}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(row)}
            >
              {row.kind === 'default' ? (
                <span className="ag-strong">App default</span>
              ) : row.kind === 'pinned' ? (
                <>
                  <span className="ag-model-note">{row.note}</span>
                  <span>{row.label}</span>
                  {row.item ? <ModelPricingBadge pricing={row.item.pricing} /> : null}
                </>
              ) : (
                <>
                  <span>{row.item.name}</span>
                  <span className="ag-mono ag-muted">{row.item.displayId}</span>
                  <ModelPricingBadge pricing={row.item.pricing} />
                </>
              )}
            </li>
          )
        })}
      </ul>
      <div className="ag-small ag-muted" aria-live="polite">
        {view.total === 0 && !catalogEmpty && catalog !== null
          ? filter === 'free' && freeCount === 0 ? 'No models with confirmed free pricing. Select All to browse the catalog.' : 'No models match.'
          : view.hidden > 0
            ? `Showing ${view.matches.length} of ${view.total} — refine your search (${view.hidden} more)`
            : catalog !== null
              ? `${view.total} match${view.total === 1 ? '' : 'es'}`
              : null}
      </div>
    </div>
  )
}
