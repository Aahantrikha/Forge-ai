import { describe, expect, it } from 'vitest'
import { assertRendererAgentAccess } from '../../../electron/ipc/legacy-agent-access'
import { withExecutionFixture } from '../execution/helpers'

describe('legacy renderer agent access', () => {
  it('denies pipeline workers and verifiers while preserving ad hoc runtime access', async () => {
    await withExecutionFixture(async (fixture) => {
      const agents = fixture.repositories.agents
      const record = {
        workflowId: fixture.workflow.id,
        systemInstructions: 'test fixture',
        modelConfig: { providerId: 'opencode', modelId: 'test-model' },
        filesystemPermissions: { roots: [fixture.root], writableOwnership: [] },
        workingDirectory: fixture.root,
      }
      const verifier = agents.create({ ...record, role: 'verifier' })
      const adHoc = agents.create({ ...record, role: 'qa' })
      for (const id of [fixture.agent.id, verifier.id]) {
        expect(() => assertRendererAgentAccess(agents, id)).toThrow(expect.objectContaining({ code: 'PERMISSION_DENIED' }))
      }
      expect(() => assertRendererAgentAccess(agents, adHoc.id)).not.toThrow()
    })
  })
})
