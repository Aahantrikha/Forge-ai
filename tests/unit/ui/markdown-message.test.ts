import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownMessage } from '../../../src/components/MarkdownMessage'

describe('MarkdownMessage', () => {
  it('renders delivery report markdown tables as accessible tables and unescapes cell pipes', () => {
    const markup = renderToStaticMarkup(createElement(MarkdownMessage, {
      content: [
        '## Tasks',
        '',
        '| Task | Status | Assignment |',
        '|---|---|---|',
        '| Build API \\| docs | completed | backend@2 |',
      ].join('\n'),
    }))

    expect(markup).toContain('<table class="ag-table markdown-table">')
    expect(markup).toContain('<th scope="col">Task</th>')
    expect(markup).toContain('<td>Build API | docs</td>')
    expect(markup).toContain('<td>completed</td>')
    expect(markup).not.toContain('|---|---|---|')
  })
})
