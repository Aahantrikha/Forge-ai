import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createForgeContext, disposeForgeContext } from '../../../electron/context'
import { ModelGateway } from '../../../electron/models/model-gateway'
import { ProviderRegistry } from '../../../electron/models/provider-registry'
import { FakeProviderAdapter } from './fake-provider'

describe('model session resume after restart', () => {
  it('rehydrates a persisted provider session so a reopened chat can continue', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-resume-'))
    const firstContext = createForgeContext(dir)
    const firstRegistry = new ProviderRegistry()
    const firstGateway = new ModelGateway(
      firstRegistry,
      firstContext.repositories.modelSessions,
      firstContext.events,
      firstContext.logger
    )
    firstRegistry.register(new FakeProviderAdapter('opencode', () => undefined))

    let providerSessionId = ''
    try {
      const session = await firstGateway.createSession({
        providerId: 'opencode',
        workspacePath: 'C:\\repo\\demo',
        modelId: 'opencode/big-pickle',
        title: 'Resume me',
      })
      providerSessionId = session.providerSessionId
      expect(firstContext.repositories.modelSessions.getResumeContext(providerSessionId)).toMatchObject({
        providerId: 'opencode',
        workspacePath: 'C:\\repo\\demo',
      })
    } finally {
      await firstGateway.dispose()
      disposeForgeContext(firstContext)
    }

    const secondContext = createForgeContext(dir)
    const secondRegistry = new ProviderRegistry()
    const secondGateway = new ModelGateway(
      secondRegistry,
      secondContext.repositories.modelSessions,
      secondContext.events,
      secondContext.logger
    )
    const secondProvider = new FakeProviderAdapter('opencode', () => undefined)
    secondRegistry.register(secondProvider)
    try {
      const session = await secondGateway.submitPrompt({
        sessionId: providerSessionId,
        providerId: 'opencode',
        prompt: 'continue after restart',
        workspacePath: 'C:\\repo\\demo',
      })
      expect(session.providerSessionId).toBe(providerSessionId)
      expect(secondProvider.submitCalls).toHaveLength(1)
      expect(secondProvider.submitCalls[0]).toMatchObject({
        sessionId: providerSessionId,
        prompt: 'continue after restart',
      })
    } finally {
      await secondGateway.dispose()
      disposeForgeContext(secondContext)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
