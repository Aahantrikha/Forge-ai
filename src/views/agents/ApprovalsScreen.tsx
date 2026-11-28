import { useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAsyncData } from '../../app/forge-events'
import { clip, formatTimestamp, shortHash } from '../../app/view-models/format'
import { Empty, ErrorBanner, Loading, PagedList, Section, StatusPill } from '../../components/agents/Common'

export function ApprovalsScreen({ nav }: { nav: AgentNav }) {
  const { workflowId } = nav.selection
  const [scope, setScope] = useState<'workflow' | 'all'>(workflowId ? 'workflow' : 'all')
  const filterId = scope === 'workflow' ? workflowId : null
  const history = useAsyncData(() => forgeClient.approvalHistory(filterId ?? undefined), `approvals:${filterId ?? 'all'}`, ['approvals'])

  return (
    <div className="ag-screen">
      <Section
        title="Approval history"
        actions={
          <div className="ag-segmented" role="tablist">
            <button type="button" role="tab" aria-selected={scope === 'workflow'} className={scope === 'workflow' ? 'active' : ''} disabled={!workflowId} onClick={() => setScope('workflow')}>
              Selected workflow
            </button>
            <button type="button" role="tab" aria-selected={scope === 'all'} className={scope === 'all' ? 'active' : ''} onClick={() => setScope('all')}>
              All
            </button>
          </div>
        }
      >
        <ErrorBanner error={history.error} />
        {history.loading && !history.data ? <Loading /> : null}
        {history.data && history.data.length === 0 ? <Empty>No approvals recorded.</Empty> : null}
        {history.data && history.data.length > 0 ? (
          <PagedList
            items={history.data}
            render={(rows) => (
              <table className="ag-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Hash</th>
                    <th>Status</th>
                    <th>Requested by</th>
                    <th>Decided by</th>
                    <th>Requested</th>
                    <th>Decided</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={row.id || index} title={row.summary ?? undefined}>
                      <td>
                        {row.type}
                        {row.summary ? <div className="ag-small ag-muted">{clip(row.summary, 90)}</div> : null}
                      </td>
                      <td className="ag-mono" title={row.hash ?? undefined}>
                        {shortHash(row.hash)}
                      </td>
                      <td>
                        <StatusPill status={row.status} />
                      </td>
                      <td>{row.requestedBy ?? '—'}</td>
                      <td>{row.decidedBy ?? '—'}</td>
                      <td className="ag-small">{formatTimestamp(row.requestedAt)}</td>
                      <td className="ag-small">{formatTimestamp(row.decidedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          />
        ) : null}
      </Section>
    </div>
  )
}
