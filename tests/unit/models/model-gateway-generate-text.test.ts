import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import { createForgeContext, disposeForgeContext, type ForgeContext } from '../../../electron/context'
import { ModelGateway, type GatewaySession, type ModelGatewayConfig } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { FakeProviderAdapter, type FakeProviderBehavior } from './fake-provider'

interface Harness {
  context: ForgeContext
  dir: string
  gateway: ModelGateway
  events: AgentEvent[]
  provider(id: string, behavior?: FakeProviderBehavior): FakeProviderAdapter
  session(providerId: string): Promise<GatewaySession>
}

const harnesses: Harness[] = []

async function createHarness(config: ModelGatewayConfig = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-generate-text-'))
  const context = createForgeContext(dir)
  const events: AgentEvent[] = []
  const registry = new ProviderRegistry()
  const gateway = new ModelGateway(
    registry,
    context.repositories.modelSessions,
    context.events,
    context.logger,
    { ...config, eventSink: (event) => events.push(event) }
  )
  const harness: Harness = {
    context,
    dir,
    gateway,
    events,
    provider(id, behavior) {
      const provider = new FakeProviderAdapter(id, (event) => gateway.ingestProviderEvent(event), behavior)
      registry.register(provider)
      return provider
    },
    async session(providerId) {
      return gateway.createSession({
        providerId,
        workspacePath: `/workspace/${providerId}`,
        modelId: `${providerId}/free-model`,
      })
    },
  }
  harnesses.push(harness)
  return harness
}

function activeGenerationListeners(gateway: ModelGateway): number {
  return (gateway as unknown as { generationListeners: Set<unknown> }).generationListeners.size
}

function configuredSink(gateway: ModelGateway): (event: AgentEvent) => void {
  return (gateway as unknown as { eventSink: (event: AgentEvent) => void }).eventSink
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!
    await harness.gateway.dispose()
    disposeForgeContext(harness.context)
    fs.rmSync(harness.dir, { recursive: true, force: true })
  }
})

describe('ModelGateway.generateText', () => {
  it('collects text from the target session and resolves on done', async () => {
    const { gateway, provider, session, events } = await createHarness()
    provider('text-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitText(options.sessionId, 'hello ')
        adapter.emitText(options.sessionId, 'world')
        adapter.emitDone(options.sessionId)
      },
    })
    const target = await session('text-provider')

    const result = await gateway.generateText({ sessionId: target.id, prompt: 'say hello' })

    expect(result).toMatchObject({
      sessionId: target.id,
      providerId: 'text-provider',
      providerSessionId: target.providerSessionId,
      text: 'hello world',
      truncated: false,
    })
    expect(events.filter((event) => event.type === 'text_delta')).toHaveLength(2)
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('preserves the order of multiple text events', async () => {
    const { gateway, provider, session } = await createHarness()
    provider('ordered-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitText(options.sessionId, 'a')
        adapter.emitText(options.sessionId, 'b')
        adapter.emitText(options.sessionId, 'c')
        adapter.emitDone(options.sessionId)
      },
    })
    const target = await session('ordered-provider')

    const result = await gateway.generateText({ sessionId: target.id, prompt: 'ordered' })

    expect(result.text).toBe('abc')
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('ignores text and terminal events from unrelated sessions', async () => {
    const { gateway, provider, session, events } = await createHarness()
    let otherProviderSessionId = ''
    provider('filter-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitText(options.sessionId, 'target-1')
        adapter.emitText(otherProviderSessionId, 'UNRELATED')
        adapter.emitText(options.sessionId, 'target-2')
        adapter.emitDone(otherProviderSessionId)
        adapter.emitDone(options.sessionId)
      },
    })
    const target = await session('filter-provider')
    const other = await session('filter-provider')
    otherProviderSessionId = other.providerSessionId

    const result = await gateway.generateText({ sessionId: target.id, prompt: 'only target' })

    expect(result.text).toBe('target-1target-2')
    expect(events.filter((event) => event.type === 'text_delta').map((event) => event.delta)).toContain('UNRELATED')
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('uses done.fullText as the authoritative completion payload', async () => {
    const { gateway, provider, session } = await createHarness()
    provider('full-text-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitText(options.sessionId, 'partial')
        adapter.emitStatus(options.sessionId, 'idle')
        adapter.emitDone(options.sessionId, 'final answer')
      },
    })
    const target = await session('full-text-provider')

    const result = await gateway.generateText({ sessionId: target.id, prompt: 'finish' })

    expect(result.text).toBe('final answer')
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('bounds streamed and fullText output and marks it truncated', async () => {
    const { gateway, provider, session } = await createHarness()
    provider('stream-limit-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitText(options.sessionId, 'abcdefgh')
        adapter.emitText(options.sessionId, 'ijkl')
        adapter.emitDone(options.sessionId)
      },
    })
    provider('full-limit-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitDone(options.sessionId, '0123456789')
      },
    })
    const streamSession = await session('stream-limit-provider')
    const fullTextSession = await session('full-limit-provider')

    const streamed = await gateway.generateText({
      sessionId: streamSession.id,
      prompt: 'bounded stream',
      maxOutputBytes: 8,
    })
    const fullText = await gateway.generateText({
      sessionId: fullTextSession.id,
      prompt: 'bounded full text',
      maxOutputBytes: 8,
    })

    expect(streamed.text).toBe('abcdefgh')
    expect(streamed.truncated).toBe(true)
    expect(fullText.text).toBe('01234567')
    expect(fullText.truncated).toBe(true)
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('times out a stalled generation, cancels the provider session, and cleans up', async () => {
    const { gateway, provider, session } = await createHarness({ timeoutMs: 50, maxAttempts: 1 })
    const fake = provider('timeout-provider', {
      onPrompt: () => new Promise<void>(() => undefined),
    })
    const target = await session('timeout-provider')

    await expect(
      gateway.generateText({ sessionId: target.id, prompt: 'stalled', timeoutMs: 10 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' })

    expect(fake.cancelCalls).toContain(target.providerSessionId)
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('cancels the provider session on AbortSignal and cleans up', async () => {
    const { gateway, provider, session } = await createHarness({ timeoutMs: 200, maxAttempts: 1 })
    const fake = provider('abort-provider', {
      onPrompt: () => new Promise<void>(() => undefined),
    })
    const target = await session('abort-provider')
    const controller = new AbortController()

    const generation = gateway.generateText({
      sessionId: target.id,
      prompt: 'cancel me',
      signal: controller.signal,
    })
    await Promise.resolve()
    controller.abort()

    await expect(generation).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(fake.cancelCalls).toContain(target.providerSessionId)
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('rejects provider failures and terminal error statuses, then cleans up', async () => {
    const { gateway, provider, session } = await createHarness({ maxAttempts: 1 })
    provider('throw-provider', {
      onPrompt: () => {
        throw new Error('model exploded')
      },
    })
    const thrownSession = await session('throw-provider')
    await expect(gateway.generateText({ sessionId: thrownSession.id, prompt: 'throw' })).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      message: 'model exploded',
    })
    expect(activeGenerationListeners(gateway)).toBe(0)

    provider('error-event-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitError(options.sessionId, 'stream failed')
      },
    })
    const errorSession = await session('error-event-provider')
    await expect(gateway.generateText({ sessionId: errorSession.id, prompt: 'error event' })).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      message: 'stream failed',
    })
    expect(activeGenerationListeners(gateway)).toBe(0)

    provider('error-status-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitStatus(options.sessionId, 'error', 'status failed')
      },
    })
    const statusSession = await session('error-status-provider')
    await expect(gateway.generateText({ sessionId: statusSession.id, prompt: 'error status' })).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      message: 'status failed',
    })
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('treats a provider aborted status as a terminal cancellation', async () => {
    const { gateway, provider, session } = await createHarness()
    provider('abort-status-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitStatus(options.sessionId, 'aborted')
      },
    })
    const target = await session('abort-status-provider')

    await expect(gateway.generateText({ sessionId: target.id, prompt: 'abort status' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('does not replace or bypass the configured global event sink', async () => {
    const { gateway, provider, session, events } = await createHarness()
    const sinkBefore = configuredSink(gateway)
    provider('sink-provider', {
      onPrompt: (options, adapter) => {
        adapter.emitText(options.sessionId, 'forwarded')
        adapter.emitDone(options.sessionId)
      },
    })
    const target = await session('sink-provider')

    const result = await gateway.generateText({ sessionId: target.id, prompt: 'forward events' })

    expect(result.text).toBe('forwarded')
    expect(configuredSink(gateway)).toBe(sinkBefore)
    expect(events.map((event) => event.type)).toEqual(['text_delta', 'done'])
    expect(activeGenerationListeners(gateway)).toBe(0)
  })

  it('rejects invalid generation limits with INVALID_ARGUMENT', async () => {
    const { gateway, provider, session } = await createHarness()
    provider('limit-validation-provider')
    const target = await session('limit-validation-provider')

    await expect(
      gateway.generateText({ sessionId: target.id, prompt: 'bad timeout', timeoutMs: 0 })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      gateway.generateText({ sessionId: target.id, prompt: 'bad limit', maxOutputBytes: -1 })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(activeGenerationListeners(gateway)).toBe(0)
  })
})
