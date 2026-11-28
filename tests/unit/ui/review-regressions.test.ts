/**
 * Independent QA review of task G (Agent Workspace UI).
 *
 * Tests named "[DEFECT]" are EXPECTED TO FAIL on forge/task/g-workspace-ui @ efd89b7:
 * each one demonstrates a finding in .forge-review.md. All other tests are
 * adversarial characterisation tests that currently pass.
 *
 * Ported verbatim from tests/review/g-workspace-ui.review.test.ts (forge/review/g @ 6413af5);
 * only import paths were changed. All [DEFECT] tests must now pass.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { toPublicForgeError } from '../../../electron/ipc/forge-errors'
import { validateArgs } from '../../../electron/ipc/validation'
import { encodeIpcError, rethrowIpcError } from '../../../src/shared/ipc-errors'
import {
  AgentProfileDefinitionSchema,
  ProfileCreateRequestSchema,
  parseAgentProfileDefinition,
  type AgentProfile,
  type AgentProfileDefinition,
} from '../../../src/shared/domain'
import { toUiError } from '../../../src/app/view-models/errors'
import { profileToForm, serverFieldErrors, validateProfileForm } from '../../../src/app/view-models/profile-form'
import { parseUnifiedDiff } from '../../../src/app/view-models/diff'
import { createKeyedThrottle, type Scheduler } from '../../../src/app/view-models/throttle'
import { BOARD_LANES, groupTasksByLane } from '../../../src/app/view-models/lanes'
import { activityFromEvent, appendActivity, ACTIVITY_FEED_LIMIT } from '../../../src/app/view-models/activity'
import { refreshKeysForEvent } from '../../../src/app/view-models/refresh'

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const VALID: AgentProfileDefinition = {
  name: 'Backend dev',
  role: 'backend-engineer',
  specialization: 'APIs',
  systemInstructions: 'Be careful.',
  skills: ['typescript', 'sql'],
  model: null,
  toolPermissions: ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file'],
  filesystem: { writableGlobs: ['src/**'], readOnly: false },
  budgets: { tokenBudget: 200_000, timeoutMs: 900_000, maxRetries: 1 },
  maxConcurrentInstances: 2,
}

function asProfile(definition: AgentProfileDefinition): AgentProfile {
  return { ...definition, id: 'custom:p1', version: 1, status: 'active', builtIn: false, createdAt: 1, updatedAt: 1 }
}

/** Simulates the real main -> preload -> renderer error path for an invalid profile:create. */
function realServerErrorFor(request: unknown): unknown {
  let thrown: unknown
  try {
    validateArgs(z.tuple([ProfileCreateRequestSchema]), [request], 'forge:profile:create')
  } catch (error) {
    thrown = error
  }
  expect(thrown, 'main must reject the request').toBeDefined()
  const encoded = encodeIpcError(toPublicForgeError(thrown))
  try {
    rethrowIpcError(encoded)
  } catch (rendererSide) {
    return rendererSide
  }
  throw new Error('unreachable')
}

class FakeScheduler implements Scheduler {
  now = 0
  private timers: Array<{ id: number; at: number; cb: () => void }> = []
  private next = 1
  setTimeout(cb: () => void, ms: number) {
    const id = this.next++
    this.timers.push({ id, at: this.now + ms, cb })
    return id
  }
  clearTimeout(handle: unknown) {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }
  advanceTo(t: number) {
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at)
      const due = this.timers[0]
      if (!due || due.at > t) break
      this.timers.shift()
      this.now = due.at
      due.cb()
    }
    this.now = t
  }
}

// ---------------------------------------------------------------------------
// F-1 server validation errors never reach the form fields
// ---------------------------------------------------------------------------

describe('profile form: server errors shown inline (spec screen 3)', () => {
  it('[DEFECT] a real main-side INVALID_ARGUMENT for profile:create maps onto the offending form field', () => {
    const bad = { definition: { ...VALID, name: 'x'.repeat(200) } }
    const rendererError = realServerErrorFor(bad)
    const ui = toUiError(rendererError)
    expect(ui.code).toBe('INVALID_ARGUMENT')
    // main sends details.issues as strings such as "[0].definition.name: too_big";
    // errors.ts only understands { path, message } objects, so this is always {}.
    expect(Object.keys(ui.fieldErrors).length).toBeGreaterThan(0)
    expect(serverFieldErrors(ui.fieldErrors).name).toBeDefined()
  })

  it('characterisation: the object-shaped issues used by the implementer test can never be produced by main', () => {
    const rendererError = realServerErrorFor({ definition: { ...VALID, role: 'NOT A ROLE' } }) as { details?: { issues?: unknown[] } }
    const issues = rendererError.details?.issues ?? []
    expect(issues.length).toBeGreaterThan(0)
    for (const issue of issues) expect(typeof issue).toBe('string')
  })
})

// ---------------------------------------------------------------------------
// F-2 merge approval result fails OPEN
// ---------------------------------------------------------------------------

async function loadClientWithMergeApprove(result: unknown) {
  vi.resetModules()
  vi.stubGlobal('window', { forgeAI: { merge: { approve: vi.fn(async () => result) } } })
  return (await import('../../../src/app/forge-client')).forgeClient
}

describe('forgeClient.approveMerge decision mapping', () => {
  it('[DEFECT] an unrecognised response from main is NOT reported to the user as an approval', async () => {
    for (const response of [undefined, null, {}, { status: 'pending' }, { status: 'rejected' }, { decision: 'declined' }]) {
      const client = await loadClientWithMergeApprove(response)
      const result = await client.approveMerge('w1')
      expect(result.approved, `response ${JSON.stringify(response)}`).toBe(false)
    }
  })

  it('characterisation: an explicit { approved: false } is reported as declined', async () => {
    const client = await loadClientWithMergeApprove({ approved: false, reason: 'user_declined' })
    expect(await client.approveMerge('w1')).toEqual({ approved: false, reason: 'user_declined' })
  })
})

// ---------------------------------------------------------------------------
// diff parser: malformed / huge / binary
// ---------------------------------------------------------------------------

describe('parseUnifiedDiff adversarial inputs', () => {
  it('never throws on garbage, NUL bytes, lone headers or absurd hunk counts', () => {
    const inputs = [
      '\u0000\u0001\u0002',
      '@@ -1,999999999999 +1,999999999999 @@\n+a\n-b',
      '+++ b/x\n--- a/x',
      'diff --git\n@@ @@\n+x',
      '@@ -1 +1 @@',
      'diff --git a/x b/x\n\\ No newline at end of file',
      '\r\n\r\n\r\n',
      'diff --git a/x b/x\n@@ -1,2 +1,2 @@\ndiff --git a/y b/y\n@@ -1 +1 @@\n-a\n+b',
    ]
    for (const input of inputs) expect(() => parseUnifiedDiff(input), JSON.stringify(input)).not.toThrow()
  })

  it('keeps markup-looking content as plain text (no transformation)', () => {
    const payload = '<img src=x onerror=alert(1)> javascript:alert(1)'
    const parsed = parseUnifiedDiff(`--- a/x.html\n+++ b/x.html\n@@ -0,0 +1 @@\n+${payload}`)
    expect(parsed.files[0].hunks[0].lines[0].text).toBe(payload)
  })

  it('a malformed hunk that runs into the next file header does not swallow the next file', () => {
    const text = ['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,10 +1,10 @@', '-x', '+y', 'diff --git a/b b/b', '--- a/b', '+++ b/b', '@@ -1 +1 @@', '-1', '+2'].join('\n')
    const parsed = parseUnifiedDiff(text)
    expect(parsed.files.map((f) => f.path)).toEqual(['a', 'b'])
    expect(parsed.files[1].additions).toBe(1)
  })

  it('detects "GIT binary patch" files as binary', () => {
    const parsed = parseUnifiedDiff('diff --git a/x.bin b/x.bin\nindex 1..2 100644\nGIT binary patch\nliteral 3\nKcmZ?wbL\n')
    expect(parsed.files[0].binary).toBe(true)
    expect(parsed.files[0].hunks).toEqual([])
  })

  it('parses a 200k-line diff in bounded time', () => {
    const body: string[] = []
    for (let i = 0; i < 100_000; i += 1) body.push(`-old ${i}`, `+new ${i}`)
    const text = `diff --git a/big b/big\n--- a/big\n+++ b/big\n@@ -1,100000 +1,100000 @@\n${body.join('\n')}`
    const started = Date.now()
    const parsed = parseUnifiedDiff(text)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(parsed.additions).toBe(100_000)
    expect(parsed.deletions).toBe(100_000)
  })

  it('[DEFECT] a binary file whose (unquoted) path contains a space keeps its path', () => {
    // git only quotes paths with special characters; spaces are emitted unquoted.
    const parsed = parseUnifiedDiff('diff --git a/assets/my logo.png b/assets/my logo.png\nindex 1..2 100644\nBinary files a/assets/my logo.png and b/assets/my logo.png differ\n')
    expect(parsed.files[0].binary).toBe(true)
    expect(parsed.files[0].path).toBe('assets/my logo.png')
  })

  it('[DEFECT] a server-truncated diff ending in a newline does not get a phantom context line', () => {
    // The hunk declares 5 lines but the payload was truncated after one line (truncated=true case).
    const parsed = parseUnifiedDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,5 +1,5 @@\n keep\n')
    expect(parsed.files[0].hunks[0].lines.map((line) => line.text)).toEqual(['keep'])
  })
})

// ---------------------------------------------------------------------------
// profile form <-> shared zod schema parity
// ---------------------------------------------------------------------------

describe('profile form validation parity with AgentProfileDefinitionSchema', () => {
  const variants: Array<[string, Partial<AgentProfileDefinition>]> = [
    ['valid', {}],
    ['empty name', { name: '   ' }],
    ['long name', { name: 'n'.repeat(81) }],
    ['bad role', { role: 'Backend Engineer' }],
    ['long specialization', { specialization: 's'.repeat(201) }],
    ['long instructions', { systemInstructions: 'i'.repeat(20_001) }],
    ['dup skills (case-insensitive)', { skills: ['SQL', 'sql'] }],
    ['too many skills', { skills: Array.from({ length: 51 }, (_, i) => `s${i}`) }],
    ['long skill', { skills: ['k'.repeat(81)] }],
    ['read-only with write tool', { filesystem: { readOnly: true, writableGlobs: [] }, toolPermissions: ['read_file', 'run_command'] }],
    ['read-only with globs', { filesystem: { readOnly: true, writableGlobs: ['src/**'] }, toolPermissions: ['read_file'] }],
    ['absolute glob', { filesystem: { readOnly: false, writableGlobs: ['/etc/**'] } }],
    ['.git glob', { filesystem: { readOnly: false, writableGlobs: ['.g*/**'] } }],
    ['dotdot glob', { filesystem: { readOnly: false, writableGlobs: ['src/../x'] } }],
    ['negation glob', { filesystem: { readOnly: false, writableGlobs: ['!src/**'] } }],
    ['too many globs', { filesystem: { readOnly: false, writableGlobs: Array.from({ length: 51 }, (_, i) => `d${i}/**`) } }],
    ['token budget 0', { budgets: { tokenBudget: 0, timeoutMs: 900_000, maxRetries: 1 } }],
    ['token budget max+1', { budgets: { tokenBudget: 1_000_001, timeoutMs: 900_000, maxRetries: 1 } }],
    ['timeout over max', { budgets: { tokenBudget: 1, timeoutMs: 3_601_000, maxRetries: 1 } }],
    ['retries 6', { budgets: { tokenBudget: 1, timeoutMs: 1_000, maxRetries: 6 } }],
    ['concurrency 0', { maxConcurrentInstances: 0 }],
    ['concurrency 9', { maxConcurrentInstances: 9 }],
    ['model set', { model: { providerId: 'openrouter', modelId: 'meta/llama-3' } }],
  ]

  for (const [label, override] of variants) {
    it(`agrees with the schema: ${label}`, () => {
      const definition = { ...VALID, ...override } as AgentProfileDefinition
      const schemaOk = AgentProfileDefinitionSchema.safeParse(definition).success
      const form = validateProfileForm(profileToForm(asProfile(definition)))
      expect(form.definition !== null, JSON.stringify(form.errors)).toBe(schemaOk)
      if (schemaOk) expect(form.definition).toEqual(parseAgentProfileDefinition(definition))
    })
  }

  it('[DEFECT] (NIT) editing a profile with a sub-second timeout does not silently change its budget', () => {
    const definition = { ...VALID, budgets: { tokenBudget: 1000, timeoutMs: 1_500, maxRetries: 0 } }
    expect(AgentProfileDefinitionSchema.safeParse(definition).success).toBe(true)
    const form = validateProfileForm(profileToForm(asProfile(definition)))
    expect(form.definition?.budgets.timeoutMs).toBe(1_500)
  })
})

// ---------------------------------------------------------------------------
// throttle: <= 1 refresh per key per interval, no lost trailing refresh
// ---------------------------------------------------------------------------

describe('createKeyedThrottle under randomized bursts', () => {
  it('fires each key at least `interval` apart and always after the last trigger', () => {
    let seed = 42
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
    const scheduler = new FakeScheduler()
    const fires = new Map<string, number[]>()
    const throttle = createKeyedThrottle((key) => fires.set(key, [...(fires.get(key) ?? []), scheduler.now]), 500, scheduler)
    const lastTrigger = new Map<string, number>()
    let t = 0
    for (let i = 0; i < 5_000; i += 1) {
      t += Math.floor(random() * 40)
      scheduler.advanceTo(t)
      const key = `k${Math.floor(random() * 4)}`
      throttle.trigger(key)
      lastTrigger.set(key, t)
    }
    scheduler.advanceTo(t + 2_000)
    for (const [key, times] of fires) {
      for (let i = 1; i < times.length; i += 1) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(500)
      expect(times[times.length - 1]).toBeGreaterThanOrEqual(lastTrigger.get(key)!)
    }
    // 5000 triggers over ~100 s on 4 keys must collapse to a few hundred refreshes at most.
    const total = [...fires.values()].reduce((sum, times) => sum + times.length, 0)
    expect(total).toBeLessThanOrEqual(4 * (Math.ceil((t + 2_000) / 500) + 1))
    expect(throttle.activeKeys()).toBe(0)
  })

  it('dispose drops pending trailing runs and the throttle is reusable afterwards', () => {
    const scheduler = new FakeScheduler()
    const calls: string[] = []
    const throttle = createKeyedThrottle((key) => calls.push(key), 500, scheduler)
    throttle.trigger('a')
    throttle.trigger('a')
    throttle.dispose()
    scheduler.advanceTo(1_000)
    expect(calls).toEqual(['a'])
    throttle.trigger('a')
    expect(calls).toEqual(['a', 'a'])
  })
})

// ---------------------------------------------------------------------------
// lane grouping / refresh mapping / activity feed bounds
// ---------------------------------------------------------------------------

describe('lane grouping', () => {
  it('places every task in exactly one lane, keeps all lanes, never drops unknown statuses', () => {
    const statuses = ['pending', 'ready', 'assigned', 'running', 'awaiting_approval', 'blocked', 'review', 'completed', 'failed', 'cancelled', 'weird', null, '']
    const tasks = statuses.map((status, i) => ({ id: `t${i}`, status, priority: i % 3 === 0 ? Number.NaN : i }))
    const lanes = groupTasksByLane(tasks)
    expect(Object.keys(lanes)).toEqual([...BOARD_LANES])
    const all = BOARD_LANES.flatMap((lane) => lanes[lane].map((task) => task.id))
    expect(all.sort()).toEqual(tasks.map((task) => task.id).sort())
    expect(lanes.running.map((task) => task.status)).toEqual(expect.arrayContaining(['assigned', 'running']))
    expect(lanes.pending.map((task) => task.status)).toEqual(expect.arrayContaining(['weird', null, '']))
  })
})

describe('event -> refresh mapping and feed bounds', () => {
  it('streamed output never triggers task/workflow re-reads; agent:activity triggers none', () => {
    expect(refreshKeysForEvent({ type: 'execution:output', taskId: 't1', workflowId: 'w1' })).toEqual(['logs:t1'])
    expect(refreshKeysForEvent({ type: 'agent:activity', taskId: 't1', workflowId: 'w1' })).toEqual([])
  })

  it('the activity feed stays bounded and clips huge model text', () => {
    let feed = [] as ReturnType<typeof appendActivity>
    for (let i = 0; i < 10_000; i += 1) {
      const entry = activityFromEvent({ type: 'agent:activity', eventId: `e${i}`, payload: { summary: 'z'.repeat(100_000) } })
      if (entry) feed = appendActivity(feed, entry)
    }
    expect(feed).toHaveLength(ACTIVITY_FEED_LIMIT)
    expect(feed[0].text.length).toBeLessThanOrEqual(500)
    expect(feed[0].id).toBe('e9999')
  })
})
