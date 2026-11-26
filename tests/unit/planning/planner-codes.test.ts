/**
 * Review BC MAJOR-1: planner failure diagnostics that may be persisted,
 * emitted or sent over IPC are model-free (schema path + zod code, or fixed
 * categories); the human-readable issues may quote model output.
 */
import { describe, expect, it } from 'vitest'
import { parsePlannerOutput } from '../../../electron/planning/planner-io'
import { DEFAULT_PLANNING_CONFIG } from '../../../electron/planning/planning-config'

const CANARY = 'CANARY_9b1d'
const GOAL = 'Ship it'

function task(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: 'T',
    objective: 'O',
    description: '',
    taskType: 'coding',
    dependencies: [],
    priority: 0,
    suggestedRole: 'backend',
    fileOwnership: [],
    expectedOutput: '',
    acceptanceCriteria: ['ok'],
    ...extra,
  }
}

function parse(output: unknown) {
  const result = parsePlannerOutput({
    goal: GOAL,
    workflowId: 'w1',
    createdAt: 1,
    config: DEFAULT_PLANNING_CONFIG,
    rawOutput: typeof output === 'string' ? output : JSON.stringify(output),
    truncated: false,
  })
  if (result.ok) throw new Error('expected a parse failure')
  return result.error
}

describe('planner parse codes are model-free', () => {
  it('an unrecognized model-chosen key: issues quote it, codes do not', () => {
    const error = parse({ goal: GOAL, tasks: [task('a', { [CANARY]: 1 })] })
    expect(error.issues.join(' ')).toContain(CANARY)
    expect(error.codes).toEqual(['tasks.0: unrecognized_keys'])
  })

  it('invalid values chosen by the model: codes carry path + code only', () => {
    const error = parse({ goal: GOAL, tasks: [task('a', { taskType: CANARY, suggestedRole: `${CANARY} X` })] })
    expect(JSON.stringify(error.codes)).not.toContain(CANARY)
    expect(error.codes).toEqual(expect.arrayContaining(['tasks.0.taskType: invalid_value']))
  })

  it('dependency problems map to fixed categories without task ids', () => {
    const missing = parse({ goal: GOAL, tasks: [task(`${CANARY}-a`, { dependencies: [`${CANARY}-zz`] })] })
    expect(missing.codes).toEqual(['tasks.dependencies: missing_dependency'])
    const cycle = parse({ goal: GOAL, tasks: [task(`${CANARY}-a`, { dependencies: [`${CANARY}-b`] }), task(`${CANARY}-b`, { dependencies: [`${CANARY}-a`] })] })
    expect(cycle.codes).toEqual(['tasks.dependencies: dependency_cycle'])
    expect(JSON.stringify([missing.codes, cycle.codes])).not.toContain(CANARY)
  })

  it('fixed-reason failures carry a fixed code', () => {
    expect(parse(`not json ${CANARY}`).codes).toEqual(['output: malformed_json'])
    expect(parse({ goal: `${CANARY}`, tasks: [task('a')] }).codes).toEqual(['goal: goal_mismatch'])
  })
})
