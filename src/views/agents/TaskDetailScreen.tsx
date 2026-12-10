import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAsyncData, useRefreshTick } from '../../app/forge-events'
import type { CheckView, LogEntryView, ReviewView } from '../../app/view-models/contract'
import { buildMessageTimelineRows, mergeChronologicalMessages, workflowMessagePageRequest } from '../../app/view-models/messages'
import type { AgentMessage } from '../../shared/domain'
import {
  MAX_LOG_ENTRIES,
  catchUpLogTail,
  createRequestGate,
  initialLogsState,
  isAtLogBottom,
  loadLogPages,
  retryMode,
  shouldQueue,
  type LogsMode,
  type LogsState,
} from '../../app/view-models/logs'
import { toUiError, type UiError } from '../../app/view-models/errors'
import { clip, formatDuration, formatTimestamp, shortHash } from '../../app/view-models/format'
import { Empty, ErrorBanner, KeyValue, Loading, PagedList, Section, StatusPill } from '../../components/agents/Common'
import { DiffViewer } from '../../components/agents/DiffViewer'

const LOG_PAGE = 200

export function TaskDetailScreen({ nav }: { nav: AgentNav }) {
  const { taskId, workflowId } = nav.selection
  const workflow = useAsyncData(workflowId ? () => forgeClient.getWorkflow(workflowId) : null, workflowId ? `wf:${workflowId}` : null, [
    workflowId ? `workflow:${workflowId}` : null,
  ])
  const detail = useAsyncData(taskId ? () => forgeClient.getTaskDetail(taskId) : null, taskId ? `task:${taskId}` : null, [taskId ? `task:${taskId}` : null])
  const diff = useAsyncData(taskId ? () => forgeClient.getTaskDiff(taskId) : null, taskId ? `diff:${taskId}` : null, [taskId ? `task:${taskId}` : null])

  if (!taskId) return <Empty>Select a task on the Execution or Plan tab.</Empty>
  const base = workflow.data?.tasks.find((task) => task.id === taskId) ?? null
  const view = detail.data

  return (
    <div className="ag-screen">
      <Section title={view?.title ?? base?.title ?? base?.objective ?? 'Task'}>
        <KeyValue
          items={[
            ['Status', <StatusPill key="s" status={view?.status ?? base?.status ?? null} />],
            ['Type', base?.taskType ?? '—'],
            ['Attempts', `${view?.attemptCount ?? base?.attemptCount ?? 0}/${view?.maxAttempts ?? base?.maxAttempts ?? '—'}`],
            ['Objective', view?.objective ?? base?.objective ?? '—'],
            ['Failure', base?.failureReason ?? '—'],
            ['Result', base?.resultSummary ?? '—'],
          ]}
        />
        <ErrorBanner error={workflow.error} />
        <ErrorBanner error={detail.error} />
        {detail.loading && !view ? <Loading label="Loading task detail…" /> : null}
      </Section>

      <TaskMessagesSection
        key={workflowId ?? 'no-workflow'}
        workflowId={workflowId}
        tasks={(workflow.data?.tasks ?? []).map((task) => ({ id: task.id, title: task.title, objective: task.objective }))}
      />

      {view ? (
        <>
          <Section title="Attempts">
            {view.attempts.length === 0 ? (
              <Empty>No attempts yet.</Empty>
            ) : (
              <ol className="ag-timeline">
                {view.attempts.map((attempt) => (
                  <li key={attempt.id || attempt.attempt}>
                    <div className="ag-row">
                      <span className="ag-strong">Attempt {attempt.attempt ?? '?'}{attempt.maxAttempts ? `/${attempt.maxAttempts}` : ''}</span>
                      <StatusPill status={attempt.state} />
                      {attempt.profileId ? (
                        <span className="ag-assigned ag-small">
                          {attempt.profileId}@v{attempt.profileVersion ?? '?'}
                        </span>
                      ) : null}
                      <span className="ag-small ag-muted">
                        {formatTimestamp(attempt.startedAt)} · {formatDuration(attempt.startedAt && attempt.finishedAt ? attempt.finishedAt - attempt.startedAt : null)}
                      </span>
                    </div>
                    {attempt.failureClass || attempt.failureReason ? (
                      <div className="ag-small ag-field-error">
                        {attempt.failureClass ? `[${attempt.failureClass}] ` : ''}
                        {attempt.failureReason ?? ''}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </Section>

          <Section title={`Changed files (${view.changedFiles.length})`}>
            {view.changedFiles.length === 0 ? <Empty>No changed files recorded.</Empty> : null}
            <PagedList
              items={view.changedFiles}
              render={(files) => (
                <ul className="ag-files">
                  {files.map((file) => (
                    <li key={file} className="ag-mono ag-small">
                      {file}
                    </li>
                  ))}
                </ul>
              )}
            />
          </Section>

          <Section title="Verification">
            {view.verification.length === 0 ? <Empty>No verification run yet.</Empty> : null}
            {view.verification.map((run) => (
              <div key={run.id} className="ag-run">
                <div className="ag-row">
                  <StatusPill status={run.status} />
                  {run.headCommit ? <span className="ag-mono ag-small">head {shortHash(run.headCommit)}</span> : null}
                  {run.failureClass ? <span className="ag-small ag-field-error">[{run.failureClass}] {run.failureReason ?? ''}</span> : null}
                </div>
                <ChecksTable checks={run.checks} />
              </div>
            ))}
          </Section>

          <Section title="Independent review">
            {view.reviews.length === 0 ? <Empty>No review result yet.</Empty> : null}
            {view.reviews.map((review) => (
              <ReviewBlock key={review.id} review={review} />
            ))}
          </Section>

          <Section title="Scope & secret findings">
            {view.findings.length === 0 ? (
              <Empty>No scope or secret findings reported.</Empty>
            ) : (
              <ul className="ag-bullets">
                {view.findings.map((finding, index) => (
                  <li key={index}>
                    <span className="ag-pill ag-tone-bad">{finding.kind}</span> {finding.file ? <span className="ag-mono ag-small">{finding.file}</span> : null} {finding.message}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </>
      ) : null}

      <Section title="Diff">
        <ErrorBanner error={diff.error} />
        {diff.loading && !diff.data ? <Loading label="Loading diff…" /> : null}
        {diff.data ? <DiffViewer diff={diff.data.diff} truncated={diff.data.truncated} diffHash={diff.data.diffHash} /> : null}
      </Section>

      <LogsSection key={taskId} taskId={taskId} />
    </div>
  )
}

function TaskMessagesSection({
  workflowId,
  tasks,
}: {
  workflowId: string | null
  tasks: Array<{ id: string; title: string | null; objective: string }>
}) {
  const [agents, setAgents] = useState<Array<{ id: string; role: string; assignedTaskId: string | null }>>([])
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [error, setError] = useState<UiError | null>(null)
  const [loading, setLoading] = useState(false)
  const [beforeCursor, setBeforeCursor] = useState<number | null>(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const tick = useRefreshTick(workflowId ? [`workflow:${workflowId}`] : [])
  const requestGeneration = useRef(0)
  const beforeCursorRef = useRef<number | null>(null)
  const hasOlderRef = useRef(false)
  const hasLoadedFirstPage = useRef(false)

  useEffect(() => {
    if (!workflowId) {
      setAgents([])
      setMessages([])
      setBeforeCursor(null)
      setHasOlder(false)
      beforeCursorRef.current = null
      hasOlderRef.current = false
      hasLoadedFirstPage.current = false
      return
    }
    let current = true
    const requestId = ++requestGeneration.current
    setLoading(true)
    setError(null)
    void Promise.all([
      forgeClient.listAgents(workflowId),
      forgeClient.listMessagePage(workflowMessagePageRequest(workflowId)),
    ])
      .then(([nextAgents, page]) => {
        if (!current || requestId !== requestGeneration.current) return
        setAgents(nextAgents)
        setMessages((previous) => mergeChronologicalMessages(previous, page.messages))
        if (!hasLoadedFirstPage.current) {
          hasLoadedFirstPage.current = true
          beforeCursorRef.current = page.nextCursor
          hasOlderRef.current = page.hasMore
          setBeforeCursor(page.nextCursor)
          setHasOlder(page.hasMore)
        }
      })
      .catch((caught) => {
        if (current && requestId === requestGeneration.current) setError(toUiError(caught))
      })
      .finally(() => {
        if (current && requestId === requestGeneration.current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [workflowId, tick])

  const loadOlder = async () => {
    if (!workflowId || !hasOlderRef.current || beforeCursorRef.current === null || loadingOlder) return
    setLoadingOlder(true)
    setError(null)
    try {
      const page = await forgeClient.listMessagePage(
        workflowMessagePageRequest(workflowId, beforeCursorRef.current)
      )
      setMessages((current) => mergeChronologicalMessages(page.messages, current))
      beforeCursorRef.current = page.nextCursor
      hasOlderRef.current = page.hasMore
      setBeforeCursor(page.nextCursor)
      setHasOlder(page.hasMore)
    } catch (caught) {
      setError(toUiError(caught))
    } finally {
      setLoadingOlder(false)
    }
  }

  const rows = buildMessageTimelineRows(messages, agents, tasks)
  return (
    <Section title={`Workflow agent messages (${messages.length}${hasOlder ? ' shown' : ''})`}>
      <ErrorBanner error={error} />
      {loading && messages.length === 0 ? <Loading label="Loading agent messages…" /> : null}
      {!loading && messages.length === 0 ? <Empty>No messages recorded for this workflow.</Empty> : null}
      {hasOlder && beforeCursor !== null ? (
        <button type="button" className="btn btn-sm" onClick={() => void loadOlder()} disabled={loadingOlder}>
          {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
        </button>
      ) : null}
      {messages.length > 0 ? (
        <ol className="ag-timeline">
          {rows.map(({ message, senderLabel, receiverLabel, taskLabel }) => (
            <li key={message.id}>
              <div className="ag-row">
                <span className="ag-strong">{senderLabel}</span>
                <span className="ag-muted">→ {receiverLabel}</span>
                <span className="ag-pill ag-tone-neutral">{message.type}</span>
                {taskLabel ? <span className="ag-small ag-muted">task: {taskLabel}</span> : null}
                <span className="ag-small ag-muted">{formatTimestamp(message.createdAt)}</span>
              </div>
              <div className="ag-small">{message.content}</div>
            </li>
          ))}
        </ol>
      ) : null}
    </Section>
  )
}

export function ChecksTable({ checks }: { checks: CheckView[] }) {
  if (checks.length === 0) return <Empty>No checks recorded.</Empty>
  return (
    <table className="ag-table">
      <thead>
        <tr>
          <th>Check</th>
          <th>Status</th>
          <th>Command</th>
          <th>Exit</th>
          <th>Duration</th>
          <th>Output / details</th>
        </tr>
      </thead>
      <tbody>
        {checks.map((check, index) => (
          <tr key={check.id || index}>
            <td>
              {check.name}
              {check.kind ? <div className="ag-small ag-muted">{check.kind}</div> : null}
            </td>
            <td>
              <StatusPill status={check.status} />
            </td>
            <td className="ag-mono ag-small">{check.command ?? '—'}</td>
            <td>{check.exitCode ?? '—'}</td>
            <td>{formatDuration(check.durationMs)}</td>
            <td>{check.outputExcerpt ? <pre className="ag-pre ag-pre-sm">{clip(check.outputExcerpt, 4000)}</pre> : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function ReviewBlock({ review }: { review: ReviewView }) {
  return (
    <div className="ag-run">
      <div className="ag-row">
        <StatusPill status={review.status} />
        {review.overall ? <span>overall: <StatusPill status={review.overall === 'pass' ? 'passed' : review.overall === 'fail' ? 'failed' : 'unclear'} /></span> : null}
        {review.modelId ? <span className="ag-mono ag-small">{review.modelId}</span> : null}
      </div>
      {review.problem ? <div className="ag-field-error ag-small">{review.problem}</div> : null}
      <table className="ag-table">
        <thead>
          <tr>
            <th>Acceptance criterion</th>
            <th>Verdict</th>
            <th>Evidence</th>
          </tr>
        </thead>
        <tbody>
          {review.criteria.map((criterion, index) => (
            <tr key={index}>
              <td>{criterion.criterion}</td>
              <td>
                <StatusPill status={criterion.verdict} />
              </td>
              <td className="ag-small">{criterion.evidence || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {review.findings.length > 0 ? (
        <ul className="ag-bullets ag-small">
          {review.findings.map((finding, index) => (
            <li key={index}>
              <span className={`ag-pill ag-tone-${finding.severity === 'critical' || finding.severity === 'major' ? 'bad' : 'neutral'}`}>{finding.severity}</span>{' '}
              {finding.file ? <span className="ag-mono">{finding.file}</span> : null} {finding.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function LogsSection({ taskId }: { taskId: string }) {
  const tick = useRefreshTick([`logs:${taskId}`, `task:${taskId}`])
  const [state, setState] = useState<LogsState>(() => initialLogsState(taskId))
  const [error, setError] = useState<UiError | null>(null)
  const [loading, setLoading] = useState(true)
  const [following, setFollowing] = useState(true)
  const [gate] = useState(createRequestGate)
  const stateRef = useRef(state)
  const inFlight = useRef(false)
  const pendingRefresh = useRef(false)
  const disposed = useRef(false)
  const requestRef = useRef<(mode: LogsMode, catchUp?: boolean) => Promise<void>>(async () => undefined)

  const request = useCallback(
    async (mode: LogsMode, catchUp = false) => {
      if (disposed.current) return
      const current = stateRef.current
      if (current.taskId !== taskId) return
      if (inFlight.current) {
        // Never let a live refresh / retry supersede an in-flight request; run it afterwards.
        if (shouldQueue(mode)) pendingRefresh.current = true
        return
      }
      const token = gate.begin(taskId)
      inFlight.current = true
      setLoading(true)
      try {
        const fetchPage = (cursor: string | number | null) =>
          forgeClient.getTaskLogs({ taskId, limit: LOG_PAGE, ...(cursor !== null ? { cursor } : {}) })
        const isCurrent = () => !disposed.current && gate.isCurrent(token)
        const onPage = (next: LogsState) => {
          stateRef.current = next
          setState(next)
        }
        const loaded = catchUp
          ? await catchUpLogTail(current, mode, fetchPage, isCurrent, onPage, () => new Promise((resolve) => window.setTimeout(resolve, 200)))
          : await loadLogPages(current, mode, fetchPage, 1, isCurrent, onPage)
        if (loaded === null || disposed.current || !gate.isCurrent(token)) return
        setError(null)
      } catch (caught) {
        if (!disposed.current && gate.isCurrent(token)) setError(toUiError(caught))
      } finally {
        if (!disposed.current && gate.isCurrent(token)) {
          inFlight.current = false
          setLoading(false)
          if (pendingRefresh.current) {
            pendingRefresh.current = false
            void requestRef.current(retryMode(stateRef.current), true)
          }
        }
      }
    },
    [gate, taskId]
  )

  useEffect(() => {
    requestRef.current = request
  }, [request])

  useEffect(() => {
    disposed.current = false
    return () => {
      disposed.current = true
      gate.reset(null)
      pendingRefresh.current = false
      inFlight.current = false
    }
  }, [gate])

  // Task change: invalidate every outstanding request, reset, load page 1.
  useEffect(() => {
    gate.reset(taskId)
    inFlight.current = false
    pendingRefresh.current = false
    const fresh = initialLogsState(taskId)
    stateRef.current = fresh
    setState(fresh)
    setError(null)
    setFollowing(true)
    void request('first')
  }, [gate, request, taskId])

  // Live refresh: re-fetch only the last loaded page (earlier pages are kept).
  // Until the first page has loaded (e.g. the initial load failed), ticks retry page 1.
  // Acts only when the tick itself changed (not on mount or task change: the
  // task-change effect already requested page 1).
  const lastTick = useRef(tick)
  useEffect(() => {
    if (lastTick.current === tick) return
    lastTick.current = tick
    void request(retryMode(stateRef.current), true)
  }, [request, tick])

  const entries = state.entries
  const cursor = state.nextCursor

  return (
    <Section
      title="Logs"
      actions={
        error ? (
          <button type="button" className="btn btn-sm" onClick={() => void request(retryMode(stateRef.current), true)} disabled={loading}>
            Retry
          </button>
        ) : undefined
      }
    >
      <ErrorBanner error={error} />
      {state.dropped > 0 ? (
        <div className="ag-muted ag-small">
          {state.dropped} older entries dropped (keeping the newest {MAX_LOG_ENTRIES}).
        </div>
      ) : null}
      {loading && entries.length === 0 ? <Loading label="Loading logs…" /> : null}
      {!loading && !error && entries.length === 0 ? <Empty>No log output yet.</Empty> : null}
      {entries.length > 0 ? (
        <PagedList
          items={entries}
          followLatest={following}
          render={(page) => (
            <LiveLogPre entries={page} following={following} onFollowingChange={setFollowing} />
          )}
        />
      ) : null}
      {cursor !== null ? (
        <button type="button" className="btn btn-sm" onClick={() => void request('more')} disabled={loading}>
          Load more
        </button>
      ) : null}
    </Section>
  )
}

function LiveLogPre({
  entries,
  following,
  onFollowingChange,
}: {
  entries: LogEntryView[]
  following: boolean
  onFollowingChange: (following: boolean) => void
}) {
  const pre = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    if (following && pre.current) pre.current.scrollTop = pre.current.scrollHeight
  }, [entries, following])
  return (
    <pre
      ref={pre}
      className="ag-pre ag-logs"
      onScroll={(event) => {
        const element = event.currentTarget
        onFollowingChange(isAtLogBottom(element.scrollTop, element.scrollHeight, element.clientHeight))
      }}
    >
      {entries.map((entry, index) => (
        <div key={`${entry.sequence ?? index}-${index}`} className={entry.stream === 'stderr' ? 'ag-log-err' : undefined}>
          {entry.at ? `${new Date(entry.at).toLocaleTimeString()} ` : ''}
          {entry.stream ? `[${entry.stream}] ` : ''}
          {entry.text}
        </div>
      ))}
    </pre>
  )
}
