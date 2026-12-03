import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { isNotAvailable, type UiError } from '../../app/view-models/errors'
import { paginate, needsPaging, pageAfterGrowth, DEFAULT_PAGE_SIZE } from '../../app/view-models/paging'

/** Shows an IPC / validation error verbatim (code + message). Never hidden. */
export function ErrorBanner({ error, onDismiss }: { error: UiError | null; onDismiss?: () => void }) {
  if (!error) return null
  if (isNotAvailable(error)) return <NotAvailable what={error.message} />
  return (
    <div className="ag-error" role="alert">
      <span className="ag-error-code">{error.code}</span>
      <span className="ag-error-msg">{error.message}</span>
      {onDismiss ? (
        <button type="button" className="ag-link" onClick={onDismiss}>
          Dismiss
        </button>
      ) : null}
    </div>
  )
}

/** Explicit "backend missing" state (G-4). */
export function NotAvailable({ what }: { what: string }) {
  return (
    <div className="ag-unavailable" role="status">
      <strong>Not available in this build.</strong> <span>{what}</span>
    </div>
  )
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="ag-muted" role="status" aria-live="polite">{label}</div>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="ag-empty">{children}</div>
}

const TONE_BY_STATUS: Record<string, string> = {
  completed: 'good',
  passed: 'good',
  approved: 'good',
  succeeded: 'good',
  merged: 'good',
  consumed: 'good',
  ready: 'info',
  running: 'info',
  executing: 'info',
  planning: 'info',
  assigned: 'info',
  provisioning: 'info',
  claimed: 'info',
  review: 'warn',
  awaiting_approval: 'warn',
  awaiting_merge_approval: 'warn',
  integration_review: 'warn',
  pending: 'neutral',
  pending_approval: 'warn',
  paused: 'warn',
  warning: 'warn',
  unclear: 'warn',
  blocked: 'bad',
  stale: 'bad',
  failed: 'bad',
  error: 'bad',
  conflict: 'bad',
  verification_failed: 'bad',
  rejected: 'bad',
  not_met: 'bad',
  timed_out: 'bad',
  cancelled: 'neutral',
  met: 'good',
  skipped: 'neutral',
  superseded: 'neutral',
  archived: 'neutral',
  active: 'good',
}

export function StatusPill({ status, tone }: { status: string | null | undefined; tone?: string }) {
  const value = status ?? 'unknown'
  return <span className={`ag-pill ag-tone-${tone ?? TONE_BY_STATUS[value] ?? 'neutral'}`}>{value.replace(/_/g, ' ')}</span>
}

export function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="ag-section">
      <header className="ag-section-head">
        <h2>{title}</h2>
        {actions ? <div className="ag-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  )
}

export function KeyValue({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="ag-kv">
      {items.map(([key, value]) => (
        <div key={key} className="ag-kv-row">
          <dt>{key}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Inline reason form (Electron has no window.prompt). */
export function ReasonForm({
  label,
  submitLabel,
  maxLength,
  validate,
  busy,
  onSubmit,
  onCancel,
  danger,
}: {
  label: string
  submitLabel: string
  maxLength: number
  validate: (reason: string) => string | null
  busy?: boolean
  onSubmit: (reason: string) => void
  onCancel: () => void
  danger?: boolean
}) {
  const [reason, setReason] = useState('')
  const [touched, setTouched] = useState(false)
  const issue = validate(reason)
  return (
    <form
      className="ag-reason"
      onSubmit={(event) => {
        event.preventDefault()
        setTouched(true)
        if (!issue) onSubmit(reason.trim())
      }}
    >
      <label>
        <span>{label}</span>
        <textarea value={reason} maxLength={maxLength} rows={2} onChange={(event) => setReason(event.target.value)} />
      </label>
      {touched && issue ? <div className="ag-field-error">{issue}</div> : null}
      <div className="ag-actions">
        <button type="submit" className={`btn btn-sm${danger ? ' ag-danger' : ''}`} disabled={busy}>
          {submitLabel}
        </button>
        <button type="button" className="btn btn-sm" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** Renders a list whole up to the paging threshold; pages above it. */
export function PagedList<T>({
  items,
  render,
  pageSize = DEFAULT_PAGE_SIZE,
  followLatest = false,
}: {
  items: readonly T[]
  render: (items: T[]) => ReactNode
  pageSize?: number
  followLatest?: boolean
}) {
  const [page, setPage] = useState(0)
  const previousCount = useRef(items.length)
  useLayoutEffect(() => {
    const previous = previousCount.current
    previousCount.current = items.length
    if (followLatest && items.length > previous) {
      setPage((current) => pageAfterGrowth(current, previous, items.length, pageSize))
    }
  }, [followLatest, items.length, pageSize])
  if (!needsPaging(items.length)) return <>{render([...items])}</>
  const current = paginate(items, page, pageSize)
  return (
    <>
      <Pager page={current.page} pageCount={current.pageCount} total={current.total} start={current.start} end={current.end} onPage={setPage} />
      {render(current.items)}
    </>
  )
}

export function Pager({
  page,
  pageCount,
  total,
  start,
  end,
  onPage,
}: {
  page: number
  pageCount: number
  total: number
  start: number
  end: number
  onPage: (page: number) => void
}) {
  return (
    <div className="ag-pager">
      <button type="button" className="btn btn-sm" disabled={page <= 0} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span className="ag-muted">
        {start + 1}–{end} of {total}
      </span>
      <button type="button" className="btn btn-sm" disabled={page >= pageCount - 1} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  )
}
