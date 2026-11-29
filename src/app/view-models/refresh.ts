/**
 * Maps a forge:event onto the data keys that must be re-read. Keys are plain
 * strings so the refresh hub can throttle each one independently:
 *
 *   workflows            workflow list (+ project list)
 *   workflow:<id>        workflow detail + its task list (board)
 *   plan:<id>            plan read model (tasks, assignments, approval gates)
 *   policy:<id>|global   assignment policy
 *   task:<id>            task detail (attempts, verification, reviews)
 *   logs:<id>            task logs
 *   agents:<wf>          agent instances of a workflow (model id per task)
 *   integration:<wf>     integration run (+ diff)
 *   merge:<wf>           merge proposal / approval
 *   approvals            approval history
 *   report:<wf>          delivery report
 *   profiles             agent profile list / versions
 */

export interface RefreshEventLike {
  type: string
  workflowId?: string | null
  taskId?: string | null
  agentId?: string | null
  payload?: Record<string, unknown> | null
}

function payloadString(event: RefreshEventLike, key: string): string | null {
  const value = event.payload?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function refreshKeysForEvent(event: RefreshEventLike): string[] {
  const keys = new Set<string>()
  const wf = event.workflowId ?? payloadString(event, 'workflowId')
  const task = event.taskId ?? payloadString(event, 'taskId')
  const [domain, action = ''] = event.type.split(':')

  switch (domain) {
    case 'workflow':
      keys.add('workflows')
      if (wf) {
        keys.add(`workflow:${wf}`)
        keys.add(`plan:${wf}`)
        if (action === 'completed' || action === 'failed' || action === 'cancelled') keys.add(`report:${wf}`)
      }
      break
    case 'task':
      if (wf) {
        keys.add(`workflow:${wf}`)
        keys.add(`plan:${wf}`)
      }
      if (task) keys.add(`task:${task}`)
      break
    case 'assignment':
      if (action === 'policy_updated') {
        const scope = payloadString(event, 'scope')
        keys.add(scope === 'global' || !wf ? 'policy:global' : `policy:${wf}`)
      } else if (wf) {
        keys.add(`plan:${wf}`)
        keys.add(`workflow:${wf}`)
      }
      if (task) keys.add(`task:${task}`)
      break
    case 'profile':
      keys.add('profiles')
      break
    case 'agent':
      if (action === 'activity') break // streamed into the activity feed, no re-read
      if (wf) {
        keys.add(`agents:${wf}`)
        keys.add(`workflow:${wf}`)
      }
      if (task) keys.add(`task:${task}`)
      break
    case 'message':
      if (wf) keys.add(`workflow:${wf}`)
      if (task) keys.add(`task:${task}`)
      break
    case 'verification':
      if (task) keys.add(`task:${task}`)
      if (wf) {
        keys.add(`workflow:${wf}`)
        if (!task) keys.add(`integration:${wf}`)
      }
      break
    case 'integration':
      if (wf) {
        keys.add(`integration:${wf}`)
        keys.add(`merge:${wf}`)
        keys.add(`workflow:${wf}`)
        keys.add('workflows')
      }
      break
    case 'merge':
      if (wf) {
        keys.add(`merge:${wf}`)
        keys.add(`integration:${wf}`)
        keys.add(`workflow:${wf}`)
        keys.add(`report:${wf}`)
        keys.add('workflows')
      }
      keys.add('approvals')
      break
    case 'approval':
      keys.add('approvals')
      if (wf) {
        keys.add(`plan:${wf}`)
        keys.add(`merge:${wf}`)
      }
      break
    case 'execution':
    case 'command':
      if (task) keys.add(`logs:${task}`)
      if (task && action !== 'output' && action !== 'started') keys.add(`task:${task}`)
      break
    case 'worktree':
    case 'checkpoint':
    case 'artifact':
      if (task) keys.add(`task:${task}`)
      break
    default:
      break
  }
  return [...keys]
}
