/** Agent Workspace navigation model (tabs inside the "Agents" view). */

export type AgentTab =
  | 'projects'
  | 'plan'
  | 'profiles'
  | 'board'
  | 'task'
  | 'integration'
  | 'approvals'
  | 'report'
  | 'delivery-settings'

export const AGENT_TABS: Array<{ id: AgentTab; label: string; needs: 'none' | 'workflow' | 'task' | 'project' }> = [
  { id: 'projects', label: 'Projects & Workflows', needs: 'none' },
  { id: 'plan', label: 'Plan Review', needs: 'workflow' },
  { id: 'profiles', label: 'Agent Profiles', needs: 'none' },
  { id: 'board', label: 'Execution', needs: 'workflow' },
  { id: 'task', label: 'Task Detail', needs: 'task' },
  { id: 'integration', label: 'Integration & Merge', needs: 'workflow' },
  { id: 'approvals', label: 'Approvals', needs: 'none' },
  { id: 'report', label: 'Delivery Report', needs: 'workflow' },
  { id: 'delivery-settings', label: 'Delivery Settings', needs: 'none' },
]

export interface AgentSelection {
  projectId: string | null
  workflowId: string | null
  taskId: string | null
}

export interface AgentNav {
  selection: AgentSelection
  selectProject: (projectId: string | null) => void
  selectWorkflow: (workflowId: string | null, tab?: AgentTab) => void
  selectTask: (taskId: string | null, tab?: AgentTab) => void
  go: (tab: AgentTab) => void
}
