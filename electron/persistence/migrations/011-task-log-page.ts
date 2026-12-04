/** Composite lookups keep task log paging proportional to its 200-row page. */
export const TASK_LOG_PAGE_MIGRATION = `
CREATE INDEX IF NOT EXISTS idx_events_workflow_task_sequence ON events(workflow_id, task_id, sequence);
CREATE INDEX IF NOT EXISTS idx_events_workflow_task_attempt_sequence ON events(workflow_id, task_id, correlation_id, sequence);
`

export const MIGRATIONS = [{ version: 11, name: 'task-log-page', sql: TASK_LOG_PAGE_MIGRATION }] as const
