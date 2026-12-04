import { useMemo, useState } from 'react'
import { parseUnifiedDiff, type DiffFile } from '../../app/view-models/diff'
import { Empty } from './Common'

const MAX_RENDERED_LINES = 2000

/**
 * Unified diff viewer: file list + per-file hunks. Every line is rendered as a
 * React text node (never HTML), so repository content cannot inject markup.
 */
export function DiffViewer({ diff, truncated, diffHash }: { diff: string; truncated: boolean; diffHash?: string | null }) {
  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff])
  // Selection by index+path: duplicate paths in a malformed diff cannot collide.
  const [selected, setSelected] = useState<string | null>(null)
  const fileKey = (index: number, path: string) => `${index}:${path}`
  const activeIndex = parsed.files.findIndex((file, index) => fileKey(index, file.path) === selected)
  const active = parsed.files[activeIndex >= 0 ? activeIndex : 0] ?? null

  if (!diff.trim()) return <Empty>No changes in this diff.</Empty>

  return (
    <div className="ag-diff">
      <div className="ag-diff-summary">
        <span>{parsed.files.length} file(s)</span>
        <span className="ag-add">+{parsed.additions}</span>
        <span className="ag-del">−{parsed.deletions}</span>
        {diffHash ? <span className="ag-mono ag-muted">diff {diffHash.slice(0, 12)}</span> : null}
        {truncated ? <span className="ag-pill ag-tone-warn">truncated by Forge — not the full diff</span> : null}
      </div>
      <div className="ag-diff-body">
        <ul className="ag-diff-files" aria-label="Changed files">
          {parsed.files.map((file, index) => (
            <li key={fileKey(index, file.path)}>
              <button
                type="button"
                className={`ag-diff-file${active === file ? ' active' : ''}`}
                aria-pressed={active === file}
                onClick={() => setSelected(fileKey(index, file.path))}
                title={file.path}
              >
                <span className={`ag-diff-status ag-diff-${file.status}`}>{file.status[0].toUpperCase()}</span>
                <span className="ag-diff-path">{file.path}</span>
                <span className="ag-add">+{file.additions}</span>
                <span className="ag-del">−{file.deletions}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="ag-diff-file-view">{active ? <FileHunks file={active} /> : null}</div>
      </div>
    </div>
  )
}

function FileHunks({ file }: { file: DiffFile }) {
  if (file.binary) return <Empty>Binary file — no textual diff.</Empty>
  if (file.hunks.length === 0) return <Empty>No textual changes (mode or rename only).</Empty>
  let budget = MAX_RENDERED_LINES
  return (
    <div className="ag-hunks">
      <div className="ag-mono ag-diff-title">
        {file.status === 'renamed' && file.oldPath ? `${file.oldPath} → ${file.newPath ?? ''}` : file.path}
      </div>
      {file.hunks.map((hunk, hunkIndex) => {
        if (budget <= 0) return null
        const lines = hunk.lines.slice(0, budget)
        budget -= lines.length
        return (
          <table key={hunkIndex} className="ag-hunk">
            <tbody>
              <tr className="ag-hunk-header">
                <td colSpan={3}>{hunk.header}</td>
              </tr>
              {lines.map((line, index) => (
                <tr key={index} className={`ag-line ag-line-${line.kind}`}>
                  <td className="ag-ln">{line.oldNumber ?? ''}</td>
                  <td className="ag-ln">{line.newNumber ?? ''}</td>
                  <td className="ag-code">
                    {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                    {line.text}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      })}
      {budget <= 0 ? <div className="ag-muted">Display limited to {MAX_RENDERED_LINES} lines for this file.</div> : null}
    </div>
  )
}
