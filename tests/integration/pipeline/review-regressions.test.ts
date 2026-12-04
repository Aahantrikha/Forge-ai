/**
 * Ported from the independent W review (./.forge-docs/reviewer-test-W.ts.md).
 * The five defect scenarios are kept; assertions on the two B1 scenarios are
 * updated to the lead's decided contract (oversized argv is rejected by main
 * before any dialog instead of being approved and partially displayed).
 * Everything runs through production components over a temp repo / temp DB.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ForgeEvent, ProjectView, VerificationProfileView } from '../../../src/shared/domain'
import { IpcChannels } from '../../../src/shared/ipc'
import { AgentActivityRouter } from '../../../electron/ipc/agent-activity'
import { createDialogConfirmation, type HumanConfirmationRequest } from '../../../electron/orchestration/human-confirmation'
import { hashVerificationCommands } from '../../../electron/verification/verification-profile-service'
import { PipelineHarness, plannerOutput } from './pipeline-harness'

/** What the production native dialog would actually display for a captured request. */
async function shownByNativeDialog(request: HumanConfirmationRequest): Promise<{ message: string; detail: string }> {
  let shown: { message: string; detail: string } = { message: '', detail: '' }
  const confirmation = createDialogConfirmation<null>(
    async (options) => {
      shown = { message: String(options.message), detail: String(options.detail ?? '') }
      return { response: 1 } // Cancel: only capture what is displayed
    },
    () => null
  )
  await confirmation.confirm(request)
  return shown
}

describe('REVIEW W B1: verification-profile approval must show the exact commands it approves', () => {
  let h: PipelineHarness
  let projectId: string

  beforeEach(async () => {
    h = await PipelineHarness.create()
    const project = await h.invoke<ProjectView>(IpcChannels.projectRegister)
    projectId = project.id
    h.plannerText = plannerOutput('Anchor', [{ id: 'one', title: 'One', fileOwnership: ['src/one/**'] }])
    await h.invoke(IpcChannels.workflowCreatePlan, { projectId, goal: 'Anchor' })
  })
  afterEach(async () => {
    await h.dispose()
  })

  it('an argument beyond the display-safe bound is rejected before any dialog', async () => {
    const hidden = '--require=./HIDDEN_PAYLOAD.js'
    const commands = [{ command: 'node', args: [`--title=${'verification-run-'.repeat(30)}`, hidden, 'check.js'], timeoutMs: 30_000 }]
    const error = await h.expectIpcError(h.invoke(IpcChannels.verificationSaveProfile, { projectId, commands }), 'INVALID_ARGUMENT')
    expect(JSON.stringify(error.details)).toMatch(/too_big|custom/)
    expect(h.confirmations).toHaveLength(0)
    expect(h.stack.services.verificationProfiles.getApproved(projectId)).toBeNull()
  })

  it('a profile with more commands than can be shown is rejected before any dialog', async () => {
    const filler = (index: number) => [`--title=${`suite-${index}-`.repeat(40).slice(0, 360)}`, 'check.js']
    const commands = Array.from({ length: 19 }, (_, index) => ({ command: 'node', args: filler(index), timeoutMs: 30_000 }))
    commands.push({ command: 'node', args: ['--require=./LAST_COMMAND_PAYLOAD.js', 'check.js'], timeoutMs: 30_000 })
    await h.expectIpcError(h.invoke(IpcChannels.verificationSaveProfile, { projectId, commands }), 'INVALID_ARGUMENT')
    expect(h.confirmations).toHaveLength(0)
    expect(h.stack.services.verificationProfiles.getApproved(projectId)).toBeNull()
  })

  it('a fully displayable profile shows every argument and the canonical hash before approval', async () => {
    const hidden = '--require=./HIDDEN_PAYLOAD.js'
    const commands = [{ command: 'node', args: ['--test', hidden, 'check.js'], timeoutMs: 30_000 }]
    const saved = await h.invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, { projectId, commands })
    h.confirmAnswer = true
    expect(await h.invoke(IpcChannels.verificationApproveProfile, { projectId, version: saved.version })).toMatchObject({ approved: true })
    const request = h.confirmations.at(-1)!
    expect(request.kind).toBe('approve_verification_profile')
    const shown = await shownByNativeDialog(request)
    expect(shown.detail).toContain(`"${hidden}"`)
    expect(shown.detail).toContain(`Commands sha256: ${hashVerificationCommands(projectId, saved.commands).slice(0, 16)}`)
    expect(h.stack.services.verificationProfiles.getApproved(projectId)!.commands[0].args).toContain(hidden)
  })

  it('a profile whose full detail exceeds the dialog bound is refused, not truncated', async () => {
    // 12 commands x ~505 chars each is within the per-line schema bound but
    // exceeds the native dialog's 6000-char detail bound.
    const arg = 'x'.repeat(19)
    const commands = Array.from({ length: 12 }, () => ({ command: 'node', args: Array.from({ length: 22 }, () => arg), timeoutMs: 30_000 }))
    const saved = await h.invoke<VerificationProfileView>(IpcChannels.verificationSaveProfile, { projectId, commands })
    const error = await h.expectIpcError(h.invoke(IpcChannels.verificationApproveProfile, { projectId, version: saved.version }), 'INVALID_ARGUMENT')
    expect(error.message).toContain('profile too large to confirm')
    expect(h.confirmations).toHaveLength(0)
    expect(saved.status).toBe('pending_approval')
  })
})

describe('REVIEW W B2: agent:activity redaction must not depend on chunk boundaries', () => {
  const worker = { providerId: 'opencode', agentId: 'agent-1', workflowId: 'w1', taskId: 't1', sessionId: 'worker-session' }
  const TOKEN_TAIL = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LmNbVc'
  const TOKEN = `ghp_${TOKEN_TAIL}`

  function router(activity: ForgeEvent[]) {
    return new AgentActivityRouter({ sendActivity: (event) => activity.push(event), sendChat: () => undefined, flushMs: 100 })
  }

  function chunks(value: string, count: number): string[] {
    const size = Math.ceil(value.length / count)
    return Array.from({ length: count }, (_, index) => value.slice(index * size, (index + 1) * size)).filter(Boolean)
  }

  it('a GitHub token split across two flush windows never leaks its tail', () => {
    vi.useFakeTimers()
    try {
      const activity: ForgeEvent[] = []
      const r = router(activity)
      r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: `export GITHUB_TOKEN ${TOKEN.slice(0, 7)}` })
      vi.advanceTimersByTime(150)
      r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: `${TOKEN.slice(7)} done` })
      vi.advanceTimersByTime(150)
      r.dispose()
      const texts = activity.map((event) => String(event.payload.text)).join('\n')
      expect(texts).not.toContain(TOKEN)
      expect(texts).not.toContain(TOKEN.slice(7))
    } finally {
      vi.useRealTimers()
    }
  })

  it('a GitHub token split across three flush windows never leaks its tail', () => {
    vi.useFakeTimers()
    try {
      const activity: ForgeEvent[] = []
      const r = router(activity)
      const pieces = chunks(TOKEN, 3)
      r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: `export GITHUB_TOKEN ${pieces[0]}` })
      vi.advanceTimersByTime(150)
      r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: pieces[1] })
      vi.advanceTimersByTime(150)
      r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: `${pieces[2]} done` })
      vi.advanceTimersByTime(150)
      r.dispose()
      const texts = activity.map((event) => String(event.payload.text)).join('\n')
      expect(texts).not.toContain(TOKEN)
      expect(texts, 'the middle piece must not leak').not.toContain(pieces[1])
      expect(texts, 'the tail must not leak').not.toContain(TOKEN.slice(-16))
    } finally {
      vi.useRealTimers()
    }
  })

  it('the rolling buffer cut never drops a prefix so a token tail becomes visible', () => {
    vi.useFakeTimers()
    try {
      const activity: ForgeEvent[] = []
      const r = router(activity)
      r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: `${TOKEN} ${'f'.repeat(1979)}` })
      vi.advanceTimersByTime(150)
      r.dispose()
      const texts = activity.map((event) => String(event.payload.text)).join('\n')
      expect(texts).not.toContain(TOKEN_TAIL.slice(-20))
    } finally {
      vi.useRealTimers()
    }
  })

  it('redacts every supported secret prefix split across ten flush windows', () => {
    vi.useFakeTimers()
    try {
      const secrets = [
        `ghp_${TOKEN_TAIL}`,
        `github_pat_${TOKEN_TAIL}`,
        `sk-${TOKEN_TAIL}`,
        `sk-ant-${TOKEN_TAIL}`,
        `AKIA${'ABCDEFGH12345678'}`,
        `xoxb-${TOKEN_TAIL}`,
        `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqh'.repeat(3)}\n-----END PRIVATE KEY-----`,
      ]
      for (const secret of secrets) {
        const activity: ForgeEvent[] = []
        const r = router(activity)
        for (const piece of chunks(secret, 10)) {
          r.route({ ...worker, type: 'text_delta', messageId: 'm', delta: piece })
          vi.advanceTimersByTime(150)
        }
        r.dispose()
        const texts = activity.map((event) => String(event.payload.text)).join('\n')
        expect(texts, secret.slice(0, 12)).not.toContain(secret)
        expect(texts, secret.slice(0, 12)).not.toContain(secret.slice(Math.max(0, secret.length - 20)))
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('REVIEW W M1: clean shutdown must run on every quit path', () => {
  it('main.ts runs shutdown() on before-quit (menu Quit / Ctrl+Q never emits window-all-closed)', () => {
    const main = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8')
    expect(main).toMatch(/role: 'quit'/)
    expect(main).toMatch(/app\.on\(\s*'before-quit'[\s\S]{0,400}shutdown\(/)
    expect(main).toMatch(/app\.exit\(\)/)
  })
})
