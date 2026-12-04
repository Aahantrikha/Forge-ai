import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { normalizeCheck } from '../../../src/app/view-models/contract'
import { ChecksTable } from '../../../src/views/agents/TaskDetailScreen'

describe('verification command details', () => {
  it('shows saved errors and skip reasons in the shared Task Detail and Integration checks table', () => {
    const check = normalizeCheck({
      id: 'check-1',
      kind: 'command',
      name: 'tests',
      status: 'failed',
      details: {
        command: 'npm test',
        error: 'Process exited unexpectedly',
        reason: 'The verification runner could not collect a result',
      },
    })
    const markup = renderToStaticMarkup(createElement(ChecksTable, { checks: [check] }))

    expect(check.outputExcerpt).toBe(
      'Error: Process exited unexpectedly\nReason: The verification runner could not collect a result'
    )
    expect(markup).toContain('<th>Output / details</th>')
    expect(markup).toContain('Error: Process exited unexpectedly')
    expect(markup).toContain('Reason: The verification runner could not collect a result')
  })

  it('keeps actual output ahead of diagnostic fallbacks', () => {
    expect(normalizeCheck({
      name: 'tests',
      status: 'failed',
      details: { error: 'failed to start', reason: 'permission denied', output: 'test output' },
    }).outputExcerpt).toBe('test output')
  })
})
