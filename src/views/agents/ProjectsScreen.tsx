import { useEffect, useState } from 'react'
import { defaultProjectSelection, defaultWorkflowSelection, type AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAction, useAsyncData, useRecentEvents } from '../../app/forge-events'
import { clip, formatTimestamp, shortId } from '../../app/view-models/format'
import { validateGoal } from '../../app/view-models/plan'
import { MAX_GOAL_LENGTH, type Workflow } from '../../shared/domain'
import { Empty, ErrorBanner, Loading, PagedList, ReasonForm, Section, StatusPill } from '../../components/agents/Common'

const TERMINAL = ['completed', 'failed', 'cancelled']

export function ProjectsScreen({ nav }: { nav: AgentNav }) {
  const { projectId, workflowId } = nav.selection
  const { selectProject, selectWorkflow } = nav
  const projects = useAsyncData(() => forgeClient.listProjects(), 'projects', ['workflows'])
  const workflows = useAsyncData(
    projectId ? () => forgeClient.listWorkflows(projectId) : null,
    projectId ? `workflows:${projectId}` : null,
    ['workflows']
  )
  // Separate action states: cancelling must never reset the create-plan busy/error state.
  const registerAction = useAction()
  const planAction = useAction()
  const cancelAction = useAction()
  const [goal, setGoal] = useState('')
  const [goalTouched, setGoalTouched] = useState(false)
  const [planningGoal, setPlanningGoal] = useState<string | null>(null)
  const [cancelTarget, setCancelTarget] = useState<string | null>(null)
  const recent = useRecentEvents()

  // Agent selection is session-local and starts empty on every app launch.
  // Seed it from the most recently opened registered project/workflow so a
  // populated profile does not look empty until the user discovers the row
  // click affordance. Explicit selections are preserved while they exist.
  useEffect(() => {
    if (projects.loading || !projects.data) return
    const nextProjectId = defaultProjectSelection(projects.data, projectId)
    if (nextProjectId && nextProjectId !== projectId) selectProject(nextProjectId)
  }, [projectId, projects.data, projects.loading, selectProject])

  useEffect(() => {
    if (!projectId || workflows.loading || !workflows.data) return
    const nextWorkflowId = defaultWorkflowSelection(workflows.data, workflowId)
    if (nextWorkflowId && nextWorkflowId !== workflowId) selectWorkflow(nextWorkflowId)
  }, [projectId, selectWorkflow, workflowId, workflows.data, workflows.loading])

  const goalIssue = validateGoal(goal)
  const planningWorkflows = (workflows.data ?? []).filter((wf) => wf.status === 'planning')
  const planningIds = new Set(planningWorkflows.map((wf) => wf.id))
  const progress = recent.filter((event) => event.workflowId && planningIds.has(event.workflowId) && event.type.startsWith('workflow:'))

  const register = () =>
    void registerAction.run('register', async () => {
      const project = await forgeClient.registerProject()
      if (project) {
        nav.selectProject(project.id)
        projects.reload()
      }
    })

  const createPlan = () => {
    setGoalTouched(true)
    if (!projectId || goalIssue) return
    const submitted = goal.trim()
    setPlanningGoal(submitted)
    void planAction
      .run('plan', async () => {
        const result = await forgeClient.createPlan({ projectId, goal: submitted })
        setGoal('')
        setGoalTouched(false)
        workflows.reload()
        nav.selectWorkflow(result.workflowId, 'plan')
        return result
      })
      .finally(() => setPlanningGoal(null))
  }

  const cancelPlanning = (id: string) =>
    void cancelAction.run('cancel-planning', async () => {
      await forgeClient.cancelPlanning(id)
      workflows.reload()
    })

  const cancelWorkflow = (id: string, reason: string) =>
    void cancelAction.run('cancel', async () => {
      await forgeClient.cancelWorkflow(id, reason || undefined)
      setCancelTarget(null)
      workflows.reload()
    })

  return (
    <div className="ag-screen ag-two-col">
      <Section
        title="Projects"
        actions={
          <button type="button" className="btn btn-sm" onClick={register} disabled={registerAction.busy === 'register'}>
            Register project…
          </button>
        }
      >
        <p className="ag-muted ag-small">Register opens the folder picker in Forge's main process; no path is sent from this screen.</p>
        <ErrorBanner error={projects.error} />
        {projects.loading && !projects.data ? <Loading /> : null}
        {projects.data && projects.data.length === 0 ? <Empty>No projects registered yet.</Empty> : null}
        <ul className="ag-list">
          {(projects.data ?? []).map((project) => (
            <li key={project.id}>
              <button
                type="button"
                className={`ag-list-item${project.id === projectId ? ' active' : ''}`}
                aria-pressed={project.id === projectId}
                onClick={() => nav.selectProject(project.id)}
              >
                <span className="ag-strong">{project.name}</span>
                <span className="ag-muted ag-small">
                  {project.defaultBranch ? `branch ${project.defaultBranch}` : 'no default branch'}
                  {project.repoRemote ? ` · Git remote: ${project.repoRemote}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Section>

      <div className="ag-stack">
        <ErrorBanner error={registerAction.error} onDismiss={() => registerAction.setError(null)} />
        <ErrorBanner error={planAction.error} onDismiss={() => planAction.setError(null)} />
        <ErrorBanner error={cancelAction.error} onDismiss={() => cancelAction.setError(null)} />
        <Section title="New plan">
          {!projectId ? (
            <Empty>Select or register a project first.</Empty>
          ) : (
            <form
              className="ag-form"
              onSubmit={(event) => {
                event.preventDefault()
                createPlan()
              }}
            >
              <label className="ag-field">
                <span>Goal</span>
                <textarea
                  value={goal}
                  rows={4}
                  maxLength={MAX_GOAL_LENGTH + 200}
                  onChange={(event) => setGoal(event.target.value)}
                  disabled={!!planningGoal}
                  placeholder="What should the agents deliver?"
                />
                <span className={`ag-small ${goal.trim().length > MAX_GOAL_LENGTH ? 'ag-field-error' : 'ag-muted'}`}>
                  {goal.trim().length}/{MAX_GOAL_LENGTH}
                </span>
              </label>
              {goalTouched && goalIssue ? <div className="ag-field-error">{goalIssue}</div> : null}
              <div className="ag-actions">
                <button type="submit" className="btn btn-primary btn-sm" disabled={!!planningGoal}>
                  {planningGoal ? 'Planning…' : 'Create plan'}
                </button>
              </div>
            </form>
          )}
          {planningGoal || planningWorkflows.length > 0 ? (
            <div className="ag-progress">
              <div className="ag-strong" role="status">Planning in progress</div>
              {planningGoal ? <div className="ag-muted ag-small">{clip(planningGoal, 200)}</div> : null}
              {planningWorkflows.map((wf) => (
                <div key={wf.id} className="ag-row">
                  <span className="ag-mono ag-small">{shortId(wf.id)}</span>
                  <StatusPill status={wf.status} />
                  <button type="button" className="btn btn-sm" onClick={() => cancelPlanning(wf.id)} disabled={cancelAction.busy === 'cancel-planning'}>
                    Cancel planning
                  </button>
                </div>
              ))}
              {progress.length > 0 ? (
                <ul className="ag-events">
                  {progress.slice(0, 20).map((event) => (
                    <li key={event.id}>
                      <span className="ag-mono ag-small">{new Date(event.occurredAt).toLocaleTimeString()}</span> {event.type}
                      {typeof event.payload.reason === 'string' ? ` — ${clip(event.payload.reason, 200)}` : ''}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="ag-muted ag-small">Waiting for planner events…</div>
              )}
            </div>
          ) : null}
        </Section>

        <Section title="Workflows">
          {!projectId ? <Empty>Select a project to see its workflows.</Empty> : null}
          <ErrorBanner error={workflows.error} />
          {projectId && workflows.loading && !workflows.data ? <Loading /> : null}
          {workflows.data && workflows.data.length === 0 ? <Empty>No workflows for this project yet.</Empty> : null}
          {workflows.data && workflows.data.length > 0 ? (
            <PagedList
              items={[...workflows.data].sort((a, b) => b.createdAt - a.createdAt)}
              render={(rows) => (
            <table className="ag-table">
              <thead>
                <tr>
                  <th>Objective</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((wf: Workflow) => (
                    <tr key={wf.id} className={wf.id === workflowId ? 'ag-selected' : undefined} aria-selected={wf.id === workflowId}>
                      <td title={wf.objective}>
                        {clip(wf.objective, 90)}
                        {wf.failureReason ? <div className="ag-small ag-field-error">{clip(wf.failureReason, 160)}</div> : null}
                        {!wf.planArtifactId && wf.status !== 'planning' ? (
                          <div className="ag-small ag-muted">No plan was created. Create a new plan above to try again.</div>
                        ) : null}
                      </td>
                      <td>
                        <StatusPill status={wf.status} />
                      </td>
                      <td className="ag-small">{formatTimestamp(wf.createdAt)}</td>
                      <td className="ag-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => nav.selectWorkflow(wf.id, 'plan')}
                          disabled={wf.status === 'planning' || !wf.planArtifactId}
                          title={!wf.planArtifactId ? 'This workflow does not have a plan.' : undefined}
                        >
                          Plan
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => nav.selectWorkflow(wf.id, 'board')}>
                          Board
                        </button>
                        {!TERMINAL.includes(wf.status) && wf.status !== 'planning' ? (
                          <button type="button" className="btn btn-sm" onClick={() => setCancelTarget(wf.id)}>
                            Cancel…
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
              )}
            />
          ) : null}
          {cancelTarget ? (
            <ReasonForm
              label="Cancel workflow — reason (optional)"
              submitLabel="Cancel workflow"
              maxLength={500}
              danger
              validate={(reason) => (reason.trim().length > 500 ? 'At most 500 characters.' : null)}
              busy={cancelAction.busy === 'cancel'}
              onSubmit={(reason) => cancelWorkflow(cancelTarget, reason)}
              onCancel={() => setCancelTarget(null)}
            />
          ) : null}
        </Section>
      </div>
    </div>
  )
}
