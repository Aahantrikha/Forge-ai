/**
 * Ports consumed by verification / integration. Bound by the composition root
 * (lead); this module never imports E2 code or migration 008 columns.
 */

/** What the executor (E2) reports for a successful attempt. Untrusted except for identity. */
export interface AttemptResult {
  baseCommit: string
  headCommit: string
  /** Reported by the executor; NEVER trusted (the diff is recomputed from git). */
  changedFiles: string[]
  /** The implementing agent INSTANCE (used to guarantee reviewer independence). */
  agentId: string
  modelId: string | null
}

/** Lead binds this to E2's DispatchRepository.getAttemptResult(attemptId). */
export interface AttemptResultSource {
  get(attemptId: string): AttemptResult | null
}

/** Exactly what is verified. Built from the attempt + AttemptResultSource. */
export interface VerificationSubject {
  workflowId: string
  taskId: string
  attemptId: string
  worktreePath: string
  baseCommit: string
  headCommit: string
  implementerAgentId: string
}

/** Optional hook so the scheduler re-evaluates a workflow after a task settles (bind to ExecutionScheduler.tick). */
export interface WorkflowTicker {
  tick(workflowId: string): Promise<unknown>
}

export interface ReviewCommandEvidence {
  name: string
  command: string
  status: 'passed' | 'failed' | 'error' | 'skipped'
  exitCode: number | null
  durationMs: number | null
  /** Bounded tail of the captured output. */
  outputTail: string
}

/** Main-owned evidence, bound to this dispatch attempt. It contains no prompts, file content or command arguments. */
export interface ReviewProvenanceEvidence {
  assignmentId: string
  snapshotHash: string
  profileName: string
  profileVersion: number
  /** Main-process model selection recorded before the worker's first prompt. */
  workerModelId: string
  /** Limits from the immutable assigned profile, applied by the task executor. */
  workerTokenBudget: number
  workerMaxRetries: number
  effectiveTools: string[]
  readOnly: boolean
  taskOwnership: string[]
  profileWritableGlobs: string[]
  /** False means absence of a tool event cannot prove that no tool ran. */
  toolAuditObserved: boolean
  toolCalls: Array<{
    tool: 'write_file' | 'edit_file' | 'run_command'
    status: 'completed' | 'failed' | 'incomplete'
    path: string | null
    command: string | null
    approvalId: string | null
    failureCode: string | null
    approvalRetryMatched: boolean
  }>
  workerCommands: Array<{ status: string; exitCode: number | null; approvalRecorded: boolean; approvalId: string | null; command: string }>
  workflowStatus: string
  /** Forge task workflows expose no publication operation. */
  forgePublishOperationAvailable: false
  forgeMergeApprovalRequests: number
  forgeMergedRuns: number
}

export interface ReviewRequest {
  workflowId: string
  taskId: string
  attemptId: string
  /** Root of the read-only reviewer session (the task worktree at headCommit). */
  worktreePath: string
  baseCommit: string
  headCommit: string
  objective: string
  description: string
  acceptanceCriteria: string[]
  /** The ACTUAL diff recomputed by Forge (possibly truncated, see diffTruncated). */
  diff: string
  diffTruncated: boolean
  diffHash: string
  changedFiles: string[]
  commandResults: ReviewCommandEvidence[]
  staticFindings: Array<{ kind: string; file: string; rule: string; severity: string }>
  provenance?: ReviewProvenanceEvidence
  /** Agent instances that may NOT act as the reviewer (the implementer). */
  excludedAgentIds: string[]
  signal?: AbortSignal
}

export interface ReviewerResponse {
  /** Identity of the reviewer agent INSTANCE that produced the output. */
  reviewerAgentId: string
  modelId: string | null
  /** Raw model output; parsed strictly by Forge (never trusted as-is). */
  rawOutput: string
}

/**
 * Independent, read-only reviewer. Implementations must start a NEW agent
 * instance with read/list/search only (no commands, no writes).
 */
export interface ReviewerPort {
  review(request: ReviewRequest): Promise<ReviewerResponse>
}
