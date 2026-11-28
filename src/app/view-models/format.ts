/** Pure display helpers for the Agent Workspace. All output is plain text. */

export function shortHash(value: string | null | undefined, length = 12): string {
  if (!value) return '—'
  return value.length <= length ? value : value.slice(0, length)
}

export function shortId(value: string | null | undefined): string {
  if (!value) return '—'
  return value.length <= 10 ? value : `${value.slice(0, 8)}…`
}

/** Human duration, e.g. 0s, 42s, 3m 05s, 1h 02m. Negative / non-finite => "—". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

/** Elapsed time of something that started at `startedAt` and may have finished. */
export function elapsedMs(startedAt: number | null | undefined, finishedAt: number | null | undefined, now: number): number | null {
  if (!startedAt) return null
  const end = finishedAt ?? now
  return Math.max(0, end - startedAt)
}

export function formatTimestamp(value: number | null | undefined): string {
  if (!value || !Number.isFinite(value)) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString()
}

export function profileRef(name: string, version: number): string {
  return `${name}@v${version}`
}

/** Truncates long plain text for compact cells. */
export function clip(text: string | null | undefined, max = 120): string {
  if (!text) return ''
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
