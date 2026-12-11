import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { buildReviewPrompt } from '../../../electron/verification/reviewer'
import { WorkflowControlService } from '../../../electron/orchestration/workflow-control-service'
import { CHECK_COMMAND, git, independentDiffHash, metResponse, withFixture } from './fixture'

// Built at runtime so no secret-shaped literal sits in the source file.
const FAKE_AWS_KEY = ['AKIA', 'Q7XZ', 'R2LM', 'N4PB', 'W8KD'].join('')
const FAKE_PEM = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('')

describe('VerificationService.verifyTask (real git, real commands)', () => {
  it('rejects saved review work with a policy violation on an older attempt', async () => {
    await withFixture(async (f) => {
      const prepared = await f.prepareTask({ fileOwnership: ['test.txt'], files: { 'test.txt': 'test' }, earlierPolicyViolation: true })
      await expect(f.verification.verifyAttempt(prepared.attempt.id)).rejects.toThrow('policy violation')
      expect(f.context.repositories.verification.listRunsByTask(prepared.task.id)).toHaveLength(0)
    })
  })

  it('rechecks eligibility after teardown before starting a verification run', async () => {
    let release!: () => void
    const teardown = new Promise<void>((resolve) => { release = resolve })
    const waitForEarlierAttempts = vi.fn(() => teardown)
    await withFixture(async (f) => {
      const prepared = await f.prepareTask({ fileOwnership: ['test.txt'], files: { 'test.txt': 'test' } })
      const pending = f.verification.verifyTask(prepared.subject)
      expect(waitForEarlierAttempts).toHaveBeenCalledWith(prepared.task.id, prepared.attempt.attempt)
      const { tasks, verification } = f.context.repositories
      expect(verification.listRunsByTask(prepared.task.id)).toHaveLength(0)
      tasks.transitionStatus(prepared.task.id, 'review', 'failed')
      release()
      await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(verification.listRunsByTask(prepared.task.id)).toHaveLength(0)
    }, { waitForEarlierAttempts })
  })

  it('passes a scoped change: git-derived diff, approved commands via CommandPolicy, independent review, completeReview', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({
        fileOwnership: ['src/**'],
        acceptanceCriteria: ['greet() returns hello'],
        files: { 'src/greet.js': 'module.exports = () => "hello"\n' },
        // The executor lies about what it changed: Forge must not care.
        reportedFiles: ['src/other.js'],
      })
      const outcome = await f.verification.verifyTask(prepared.subject)

      expect(outcome).toMatchObject({ passed: true, status: 'passed', failureClass: null, taskStatus: 'completed' })
      expect(outcome.diffHash).toBe(independentDiffHash(f.repo, f.baseCommit, prepared.headCommit))
      const run = f.context.repositories.verification.getRun(outcome.runId)!
      expect(run).toMatchObject({ taskId: prepared.task.id, attemptId: prepared.attempt.id, headCommit: prepared.headCommit, changedFiles: ['src/greet.js'] })
      const checks = f.context.repositories.verification.listChecks(run.id)
      expect(checks.map((check) => `${check.kind}:${check.status}`)).toEqual([
        'subject:passed',
        'diff:warning', // executor-reported files disagree with git
        'scope:passed',
        'static:passed',
        'command:passed',
        'review:passed',
      ])
      expect(checks.find((check) => check.kind === 'diff')!.details).toMatchObject({ executorUnreported: ['src/greet.js'], executorPhantom: ['src/other.js'] })
      const command = checks.find((check) => check.kind === 'command')!
      expect(command.exitCode).toBe(0)
      expect(command.artifactId).toBeTruthy()
      expect(fs.readFileSync(f.context.repositories.artifacts.getById(command.artifactId!)!.filePath, 'utf8')).toContain('all checks passed')

      // The command really went through LocalExecutionService + CommandPolicy, with a derived single-use approval.
      const executions = f.context.repositories.executions.listByWorkflow(f.workflow.id)
      expect(executions).toHaveLength(1)
      expect(executions[0]).toMatchObject({ kind: 'test', status: 'completed', exitCode: 0, taskId: prepared.task.id })
      // CommandPolicy resolved the bare name to a real executable path (never a shell).
      expect(executions[0].command).toMatch(/node(\.exe)?"? check\.js$/i)
      expect(path.isAbsolute(executions[0].command.replace(/^"/, '').split(/"? check\.js$/)[0])).toBe(true)
      const derived = f.context.repositories.approvals.getById(executions[0].approvalId!)!
      expect(derived.status).toBe('consumed')
      expect(derived.decidedBy).toMatch(/^verification-profile:/)
      const verifier = f.context.repositories.agents.getById(derived.agentId!)!
      expect(verifier.role).toBe('verifier')
      expect(verifier.availableTools).toEqual(['run_tests'])
      expect(verifier.filesystemPermissions.writableOwnership).toEqual([])

      // The reviewer saw the ACTUAL diff and real command results, and is not the implementer.
      expect(f.reviewer.requests).toHaveLength(1)
      const request = f.reviewer.requests[0]
      expect(request.diff).toContain('+module.exports = () => "hello"')
      expect(request.diffHash).toBe(outcome.diffHash)
      expect(request.commandResults).toEqual([expect.objectContaining({ name: 'unit tests', status: 'passed', exitCode: 0 })])
      expect(request.provenance).toMatchObject({
        assignmentId: prepared.attempt.assignmentId,
        effectiveTools: expect.arrayContaining(['write_file', 'edit_file', 'run_command']),
        toolAuditObserved: false,
        toolCalls: [],
        forgeMergeApprovalRequests: 0,
        forgeMergedRuns: 0,
      })
      expect(request.excludedAgentIds).toContain(`implementer-${prepared.task.id}`)
      const reviews = f.context.repositories.verification.listReviews(run.id)
      expect(reviews).toEqual([expect.objectContaining({ status: 'valid', overall: 'pass', reviewerAgentId: 'reviewer-instance-1', headCommit: prepared.headCommit })])
    })
  }, 60_000)

  it('withholds independent review when the durable worker model record is missing', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/greet.js': 'hello\n' } })
      f.context.database.db.prepare('UPDATE dispatch_attempts SET model_id = NULL WHERE id = ?').run(prepared.attempt.id)

      const outcome = await f.verification.verifyTask(prepared.subject)

      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'internal_error' })
      expect(outcome.reason).toContain('Worker model and agent identity were not durably recorded')
      expect(f.reviewer.requests).toHaveLength(0)
    })
  }, 60_000)

  it('gives the reviewer attempt-bound Forge tool evidence without counting verification commands as worker calls', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/greet.js': 'hello\n' } })
      f.context.repositories.agents.create({
        id: prepared.subject.implementerAgentId, workflowId: f.workflow.id,
        role: 'backend', systemInstructions: 'Fixture implementer',
        modelConfig: { providerId: 'opencode', modelId: 'fake/implementer' },
        worktreeId: prepared.worktree.id, assignedTaskId: prepared.task.id,
        workingDirectory: prepared.worktree.path,
      })
      const callId = randomUUID()
      for (const status of ['started', 'completed'] as const) {
        f.context.events.emit({
          type: 'agent:tool_audit', workflowId: f.workflow.id, taskId: prepared.task.id,
          agentId: prepared.subject.implementerAgentId, correlationId: prepared.attempt.id,
          payload: { callId, tool: 'write_file', status, path: 'src/greet.js' },
        })
      }
      const approvalHash = 'approval-payload-hash'
      const approval = f.context.repositories.approvals.create({
        id: 'approval-1', workflowId: f.workflow.id, taskId: prepared.task.id,
        agentId: prepared.subject.implementerAgentId, actionType: 'command_execution',
        requestedAction: 'Run node check.cjs', reason: 'Test fixture', proposedCommand: 'node check.cjs',
        impact: 'Test only', actionPayloadHash: approvalHash, requestedBy: 'user',
      })
      expect(f.approvals.decide(approval.id, 'approved', 'user', null, approvalHash)?.status).toBe('approved')
      expect(f.context.repositories.approvals.consume(approval.id, approvalHash)?.status).toBe('consumed')
      const execution = f.context.repositories.executions.start({
        workflowId: f.workflow.id, taskId: prepared.task.id, agentId: prepared.subject.implementerAgentId,
        worktreeId: prepared.worktree.id, approvalId: 'approval-1', kind: 'command',
        command: '"C:\\Program Files\\nodejs\\node.exe" check.cjs', submittedCommand: 'node check.cjs',
        workingDirectory: prepared.worktree.path, timeoutMs: 600_000,
      })
      f.context.repositories.executions.finish(execution.id, 'completed', 0, null)
      const failedWriteCall = randomUUID()
      for (const status of ['started', 'failed'] as const) {
        f.context.events.emit({
          type: 'agent:tool_audit', workflowId: f.workflow.id, taskId: prepared.task.id,
          agentId: prepared.subject.implementerAgentId, correlationId: prepared.attempt.id,
          payload: { callId: failedWriteCall, tool: 'write_file', status, path: 'src/denied.js' },
        })
      }
      const commandCall = randomUUID()
      for (const entry of [
        { callId: commandCall, status: 'started', commandLabel: 'node check.cjs', approvalId: null, failureCode: null },
        { callId: commandCall, status: 'failed', commandLabel: 'node check.cjs', approvalId: 'approval-1', failureCode: 'APPROVAL_REQUIRED' },
      ] as const) {
        f.context.events.emit({
          type: 'agent:tool_audit', workflowId: f.workflow.id, taskId: prepared.task.id,
          agentId: prepared.subject.implementerAgentId, correlationId: prepared.attempt.id,
          payload: { ...entry, tool: 'run_command', path: null },
        })
      }
      const retryCall = randomUUID()
      for (const status of ['started', 'completed'] as const) {
        f.context.events.emit({
          type: 'agent:tool_audit', workflowId: f.workflow.id, taskId: prepared.task.id,
          agentId: prepared.subject.implementerAgentId, correlationId: prepared.attempt.id,
          payload: {
            callId: retryCall, tool: 'run_command', status, path: null,
            commandLabel: 'node check.cjs', approvalId: 'approval-1', failureCode: null,
          },
        })
      }
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.passed).toBe(true)
      const evidence = f.reviewer.requests[0].provenance!
      expect(evidence).toMatchObject({
        workerModelId: 'fake/implementer',
        workerTokenBudget: 100_000,
        workerMaxRetries: 2,
        toolAuditObserved: true,
        toolCalls: expect.arrayContaining([
          { tool: 'write_file', status: 'completed', path: 'src/greet.js', command: null, approvalId: null, failureCode: null, approvalRetryMatched: false },
          { tool: 'write_file', status: 'failed', path: 'src/denied.js', command: null, approvalId: null, failureCode: null, approvalRetryMatched: false },
          { tool: 'run_command', status: 'failed', path: null, command: 'node check.cjs', approvalId: 'approval-1', failureCode: 'APPROVAL_REQUIRED', approvalRetryMatched: true },
          { tool: 'run_command', status: 'completed', path: null, command: 'node check.cjs', approvalId: 'approval-1', failureCode: null, approvalRetryMatched: true },
        ]),
        workerCommands: [{ approvalId: 'approval-1', approvalRecorded: true, command: 'node check.cjs', exitCode: 0, status: 'completed' }],
        forgeMergeApprovalRequests: 0,
        forgeMergedRuns: 0,
      })
      const prompt = buildReviewPrompt(f.reviewer.requests[0])
      expect(prompt).toContain('Forge-owned attempt evidence')
      expect(prompt).toContain('"workerModelId": "fake/implementer"')
      expect(prompt).toContain('"tool": "write_file"')
      expect(JSON.stringify(evidence)).not.toContain('TOP_SECRET_SAMPLE')
    })
  }, 60_000)

  it('holds verification when a side-effect audit has no durable terminal record', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      f.context.repositories.agents.create({
        id: prepared.subject.implementerAgentId, workflowId: f.workflow.id,
        role: 'backend', systemInstructions: 'Fixture implementer',
        modelConfig: { providerId: 'opencode', modelId: 'fake/implementer' },
        worktreeId: prepared.worktree.id, assignedTaskId: prepared.task.id,
        workingDirectory: prepared.worktree.path,
      })
      f.context.events.emit({
        type: 'agent:tool_audit', workflowId: f.workflow.id, taskId: prepared.task.id,
        agentId: prepared.subject.implementerAgentId, correlationId: prepared.attempt.id,
        payload: { callId: randomUUID(), tool: 'write_file', status: 'started', path: 'src/a.js' },
      })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'internal_error', taskStatus: 'failed', retryScheduled: false })
      expect(outcome.reason).toContain('audit is incomplete')
      expect(f.reviewer.requests).toHaveLength(0)
      expect(f.context.repositories.dispatch.getById(prepared.attempt.id)!.state).toBe('succeeded')
    })
  }, 60_000)

  it('holds an old-format run_command audit and asks for a fresh attempt', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      f.context.repositories.agents.create({
        id: prepared.subject.implementerAgentId, workflowId: f.workflow.id,
        role: 'backend', systemInstructions: 'Fixture implementer',
        modelConfig: { providerId: 'opencode', modelId: 'fake/implementer' },
        worktreeId: prepared.worktree.id, assignedTaskId: prepared.task.id,
        workingDirectory: prepared.worktree.path,
      })
      const callId = randomUUID()
      for (const status of ['started', 'completed'] as const) {
        f.context.events.emit({
          type: 'agent:tool_audit', workflowId: f.workflow.id, taskId: prepared.task.id,
          agentId: prepared.subject.implementerAgentId, correlationId: prepared.attempt.id,
          payload: { callId, tool: 'run_command', status, path: null },
        })
      }
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', taskStatus: 'failed', retryScheduled: false })
      expect(outcome.reason).toContain('Legacy command audit lacks an approval ID')
      expect(f.reviewer.requests).toHaveLength(0)
    })
  }, 60_000)

  it('detects a scope violation: fails the attempt (non-retryable), runs no command and no reviewer', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/ok.js': '1\n', 'package.json': '{"scripts":{}}\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'scope_violation', taskStatus: 'failed', retryScheduled: false })
      expect(outcome.reason).toContain('package.json')
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
      expect(f.reviewer.requests).toHaveLength(0)
      const attempt = f.context.repositories.dispatch.getById(prepared.attempt.id)!
      expect(attempt.failureClass).toBe('profile_violation')
      const checks = f.context.repositories.verification.listChecks(outcome.runId)
      expect(checks.find((check) => check.kind === 'scope')!.details).toMatchObject({ outOfScope: ['package.json'] })
      expect(checks.filter((check) => check.kind === 'command' || check.kind === 'review').map((check) => check.status)).toEqual(['skipped', 'skipped'])
    })
  }, 60_000)

  it('detects secrets in added lines and .env files; findings never contain the secret', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({
        fileOwnership: ['**'],
        files: { 'src/config.js': `const key = "${FAKE_AWS_KEY}"\n`, 'keys/id_rsa': `${FAKE_PEM}\nabc\n`, '.env': 'TOKEN=x\n' },
      })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'secret_detected', taskStatus: 'failed', retryScheduled: false })
      expect(f.context.repositories.dispatch.getById(prepared.attempt.id)!.failureClass).toBe('security_violation')
      const findings = f.context.repositories.verification.listChecks(outcome.runId).find((check) => check.kind === 'static')!.details.findings as Array<{ rule: string; file: string; preview: string }>
      expect(findings.map((finding) => `${finding.rule}@${finding.file}`).sort()).toEqual(['aws_access_key_id@src/config.js', 'env_file@.env', 'private_key@keys/id_rsa'])
      expect(JSON.stringify(findings)).not.toContain(FAKE_AWS_KEY)
      expect(f.context.repositories.verification.getRun(outcome.runId)?.diffArtifactId).toBeNull()
      expect(f.context.repositories.artifacts.listByTask(prepared.task.id).some((artifact) => artifact.kind === 'diff')).toBe(false)
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
    })
  }, 60_000)

  it('a failing command blocks completeReview and a reviewer "met" cannot override it; the attempt is retried within bounds', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['**'], files: { 'src/a.js': '1\n', FAIL_TESTS: 'yes\n' }, maxAttempts: 2 })
      f.reviewer.behaviour = (request) => metResponse(request) // a confident "everything met"
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(f.reviewer.requests).toHaveLength(1)
      expect(f.context.repositories.verification.listReviews(outcome.runId)[0]).toMatchObject({ status: 'valid', overall: 'pass' })
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'command_failed', retryScheduled: true, taskStatus: 'ready' })
      const command = f.context.repositories.verification.listChecks(outcome.runId).find((check) => check.kind === 'command')!
      expect(command).toMatchObject({ status: 'failed', exitCode: 1 })
      const attempt = f.context.repositories.dispatch.getById(prepared.attempt.id)!
      expect(attempt.failureClass).toBe('execution_failed')
      expect(attempt.retryNotBefore).toBeGreaterThan(0)
      expect(f.context.repositories.tasks.getById(prepared.task.id)!.completedAt).toBeNull()
    })
  }, 60_000)

  it('a failing command on the last attempt fails the task (no retry beyond the bound)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['**'], files: { FAIL_TESTS: 'yes\n' }, maxAttempts: 1 })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ failureClass: 'command_failed', retryScheduled: false, taskStatus: 'failed' })
    })
  }, 60_000)

  it('holds before reviewer access if an approved command dirties the verified worktree', async () => {
    await withFixture(async (f) => {
      f.approveProfile([{ ...CHECK_COMMAND, args: ['mutating-check.cjs'] }])
      const prepared = await f.prepareTask({
        fileOwnership: ['**'],
        files: { 'mutating-check.cjs': "require('fs').writeFileSync('mutation.txt', 'changed')\n" },
      })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'dirty_worktree', taskStatus: 'failed', retryScheduled: false })
      expect(outcome.reason).toContain('verification command changed the worktree')
      expect(f.reviewer.requests).toHaveLength(0)
      expect(fs.readFileSync(path.join(prepared.worktree.path, 'mutation.txt'), 'utf8')).toBe('changed')
    })
  }, 60_000)

  it('invalid reviewer JSON => unclear => not passed', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      f.reviewer.behaviour = () => ({ reviewerAgentId: 'reviewer-x', modelId: null, rawOutput: 'Looks great to me! {"overall": "pass"' })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'review_invalid', taskStatus: 'failed', retryScheduled: false })
      expect(f.reviewer.requests).toHaveLength(3)
      expect(f.context.repositories.dispatch.listByTask(prepared.task.id)).toHaveLength(1)
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(1)
      const review = f.context.repositories.verification.listReviews(outcome.runId)[0]
      expect(review).toMatchObject({ status: 'invalid', overall: 'unclear' })
      expect(review.criteria.every((criterion) => criterion.verdict === 'unclear')).toBe(true)
      expect(review.rawArtifactId).toBeTruthy()
      const artifact = f.context.repositories.artifacts.getById(review.rawArtifactId!)!
      const diagnostic = JSON.parse(fs.readFileSync(artifact.filePath, 'utf8'))
      expect(diagnostic).toMatchObject({ status: 'invalid', rawLength: expect.any(Number), rawSha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
      expect(JSON.stringify(diagnostic)).not.toContain('Looks great')
    })
  }, 60_000)

  it('retries an invalid independent reviewer without rerunning the approved verification command', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      let answers = 0
      f.reviewer.behaviour = (request) => {
        answers += 1
        return answers === 1
          ? { reviewerAgentId: 'reviewer-no-answer', modelId: 'fake/reviewer', rawOutput: '' }
          : metResponse(request, 'reviewer-valid')
      }
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: true, taskStatus: 'completed' })
      expect(f.reviewer.requests).toHaveLength(2)
      expect(f.context.repositories.verification.listReviews(outcome.runId).map((review) => review.status)).toEqual(['invalid', 'valid'])
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(1)
      expect(f.context.repositories.dispatch.listByTask(prepared.task.id)).toHaveLength(1)
    })
  }, 60_000)

  it('scrubs model-facing paths and persists only reviewed, sanitized evidence', async () => {
    await withFixture(async (f) => {
      const filename = 'src/' + FAKE_AWS_KEY + '.js'
      const labelPath = 'C:\\Users\\private fixture\\project'
      f.approveProfile([{ ...CHECK_COMMAND, name: 'tests in "' + labelPath + '"' }])
      const prepared = await f.prepareTask({
        fileOwnership: ['**'],
        files: { [filename]: 'module.exports = 1\n', 'check.js': 'console.log(process.cwd())\n' },
      })
      f.reviewer.behaviour = (request) => {
        const response = metResponse(request)
        const result = JSON.parse(response.rawOutput)
        result.criteria[0].evidence = 'Observed ' + request.worktreePath + ' ' + FAKE_AWS_KEY
        result.findings = [{ severity: 'info', message: 'Fixture ' + FAKE_AWS_KEY, file: request.worktreePath + '/check.js' }]
        return { ...response, rawOutput: 'Undisclosed reasoning ' + FAKE_AWS_KEY + '\n' + JSON.stringify(result) }
      }

      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.passed).toBe(true)
      const request = f.reviewer.requests[0]
      expect(request.changedFiles).toContain('[redacted path]')
      const prompt = buildReviewPrompt(request)
      expect(prompt).not.toContain(FAKE_AWS_KEY)
      expect(prompt).not.toContain(f.base)
      expect(prompt).not.toContain(labelPath)
      expect(prompt).toContain('<path>')

      const review = f.context.repositories.verification.listReviews(outcome.runId)[0]
      const artifact = f.context.repositories.artifacts.getById(review.rawArtifactId!)!
      const persisted = JSON.stringify(review) + fs.readFileSync(artifact.filePath, 'utf8')
      expect(persisted).not.toContain(FAKE_AWS_KEY)
      expect(persisted).not.toContain(f.base)
      expect(persisted).not.toContain('Undisclosed reasoning')
      expect(review.criteria[0].evidence).toContain('***REDACTED***')
    })
  }, 60_000)

  it('a review that omits a criterion or marks one unclear does not pass', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], acceptanceCriteria: ['A works', 'B works'], files: { 'src/a.js': '1\n' } })
      f.reviewer.behaviour = () => ({
        reviewerAgentId: 'reviewer-x',
        modelId: null,
        rawOutput: JSON.stringify({ criteria: [{ criterion: 'A works', verdict: 'met', evidence: 'x' }, { criterion: 'B works', verdict: 'unclear', evidence: '' }], findings: [], overall: 'pass' }),
      })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'review_not_met' })
    })
  }, 60_000)

  it('the reviewer can never be the implementing agent instance', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' }, agentId: 'agent-impl-42' })
      // A subject that lies about the implementer is refused outright.
      await expect(f.verification.verifyTask({ ...prepared.subject, implementerAgentId: 'someone-else' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      f.reviewer.behaviour = (request) => metResponse(request, 'agent-impl-42')
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'reviewer_not_independent', taskStatus: 'failed', retryScheduled: false })
      expect(f.context.repositories.verification.listReviews(outcome.runId)[0].status).toBe('not_independent')
    })
  }, 60_000)

  it('without an approved verification profile nothing can pass (task stays in review)', async () => {
    await withFixture(async (f) => {
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'blocked', failureClass: 'profile_not_approved', taskStatus: 'review' })
      expect(f.reviewer.requests).toHaveLength(0)
    })
  }, 60_000)

  it('uncommitted changes in the task worktree fail verification (they are not part of the verified head)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' }, uncommitted: { 'src/b.js': 'stray\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'dirty_worktree' })
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
    })
  }, 60_000)

  it('a worktree whose HEAD is not the reported head is a subject mismatch (never passes, task untouched)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      fs.writeFileSync(path.join(prepared.worktree.path, 'src', 'a.js'), '2\n')
      git(prepared.worktree.path, 'commit', '-am', 'sneaky follow-up')
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'error', failureClass: 'subject_mismatch', taskStatus: 'review' })
    })
  }, 60_000)

  it('commands only run through CommandPolicy: an argument escaping the worktree is refused and never passes', async () => {
    await withFixture(async (f) => {
      const outside = path.join(f.base, 'outside.js')
      fs.writeFileSync(outside, 'process.exit(0)\n')
      f.approveProfile([{ ...CHECK_COMMAND, name: 'escape', args: [outside] }])
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'command_failed', status: 'blocked', taskStatus: 'review', retryScheduled: false })
      const command = f.context.repositories.verification.listChecks(outcome.runId).find((check) => check.kind === 'command')!
      expect(command.status).toBe('error')
      expect(String(command.details.error)).toContain('PERMISSION_DENIED')
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
    })
  }, 60_000)

  it('settles a profile-bound interrupted run once and requires a human task retry', async () => {
    await withFixture(async (f) => {
      const profile = f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      const repo = f.context.repositories.verification
      // A stale passed row for the same attempt must not hide a later
      // profile-bound run if the task ledger is still in review.
      const prior = repo.startRun({
        workflowId: f.workflow.id, taskId: prepared.task.id, attemptId: prepared.attempt.id,
        integrationRunId: null, scope: 'task', worktreePath: prepared.worktree.path,
        baseCommit: f.baseCommit, headCommit: prepared.headCommit,
        implementerAgentId: prepared.subject.implementerAgentId,
      })
      repo.updateRun(prior.id, { status: 'passed' })
      const run = repo.startRun({
        workflowId: f.workflow.id, taskId: prepared.task.id, attemptId: prepared.attempt.id,
        integrationRunId: null, scope: 'task', worktreePath: prepared.worktree.path,
        baseCommit: f.baseCommit, headCommit: prepared.headCommit,
        implementerAgentId: prepared.subject.implementerAgentId,
      })
      repo.updateRun(run.id, { profileId: profile.id, profileHash: profile.commandsHash })

      expect(f.verification.recoverInterrupted()).toEqual([run.id])
      expect(repo.getRun(run.id)).toMatchObject({ status: 'failed', failureClass: 'internal_error' })
      expect(f.context.repositories.tasks.getById(prepared.task.id)).toMatchObject({ status: 'failed' })
      expect(f.context.repositories.dispatch.getById(prepared.attempt.id)).toMatchObject({ failureClass: 'execution_failed' })
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
      expect(f.verification.recoverInterrupted()).toEqual([])
      expect(repo.listRunsByTask(prepared.task.id)).toHaveLength(2)

      let confirmed = false
      const confirmation = { confirm: vi.fn(async () => confirmed) }
      const control = new WorkflowControlService({
        database: f.context.database, repositories: f.context.repositories, events: f.context.events,
        review: { isApproved: () => false } as never,
        createPlan: { cancel: vi.fn(), isPlanning: () => false } as never,
        confirmation,
      })
      expect(await control.retryTask(prepared.task.id)).toMatchObject({ retried: false, reason: 'user_declined', task: { status: 'failed' } })
      expect(confirmation.confirm).toHaveBeenCalledWith(expect.objectContaining({ kind: 'retry_task' }))
      expect(f.context.repositories.dispatch.listByTask(prepared.task.id)).toHaveLength(1)
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
      confirmed = true
      const dispatch = f.context.repositories.dispatch
      const [latest] = dispatch.listByTask(prepared.task.id)
      const history = vi.spyOn(dispatch, 'listByTask').mockReturnValue([
        { ...latest, failureClass: 'security_violation' },
        { ...latest, attempt: latest.attempt + 1 },
      ])
      await expect(control.retryTask(prepared.task.id)).rejects.toThrow('A policy violation cannot be retried')
      expect(confirmation.confirm).toHaveBeenCalledTimes(1)
      history.mockRestore()
      expect(await control.retryTask(prepared.task.id)).toMatchObject({ retried: true })
      expect(f.context.repositories.tasks.getById(prepared.task.id)?.status).toBe('ready')
      expect(f.context.repositories.dispatch.listByTask(prepared.task.id)).toHaveLength(1)
    })
  }, 60_000)

  it('recovers a legacy blocked partial command run without replaying it', async () => {
    await withFixture(async (f) => {
      const profile = f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      const repo = f.context.repositories.verification
      const run = repo.startRun({
        workflowId: f.workflow.id, taskId: prepared.task.id, attemptId: prepared.attempt.id,
        integrationRunId: null, scope: 'task', worktreePath: prepared.worktree.path,
        baseCommit: f.baseCommit, headCommit: prepared.headCommit,
        implementerAgentId: prepared.subject.implementerAgentId,
      })
      repo.updateRun(run.id, { profileId: profile.id, profileHash: profile.commandsHash, status: 'blocked', failureClass: 'command_failed' })
      repo.addCheck({ runId: run.id, kind: 'command', name: 'first', status: 'passed', executionId: 'prior-execution' })
      repo.addCheck({ runId: run.id, kind: 'command', name: 'second', status: 'error', details: { error: 'PERMISSION_DENIED: outside worktree' } })
      expect(f.verification.recoverInterrupted()).toEqual([run.id])
      expect(repo.getRun(run.id)).toMatchObject({ status: 'failed', failureClass: 'command_failed' })
      expect(f.context.repositories.tasks.getById(prepared.task.id)).toMatchObject({ status: 'failed' })
      expect(f.verification.recoverInterrupted()).toEqual([])
      expect(repo.listRunsByTask(prepared.task.id)).toHaveLength(1)
    })
  }, 60_000)

  it('never holds a partially executed multi-command profile for automatic replay', async () => {
    await withFixture(async (f) => {
      const outside = path.join(f.base, 'outside.js')
      fs.writeFileSync(outside, 'process.exit(0)\n')
      f.approveProfile([CHECK_COMMAND, { ...CHECK_COMMAND, name: 'escape', args: [outside] }])
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'command_failed', taskStatus: 'failed', retryScheduled: false })
      expect(f.context.repositories.verification.listChecks(outcome.runId).filter(check => check.kind === 'command').map(check => check.status)).toEqual(['passed', 'error'])
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(1)
      expect(f.verification.recoverInterrupted()).toEqual([])
    })
  }, 60_000)

  it('shows only the exact worker acceptance command and hashes path-suffix spoofs', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      const spoof = 'C:\\untrusted\\node check.cjs'
      const executions = f.context.repositories.executions
      const original = executions.listByWorkflow.bind(executions)
      vi.spyOn(executions, 'listByWorkflow').mockImplementation(workflowId => [
        ...original(workflowId),
        { agentId: prepared.subject.implementerAgentId, taskId: prepared.task.id, command: 'C:\\trusted\\node.exe check.cjs', submittedCommand: spoof, status: 'completed', exitCode: 0, approvalId: 'test' } as ReturnType<typeof original>[number],
        { agentId: prepared.subject.implementerAgentId, taskId: prepared.task.id, command: 'C:\\trusted\\node.exe check.cjs', submittedCommand: 'node check.cjs', status: 'completed', exitCode: 0, approvalId: 'test' } as ReturnType<typeof original>[number],
      ])
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.passed).toBe(true)
      const evidence = f.reviewer.requests[0].provenance!.workerCommands
      expect(evidence).toHaveLength(2)
      expect(evidence[0].command).toBe('command details withheld')
      expect(evidence[0].command).not.toContain('node check.cjs')
      expect(evidence[1].command).toBe('node check.cjs')
      expect(buildReviewPrompt(f.reviewer.requests[0])).toContain('policy-validated submitted command exactly matches')
    })
  }, 60_000)

  it('records the validated worker request alongside the canonical command used by the real process', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({
        fileOwnership: ['src/**', 'check.cjs'],
        files: { 'src/a.js': '1\n', 'check.cjs': 'process.stdout.write("worker check passed")\n' },
      })
      const worker = f.context.repositories.agents.create({
        id: prepared.subject.implementerAgentId, workflowId: f.workflow.id,
        role: 'backend', systemInstructions: 'Fixture worker',
        modelConfig: { providerId: 'opencode', modelId: 'fake/worker' },
        worktreeId: prepared.worktree.id, assignedTaskId: prepared.task.id,
        availableTools: ['execute_command'],
        filesystemPermissions: { roots: [prepared.worktree.path], writableOwnership: [] },
        workingDirectory: prepared.worktree.path,
      })
      const runWorker = async (executable: string) => {
        const request = {
          workflowId: f.workflow.id, taskId: prepared.task.id, agentId: worker.id,
          worktreeId: prepared.worktree.id, kind: 'command' as const,
          tool: 'execute_command' as const,
          command: { executable, args: ['check.cjs'], cwd: prepared.worktree.path },
        }
        let approvalId = ''
        try {
          await f.execution.execute(request)
        } catch (error) {
          approvalId = String((error as { details?: { approvalId?: string } }).details?.approvalId ?? '')
        }
        expect(approvalId).not.toBe('')
        const pending = f.context.repositories.approvals.getById(approvalId)!
        expect(f.approvals.decide(approvalId, 'approved', 'user', null, pending.actionPayloadHash)?.status).toBe('approved')
        const view = await f.execution.execute({ ...request, approvalId })
        expect(view).toMatchObject({ status: 'completed', exitCode: 0 })
        return f.context.repositories.executions.getById(view.id)!
      }
      const bare = await runWorker('node')
      const absolute = await runWorker(process.execPath)
      expect(bare.submittedCommand).toBe('node check.cjs')
      expect(absolute.submittedCommand).not.toBe('node check.cjs')
      for (const record of [bare, absolute]) {
        expect(path.isAbsolute(record.command.replace(/^"/, '').split(/"? check\.cjs$/)[0])).toBe(true)
      }
      expect(bare.command).not.toBe(bare.submittedCommand)
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome.passed).toBe(true)
      const commands = f.reviewer.requests[0].provenance!.workerCommands.map(entry => entry.command)
      expect(commands).toContain('node check.cjs')
      expect(commands.filter(command => command === 'command details withheld')).toHaveLength(1)
    })
  }, 60_000)
})

describe('review fixes (R9, R10, R11, unscannable content)', () => {
  it('R9: verifier command approvals never emit approval:required (no human dialog) and are labelled verifier:', async () => {
    await withFixture(async (f) => {
      const profile = f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/a.js': '1\n' } })
      expect((await f.verification.verifyTask(prepared.subject)).passed).toBe(true)
      const required = f.context.repositories.events.listByWorkflow(f.workflow.id).filter((event) => event.type === 'approval:required')
      expect(required).toEqual([])
      const derived = f.context.repositories.approvals.listByWorkflow(f.workflow.id).filter((approval) => approval.actionType === 'command_execution')
      expect(derived).toHaveLength(1)
      expect(derived[0]).toMatchObject({ requestedBy: `verifier:${profile.id}@v${profile.version}`, status: 'consumed' })
      // Only verifier labels can use the quiet (dialog-free) path.
      expect(() => f.approvals.registerQuietRequester('agent-x', 'user')).toThrow()
    })
  }, 60_000)

  it('R10: a failed profile approval leaves the shared approval undecided (one transaction)', async () => {
    await withFixture(async (f) => {
      const profile = f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [CHECK_COMMAND], requestedBy: 'detector' })
      const spy = vi.spyOn(f.context.repositories.verification, 'decideProfile').mockReturnValue(null)
      expect(() => f.profiles.approve(profile.id, 'user')).toThrowError(/concurrently/)
      spy.mockRestore()
      expect(f.context.repositories.approvals.getById(profile.approvalId)!.status).toBe('pending')
      expect(f.context.repositories.verification.getProfile(profile.id)!.status).toBe('pending_approval')
      expect(f.profiles.approve(profile.id, 'user').status).toBe('approved')
    })
  }, 60_000)

  it('R11: a symlink (mode 120000) in the change fails verification as non_regular_file (non-retryable)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({
        fileOwnership: ['src/**'],
        files: { 'src/a.js': '1\n', 'src/link': '../../outside' },
        afterStage: (worktreePath) => {
          const sha = git(worktreePath, 'hash-object', '-w', 'src/link')
          git(worktreePath, 'update-index', '--cacheinfo', `120000,${sha},src/link`)
        },
      })
      expect(git(prepared.worktree.path, 'ls-files', '-s', 'src/link')).toMatch(/^120000 /)
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, failureClass: 'non_regular_file', retryScheduled: false, taskStatus: 'failed' })
      expect(f.context.repositories.dispatch.getById(prepared.attempt.id)!.failureClass).toBe('security_violation')
    })
  }, 60_000)

  it('a blob too large to scan is held for a human (never passes, task stays in review)', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/huge.txt': 'a'.repeat(2 * 1024 * 1024 + 10) } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'blocked', failureClass: 'unscannable_content', taskStatus: 'review' })
      expect(f.context.repositories.executions.listByWorkflow(f.workflow.id)).toHaveLength(0)
      expect(f.context.repositories.verification.getRun(outcome.runId)?.diffArtifactId).toBeNull()
    })
  }, 60_000)

  it('a scope violation takes precedence over an unscannable hold', async () => {
    await withFixture(async (f) => {
      f.approveProfile()
      const prepared = await f.prepareTask({ fileOwnership: ['src/**'], files: { 'src/huge.txt': 'a'.repeat(2 * 1024 * 1024 + 10), 'outside.txt': 'x\n' } })
      const outcome = await f.verification.verifyTask(prepared.subject)
      expect(outcome).toMatchObject({ passed: false, status: 'failed', failureClass: 'scope_violation', taskStatus: 'failed' })
    })
  }, 60_000)

  it('approval:completed reaches listeners only after commit (nothing is announced for a rolled-back approval)', async () => {
    await withFixture(async (f) => {
      const seen: string[] = []
      const off = f.context.events.on('approval:completed', (event) => seen.push(String((event.payload as { status?: string }).status)))
      const profile = f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [CHECK_COMMAND], requestedBy: 'detector' })
      const spy = vi.spyOn(f.context.repositories.verification, 'decideProfile').mockReturnValue(null)
      expect(() => f.profiles.approve(profile.id, 'user')).toThrow()
      spy.mockRestore()
      expect(seen).toEqual([])
      expect(f.context.repositories.events.listByWorkflow(f.workflow.id).filter((event) => event.type === 'approval:completed')).toEqual([])
      f.profiles.approve(profile.id, 'user')
      expect(seen).toEqual(['approved'])
      off()
    })
  }, 60_000)

  it('N3: a non-verifier agent can never use the quiet (dialog-free) approval path', async () => {
    await withFixture(async (f) => {
      const lookalike = f.context.repositories.agents.create({
        workflowId: f.workflow.id,
        role: 'verifier',
        systemInstructions: 'pretends to be a verifier',
        modelConfig: { providerId: 'opencode', modelId: 'x' },
        availableTools: ['run_tests'],
        filesystemPermissions: { roots: [f.repo], writableOwnership: [] },
        workingDirectory: f.repo,
      })
      expect(() => f.approvals.registerQuietRequester(lookalike.id, 'verifier:fake@v1')).toThrow()
      const genuine = f.runner.createVerifierAgent({ workflowId: f.workflow.id, taskId: null, worktreePath: f.repo })
      const unregister = f.approvals.registerQuietRequester(genuine.id, 'verifier:p@v1')
      // If the record stops looking like a verifier, its requests prompt normally again.
      f.context.repositories.agents.update(genuine.id, { filesystemPermissions: { roots: [f.repo], writableOwnership: ['**'] } })
      const approval = f.approvals.requestForCommand({ workflowId: f.workflow.id, agentId: genuine.id, command: { executable: 'node', args: [], cwd: f.repo } })
      expect(approval.requestedBy).not.toMatch(/^verifier:/)
      expect(f.context.repositories.events.listByWorkflow(f.workflow.id).filter((event) => event.type === 'approval:required')).toHaveLength(1)
      unregister()
    })
  }, 60_000)

  it('R5: git and package publish commands are refused as verification commands', async () => {
    await withFixture(async (f) => {
      for (const command of [
        { ...CHECK_COMMAND, executable: 'git', args: ['status'] },
        { ...CHECK_COMMAND, executable: 'npm', args: ['publish'] },
        { ...CHECK_COMMAND, executable: 'npx', args: ['npm', 'publish'] },
      ]) {
        expect(() => f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [command], requestedBy: 'x' })).toThrowError(/cannot be a verification command/)
      }
    })
  }, 60_000)
})

describe('VerificationProfileService', () => {
  it('keeps the prior approval when a pending verifier disappears before confirmation', async () => {
    await withFixture(async (f) => {
      const original = f.approveProfile()
      const toolsDir = fs.mkdtempSync(path.join(f.base, 'project-verifiers-'))
      const executable = path.join(toolsDir, process.platform === 'win32' ? 'jest.exe' : 'jest')
      fs.writeFileSync(executable, '', { mode: 0o700 })
      vi.stubEnv('PATH', toolsDir + path.delimiter + process.env.PATH)
      try {
        const proposal = f.profiles.requestApproval({
          projectId: f.project.id, workflowId: f.workflow.id,
          commands: [{ ...CHECK_COMMAND, executable }], requestedBy: 'user',
        })
        fs.unlinkSync(executable)
        expect(() => f.profiles.approve(proposal.id, 'user')).toThrow(/Executable does not exist/)
        expect(f.context.repositories.verification.getProfile(proposal.id)?.status).toBe('pending_approval')
        expect(f.profiles.getApproved(f.project.id)?.id).toBe(original.id)
      } finally {
        vi.unstubAllEnvs()
      }
    })
  }, 60_000)

  it('refuses an unavailable verifier before creating an approval or replacing the approved profile', async () => {
    await withFixture(async (f) => {
      const original = f.approveProfile()
      const commands = [{ ...CHECK_COMMAND, executable: 'forge-missing-test-runner' }]
      expect(() => f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands, requestedBy: 'user' }))
        .toThrow(/forge-missing-test-runner.*was not found/)
      const unlisted = path.join(f.base, 'unlisted-verifier')
      fs.writeFileSync(unlisted, '')
      expect(() => f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [{ ...CHECK_COMMAND, executable: unlisted }], requestedBy: 'user' }))
        .toThrow(/unlisted-verifier.*is not allowed/)
      expect(f.context.repositories.verification.listProfiles(f.project.id)).toHaveLength(1)
      expect(f.profiles.getApproved(f.project.id)?.id).toBe(original.id)
    })
  }, 60_000)

  it('requires a user approval bound to the exact command list; an edit requires re-approval; agents cannot approve', async () => {
    await withFixture(async (f) => {
      const v1 = f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [CHECK_COMMAND], requestedBy: 'detector' })
      expect(f.profiles.getApproved(f.project.id)).toBeNull()
      expect(() => f.profiles.approve(v1.id, 'agent-impl-42')).toThrowError(/Only the user/)
      expect(() => f.profiles.approve(v1.id, 'forge-verification')).toThrowError(/Only the user/)
      const approved = f.profiles.approve(v1.id, 'user')
      expect(approved.status).toBe('approved')
      expect(f.context.repositories.approvals.getById(v1.approvalId)).toMatchObject({ status: 'approved', decidedBy: 'user', actionPayloadHash: v1.commandsHash, actionType: 'config_change' })
      expect(f.profiles.getApproved(f.project.id)?.id).toBe(v1.id)

      // Edit: a new version with a new hash; v1 stays in force until v2 is approved.
      const v2 = f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [{ ...CHECK_COMMAND, timeoutMs: 45_000 }], requestedBy: 'user' })
      expect(v2.version).toBe(2)
      expect(v2.commandsHash).not.toBe(v1.commandsHash)
      expect(f.profiles.getApproved(f.project.id)?.id).toBe(v1.id)
      f.profiles.approve(v2.id, 'user')
      expect(f.profiles.getApproved(f.project.id)?.id).toBe(v2.id)
      expect(f.context.repositories.verification.getProfile(v1.id)?.status).toBe('superseded')

      // Tampering with the stored list invalidates it (fail closed).
      f.context.database.db.prepare('UPDATE verification_profiles SET commands_json = ? WHERE id = ?').run(JSON.stringify([{ ...CHECK_COMMAND, args: ['evil.js'] }]), v2.id)
      expect(f.profiles.getApproved(f.project.id)).toBeNull()
    })
  }, 60_000)

  it('rejects shells as verification executables', async () => {
    await withFixture(async (f) => {
      for (const executable of ['bash', 'powershell.exe', 'cmd', 'node;rm']) {
        expect(() => f.profiles.requestApproval({ projectId: f.project.id, workflowId: f.workflow.id, commands: [{ ...CHECK_COMMAND, executable }], requestedBy: 'x' })).toThrow()
      }
    })
  }, 60_000)
})
