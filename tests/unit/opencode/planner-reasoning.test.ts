/**
 * M5.2-H regression (found by the real create-plan run): reasoning-capable
 * models stream their reasoning as `message.part.delta` events of a
 * `reasoning` part. For a planner session that text is not part of the
 * answer (strict JSON); it must not be emitted as answer text. Chat and
 * worker sessions are unchanged.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { FakeRuntime } from './fake-opencode'

let base: string
let runtime: FakeRuntime
let adapter: OpencodeAdapter
let events: AgentEvent[]

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reasoning-')))
  fs.mkdirSync(path.join(base, 'workspace'))
  runtime = new FakeRuntime(path.join(base, 'opencode'))
  events = []
  adapter = new OpencodeAdapter((event) => events.push(event), runtime.asRuntime(), { streamReadyTimeoutMs: 150, streamRetryMs: 20 })
})

afterEach(async () => {
  await adapter.dispose()
  fs.rmSync(base, { recursive: true, force: true })
})

function stream(directory: string, sessionID: string): void {
  runtime.server.emit(directory, {
    type: 'message.part.updated',
    properties: { sessionID, part: { id: 'prt_reason', type: 'reasoning', sessionID, text: '' } },
  })
  runtime.server.emit(directory, {
    type: 'message.part.delta',
    properties: { sessionID, messageID: 'msg', partID: 'prt_reason', field: 'text', delta: 'We need produce JSON. ' },
  })
  runtime.server.emit(directory, {
    type: 'message.part.updated',
    properties: { sessionID, part: { id: 'prt_text', type: 'text', sessionID, text: '' } },
  })
  runtime.server.emit(directory, {
    type: 'message.part.delta',
    properties: { sessionID, messageID: 'msg', partID: 'prt_text', field: 'text', delta: '{"ok":true}' },
  })
}

function textOf(sessionId: string): string {
  return events.map((event) => (event.type === 'text_delta' && event.sessionId === sessionId ? event.delta : '')).join('')
}

describe('OpencodeAdapter: planner answer text excludes reasoning', () => {
  it('drops reasoning-part deltas for a planner session', async () => {
    const workspace = path.join(base, 'workspace')
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'planner', workflowId: 'w1' })
    const directory = runtime.mediator.getBinding(session.id)!.directory
    stream(directory, session.id)
    expect(textOf(session.id)).toBe('{"ok":true}')
  })

  it('leaves chat sessions unchanged', async () => {
    const workspace = path.join(base, 'workspace')
    const session = await adapter.createSession({ workspacePath: workspace, executionProfile: 'chat' })
    const directory = runtime.mediator.getBinding(session.id)!.directory
    stream(directory, session.id)
    expect(textOf(session.id)).toBe('We need produce JSON. {"ok":true}')
  })
})
