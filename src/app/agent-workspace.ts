/** Agent Workspace navigation model (tabs inside the "Agents" view). */

import type { ProjectView, Workflow } from '../shared/domain'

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

/** Keep a still-valid selection; otherwise choose the most recently used row. */
export function defaultProjectSelection(
  projects: readonly Pick<ProjectView, 'id' | 'lastOpenedAt'>[],
  selectedId: string | null
): string | null {
  if (selectedId && projects.some((project) => project.id === selectedId)) return selectedId
  return [...projects].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0]?.id ?? null
}

/** Apply the default-project decision, including clearing an invalid selection. */
export function reconcileProjectSelection(
  projects: readonly Pick<ProjectView, 'id' | 'lastOpenedAt'>[],
  selectedId: string | null,
  select: (projectId: string | null) => void
): void {
  const nextId = defaultProjectSelection(projects, selectedId)
  if (nextId !== selectedId) select(nextId)
}

/** Keep a still-valid selection; otherwise choose the newest workflow. */
export function defaultWorkflowSelection(
  workflows: readonly Pick<Workflow, 'id' | 'createdAt'>[],
  selectedId: string | null
): string | null {
  if (selectedId && workflows.some((workflow) => workflow.id === selectedId)) return selectedId
  return [...workflows].sort((a, b) => b.createdAt - a.createdAt)[0]?.id ?? null
}

/** Apply the default-workflow decision, including clearing an invalid selection. */
export function reconcileWorkflowSelection(
  workflows: readonly Pick<Workflow, 'id' | 'createdAt'>[],
  selectedId: string | null,
  select: (workflowId: string | null) => void
): void {
  const nextId = defaultWorkflowSelection(workflows, selectedId)
  if (nextId !== selectedId) select(nextId)
}
