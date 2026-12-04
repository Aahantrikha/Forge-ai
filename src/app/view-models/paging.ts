/** Client-side paging for long lists (> PAGE_THRESHOLD rows are never rendered at once). */

export const PAGE_THRESHOLD = 500
export const DEFAULT_PAGE_SIZE = 200

export interface Page<T> {
  items: T[]
  page: number
  pageCount: number
  total: number
  start: number
  end: number
}

export function paginate<T>(items: readonly T[], page: number, pageSize = DEFAULT_PAGE_SIZE): Page<T> {
  const total = items.length
  const size = Math.max(1, Math.floor(pageSize))
  const pageCount = Math.max(1, Math.ceil(total / size))
  const current = Math.min(Math.max(0, Math.floor(Number.isFinite(page) ? page : 0)), pageCount - 1)
  const start = current * size
  const end = Math.min(total, start + size)
  return { items: items.slice(start, end), page: current, pageCount, total, start, end }
}

/** Lists at or under the threshold render whole; larger ones page. */
export function needsPaging(count: number): boolean {
  return count > PAGE_THRESHOLD
}

/** Keep a live list on its newest page only while the reader is following it. */
export function pageAfterGrowth(page: number, previousCount: number, nextCount: number, pageSize = DEFAULT_PAGE_SIZE): number {
  if (nextCount <= previousCount) return page
  const size = Math.max(1, Math.floor(pageSize))
  const previousLast = Math.max(0, Math.ceil(previousCount / size) - 1)
  const nextLast = Math.max(0, Math.ceil(nextCount / size) - 1)
  return !needsPaging(previousCount) || page >= previousLast ? nextLast : page
}
