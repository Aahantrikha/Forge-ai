import { useMemo } from 'react'
import { AGENT_TABS, type AgentNav, type AgentSelection, type AgentTab } from '../../app/agent-workspace'
import { forgeClient, W_CHANNELS, type WChannel } from '../../app/forge-client'
import { useForgeEventSubscription } from '../../app/forge-events'
import { shortId } from '../../app/view-models/format'
import { NotAvailable } from '../../components/agents/Common'
import '../../styles/agents.css'
import { ApprovalsScreen } from './ApprovalsScreen'
import { BoardScreen } from './BoardScreen'
import { DeliverySettingsScreen } from './DeliverySettingsScreen'
import { IntegrationScreen } from './IntegrationScreen'
import { PlanReviewScreen } from './PlanReviewScreen'
import { ProfilesScreen } from './ProfilesScreen'
import { ProjectsScreen } from './ProjectsScreen'
import { ReportScreen } from './ReportScreen'
import { TaskDetailScreen } from './TaskDetailScreen'

interface AgentWorkspaceViewProps {
  tab: AgentTab
  onTab: (tab: AgentTab) => void
  selection: AgentSelection
  onSelection: (selection: AgentSelection) => void
}

/** Screens whose data comes from task-W channels; used for the availability notice. */
const TAB_CHANNELS: Partial<Record<AgentTab, WChannel[]>> = {
  task: ['forge:task:get-detail', 'forge:task:get-diff', 'forge:task:get-logs'],
  integration: ['forge:integration:get', 'forge:integration:get-diff', 'forge:merge:get', 'forge:merge:approve', 'forge:merge:execute', 'forge:merge:reject'],
  approvals: ['forge:approval:history'],
  report: ['forge:report:get'],
  'delivery-settings': [
    'forge:verification:get-profile',
    'forge:verification:save-profile',
    'forge:verification:approve-profile',
    'forge:settings:get-default-model',
    'forge:settings:set-default-model',
  ],
}

export function AgentWorkspaceView({ tab, onTab, selection, onSelection }: AgentWorkspaceViewProps) {
  useForgeEventSubscription()

  const nav: AgentNav = useMemo(
    () => ({
      selection,
      selectProject: (projectId) => onSelection({ projectId, workflowId: projectId === selection.projectId ? selection.workflowId : null, taskId: projectId === selection.projectId ? selection.taskId : null }),
      selectWorkflow: (workflowId, next) => {
        onSelection({ ...selection, workflowId, taskId: workflowId === selection.workflowId ? selection.taskId : null })
        if (next) onTab(next)
      },
      selectTask: (taskId, next) => {
        onSelection({ ...selection, taskId })
        if (next) onTab(next)
      },
      go: onTab,
    }),
    [onSelection, onTab, selection]
  )

  const bridge = forgeClient.bridgeAvailable()
  const missing = (TAB_CHANNELS[tab] ?? []).filter((channel) => !forgeClient.isAvailable(channel))
  const missingAll = (Object.keys(W_CHANNELS) as WChannel[]).filter((channel) => !forgeClient.isAvailable(channel))

  return (
    <section className="view ag-view" aria-label="Agent workspace">
      <header className="view-header ag-header">
        <h1 className="view-title">Agents</h1>
        <span className="view-sub">
          {selection.workflowId ? `workflow ${shortId(selection.workflowId)}` : 'no workflow selected'}
          {selection.taskId ? ` · task ${shortId(selection.taskId)}` : ''}
        </span>
      </header>
      <nav className="ag-tabs" aria-label="Agent workspace sections">
        {AGENT_TABS.map((item) => {
          const blocked = (item.needs === 'workflow' && !selection.workflowId) || (item.needs === 'task' && !selection.taskId)
          return (
            <button
              key={item.id}
              type="button"
              className={`ag-tab${tab === item.id ? ' active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => onTab(item.id)}
              title={blocked ? `Select a ${item.needs} first` : item.label}
            >
              {item.label}
            </button>
          )
        })}
      </nav>
      <div className="view-body ag-body">
        {!bridge ? (
          <NotAvailable what="The Forge desktop bridge is missing (browser preview). Launch the Electron app to use the Agent Workspace." />
        ) : (
          <>
            {missing.length > 0 ? (
              <NotAvailable what={`This screen needs backend channels this build does not expose: ${missing.join(', ')}.`} />
            ) : null}
            {tab === 'projects' ? <ProjectsScreen nav={nav} /> : null}
            {tab === 'plan' ? <PlanReviewScreen nav={nav} /> : null}
            {tab === 'profiles' ? <ProfilesScreen /> : null}
            {tab === 'board' ? <BoardScreen nav={nav} /> : null}
            {tab === 'task' ? <TaskDetailScreen nav={nav} /> : null}
            {tab === 'integration' ? <IntegrationScreen nav={nav} /> : null}
            {tab === 'approvals' ? <ApprovalsScreen nav={nav} /> : null}
            {tab === 'report' ? <ReportScreen nav={nav} /> : null}
            {tab === 'delivery-settings' ? <DeliverySettingsScreen nav={nav} /> : null}
            {missingAll.length > 0 && tab === 'projects' ? (
              <p className="ag-muted ag-small ag-footnote">
                {missingAll.length} of {Object.keys(W_CHANNELS).length} verification/integration/report channels are not exposed by this build; their screens show an explicit notice.
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
