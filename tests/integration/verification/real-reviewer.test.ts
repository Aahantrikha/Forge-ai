/**
 * REAL independent reviewer against the pinned OpenCode server and a real
 * model. Gated: FORGE_OPENCODE_INTEGRATION=1 and FORGE_OPENCODE_MODEL=1
 * (needs model quota). Runs the full verifyTask pipeline on a small real git
 * diff with the read-only `chat` profile rooted at the task worktree, and
 * asserts that the model's output parses under the strict review contract.
 * If the model fails or answers out of contract, this test FAILS (it is never
 * reported as a pass).
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../src/shared/agent'
import { OpencodeAdapter } from '../../../electron/agents/opencode'
import { OpencodeRuntime } from '../../../electron/opencode/opencode-runtime'
import type { SecurityRecord } from '../../../electron/opencode/permission-mediator'
import { OpencodeReviewer } from '../../../electron/verification/opencode-reviewer'
import type { ReviewerPort, ReviewerResponse, ReviewRequest } from '../../../electron/verification/ports'
import { git, withFixture } from './fixture'

const live = process.env.FORGE_OPENCODE_INTEGRATION === '1' && process.env.FORGE_OPENCODE_MODEL === '1'
const MODEL = process.env.FORGE_MODEL_ID ?? 'opencode/big-pickle'

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

/** Lets the test bind the real reviewer after the fixture (and its directories) exist. */
class DeferredReviewer implements ReviewerPort {
  target: ReviewerPort | null = null
  review(request: ReviewRequest): Promise<ReviewerResponse> {
    if (!this.target) throw new Error('reviewer not bound')
    return this.target.review(request)
  }
}

describe.skipIf(!live)('real independent reviewer (OpenCode, read-only chat profile)', () => {
  it('reviews a small real diff and returns output that parses under the strict contract', async () => {
    const listeners = new Set<(event: AgentEvent) => void>()
    const records: SecurityRecord[] = []
    const deferred = new DeferredReviewer()
    await withFixture(
      async (f) => {
        const runtime = new OpencodeRuntime({
          rootDirectory: path.join(f.base, 'userData', 'opencode'),
          repositories: f.context.repositories,
          recordSecurity: (record) => records.push(record),
          pollIntervalMs: 500,
        })
        const adapter = new OpencodeAdapter((event) => listeners.forEach((listener) => listener(event)), runtime)
        // The server must stop BEFORE the fixture removes its directory (otherwise EPERM masks the real result).
        try {
          await runtime.ensureStarted()
          deferred.target = new OpencodeReviewer({
            adapter,
            subscribe: (listener) => {
              listeners.add(listener)
              return () => listeners.delete(listener)
            },
            modelId: MODEL,
            timeoutMs: 300_000,
          })

          f.approveProfile()
          const prepared = await f.prepareTask({
            objective: 'Add an add(a, b) function in src/math.js that returns the sum of its two arguments',
            fileOwnership: ['src/**'],
            acceptanceCriteria: ['src/math.js exports a function add(a, b)', 'add returns a + b'],
            files: { 'src/math.js': 'function add(a, b) {\n  return a + b\n}\n\nmodule.exports = { add }\n' },
          })
          const before = snapshot(prepared.worktree.path)

          const outcome = await f.verification.verifyTask(prepared.subject)

          const review = f.context.repositories.verification.listReviews(outcome.runId)[0]
          const raw = review?.rawArtifactId ? fs.readFileSync(f.context.repositories.artifacts.getById(review.rawArtifactId)!.filePath, 'utf8') : '(no output)'
          console.info('real reviewer outcome:', JSON.stringify({ outcome, review }, null, 2))
          console.info('real reviewer raw output (last 1500 chars):\n', raw.slice(-1_500))
          console.info('security records:', JSON.stringify(records.map((record) => `${record.kind}:${record.permission}`)))

          expect(review, 'a review record must exist').toBeTruthy()
          // A provider failure (e.g. quota) must never pass: the task stays in review.
          if (review.status === 'error') expect(outcome).toMatchObject({ passed: false, taskStatus: 'review' })
          // The contract: the model output must parse strictly.
          expect(review.status, `review was ${review.status}: ${review.problem}`).toBe('valid')
          expect(review.reviewerAgentId).toMatch(/^opencode-session:/)
          expect(review.reviewerAgentId).not.toBe(prepared.subject.implementerAgentId)
          expect(review.criteria.map((criterion) => criterion.criterion)).toEqual(['src/math.js exports a function add(a, b)', 'add returns a + b'])
          // Read-only: the reviewer changed nothing in the worktree.
          expect(snapshot(prepared.worktree.path)).toEqual(before)
          expect(git(prepared.worktree.path, 'status', '--porcelain')).toBe('')
          // Commands are mandatory; with a passing command and an approving review the task completes.
          if (review.overall === 'pass' && review.criteria.every((criterion) => criterion.verdict === 'met')) {
            expect(outcome).toMatchObject({ passed: true, taskStatus: 'completed' })
          } else {
            expect(outcome.passed).toBe(false)
          }
        } finally {
          await adapter.dispose()
        }
      },
      { reviewer: deferred }
    )
  }, 600_000)
})
