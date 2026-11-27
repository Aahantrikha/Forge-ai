import { AGENT_TABS, type AgentTab } from '../../app/agent-workspace'

/** Sidebar for the Agents view: the same sections as the tab bar. */
export function AgentsSidebar({ tab, onTab }: { tab: AgentTab; onTab: (tab: AgentTab) => void }) {
  return (
    <div className="ag-sidebar">
      <div className="ag-sidebar-title">Agent workspace</div>
      <ul>
        {AGENT_TABS.map((item) => (
          <li key={item.id}>
            <button type="button" className={`ag-sidebar-item${tab === item.id ? ' active' : ''}`} aria-current={tab === item.id ? 'page' : undefined} onClick={() => onTab(item.id)}>
              {item.label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
