import { useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAsyncData } from '../../app/forge-events'
import { Empty, ErrorBanner, Loading, Section } from '../../components/agents/Common'
import { MarkdownMessage } from '../../components/MarkdownMessage'

export function ReportScreen({ nav }: { nav: AgentNav }) {
  const { workflowId } = nav.selection
  const report = useAsyncData(workflowId ? () => forgeClient.getReport(workflowId) : null, workflowId ? `report:${workflowId}` : null, [
    workflowId ? `report:${workflowId}` : null,
  ])
  const [copied, setCopied] = useState<string | null>(null)

  if (!workflowId) return <Empty>Select a workflow on the Projects tab.</Empty>
  const data = report.data

  const copyJson = () => {
    if (!data || data.json === null || data.json === undefined) return
    navigator.clipboard.writeText(JSON.stringify(data.json, null, 2)).then(
      () => setCopied('JSON copied to clipboard.'),
      () => setCopied('Clipboard write failed.')
    )
  }

  return (
    <div className="ag-screen">
      <Section
        title="Delivery report"
        actions={
          <button type="button" className="btn btn-sm" onClick={copyJson} disabled={!data || data.json === null || data.json === undefined}>
            Copy JSON
          </button>
        }
      >
        <ErrorBanner error={report.error} />
        {copied ? <div className="ag-muted ag-small">{copied}</div> : null}
        {report.loading && !data ? <Loading /> : null}
        {!report.loading && !report.error && !data ? <Empty>No delivery report for this workflow yet.</Empty> : null}
        {data?.markdown ? (
          <div className="ag-report">
            <MarkdownMessage content={data.markdown} />
          </div>
        ) : data ? (
          <Empty>The report has no markdown body; use Copy JSON.</Empty>
        ) : null}
      </Section>
    </div>
  )
}
