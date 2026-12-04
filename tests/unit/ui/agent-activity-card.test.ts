import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentToolActivity } from '../../../src/shared/agent'
import { AgentActivityCard } from '../../../src/components/AgentActivityCard'

const activity: AgentToolActivity = {
  id: 'activity-1',
  toolType: 'read_file',
  title: 'Read src/main.ts',
  detail: 'export const main = true',
  status: 'completed',
  startedAt: 1,
}

describe('AgentActivityCard', () => {
  it('renders expandable activity as a focusable native button controlling its details', () => {
    const markup = renderToStaticMarkup(createElement(AgentActivityCard, { activity }))
    const controls = markup.match(/aria-controls="([^"]+)"/)?.[1]

    expect(markup).toContain('<button type="button" class="agent-activity-header clickable" aria-expanded="false"')
    expect(controls).toBeTruthy()
    expect(markup).toContain(`id="${controls}" class="activity-details" hidden=""`)
    expect(markup).toContain('Read src/main.ts')
  })

  it('keeps activity without detail out of the tab order', () => {
    const markup = renderToStaticMarkup(createElement(AgentActivityCard, {
      activity: { ...activity, detail: undefined },
    }))

    expect(markup).toContain('<div class="agent-activity-header">')
    expect(markup).not.toContain('<button')
    expect(markup).not.toContain('aria-expanded')
    expect(markup).not.toContain('activity-chevron')
  })
})
