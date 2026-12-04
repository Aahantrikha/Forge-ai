import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { redact, StructuredLogger } from '../../../electron/observability/logger'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function tempLogFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-log-'))
  dirs.push(dir)
  return path.join(dir, 'forge.log')
}

describe('redact', () => {
  it('redacts provider keys and bearer tokens in strings', () => {
    expect(redact('key sk-abcdefgh1234')).toBe('key ***REDACTED***')
    expect(redact('Authorization: Bearer abcdefgh1234')).toContain('***REDACTED***')
  })

  it('redacts named secret fields recursively', () => {
    const result = redact({ apiKey: 'sk-abcdefgh1234', nested: { password: 'hunter22' }, safe: 1 })
    expect(result).toEqual({ apiKey: '***REDACTED***', nested: { password: '***REDACTED***' }, safe: 1 })
  })
})

describe('StructuredLogger', () => {
  it('rotates a log on reopen and replaces the previous backup', () => {
    const file = tempLogFile()
    fs.writeFileSync(file + '.1', 'older generation')
    const existing = Buffer.alloc(5 * 1024 * 1024 - 150, 32)
    fs.writeFileSync(file, existing)
    const logger = new StructuredLogger(file)
    logger.info('workspace:selected', { name: '界'.repeat(64) })
    logger.info('workspace:closed')

    expect(fs.readFileSync(file + '.1').equals(existing)).toBe(true)
    const events = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).event)
    expect(events).toEqual(['workspace:selected', 'workspace:closed'])
  })

  it('keeps a small valid diagnostic record when a single event is oversized', () => {
    const file = tempLogFile()
    const logger = new StructuredLogger(file)
    logger.warn('provider:failed', { detail: '界'.repeat(30000), timestamp: 'overridden' })
    const line = fs.readFileSync(file, 'utf8')
    const record = JSON.parse(line)
    expect(record.event).toBe('provider:failed')
    expect(record.timestamp).not.toBe('overridden')
    expect(record.omittedEntryBytes).toBeGreaterThan(90000)
    expect(line.length).toBeLessThan(512)
    expect(record.detail).toBeUndefined()
  })

  it('writes newline-delimited JSON with redacted fields', () => {
    const file = tempLogFile()
    const logger = new StructuredLogger(file)
    logger.info('workflow:started', { workflowId: 'wf-1', apiKey: 'sk-abcdefgh1234' })
    logger.error('command:failed', { exitCode: 1 })

    const lines = fs.readFileSync(file, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ event: 'workflow:started', level: 'info', workflowId: 'wf-1', apiKey: '***REDACTED***' })
    expect(lines[1]).toMatchObject({ event: 'command:failed', level: 'error', exitCode: 1 })
    expect(typeof lines[0]?.timestamp).toBe('string')
  })
})
