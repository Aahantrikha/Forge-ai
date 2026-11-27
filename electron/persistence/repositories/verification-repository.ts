import {
  ReviewResultSchema,
  VerificationCheckSchema,
  VerificationProfileSchema,
  VerificationRunSchema,
  newId,
  type ReviewOutput,
  type ReviewResult,
  type ReviewResultStatus,
  type VerificationCheck,
  type VerificationCheckKind,
  type VerificationCheckStatus,
  type VerificationCommand,
  type VerificationFailureClass,
  type VerificationProfile,
  type VerificationProfileStatus,
  type VerificationRun,
  type VerificationRunStatus,
  type VerificationScope,
} from '../../../src/shared/domain'
import type { ForgeDatabase } from '../database'
import { now, parseJson, toJson } from './helpers'

interface ProfileRow {
  id: string
  project_id: string
  version: number
  commands_json: string
  commands_hash: string
  status: VerificationProfileStatus
  approval_id: string
  requested_by: string
  decided_by: string | null
  created_at: number
  decided_at: number | null
}

interface RunRow {
  id: string
  workflow_id: string
  task_id: string | null
  attempt_id: string | null
  integration_run_id: string | null
  scope: VerificationScope
  worktree_path: string
  base_commit: string
  head_commit: string
  implementer_agent_id: string | null
  diff_hash: string | null
  diff_artifact_id: string | null
  changed_files_json: string
  profile_id: string | null
  profile_hash: string | null
  status: VerificationRunStatus
  failure_class: VerificationFailureClass | null
  failure_reason: string | null
  created_at: number
  finished_at: number | null
}

interface CheckRow {
  id: string
  run_id: string
  sequence: number
  kind: VerificationCheckKind
  name: string
  status: VerificationCheckStatus
  exit_code: number | null
  duration_ms: number | null
  execution_id: string | null
  artifact_id: string | null
  details_json: string
  created_at: number
}

interface ReviewRow {
  id: string
  run_id: string
  workflow_id: string
  task_id: string | null
  attempt_id: string | null
  head_commit: string
  reviewer_agent_id: string | null
  model_id: string | null
  status: ReviewResultStatus
  overall: ReviewOutput['overall']
  criteria_json: string
  findings_json: string
  problem: string | null
  raw_artifact_id: string | null
  created_at: number
}

function mapProfile(row: ProfileRow): VerificationProfile {
  return VerificationProfileSchema.parse({
    id: row.id,
    projectId: row.project_id,
    version: row.version,
    commands: parseJson(row.commands_json, []),
    commandsHash: row.commands_hash,
    status: row.status,
    approvalId: row.approval_id,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  })
}

function mapRun(row: RunRow): VerificationRun {
  return VerificationRunSchema.parse({
    id: row.id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    integrationRunId: row.integration_run_id,
    scope: row.scope,
    worktreePath: row.worktree_path,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    implementerAgentId: row.implementer_agent_id,
    diffHash: row.diff_hash,
    diffArtifactId: row.diff_artifact_id,
    changedFiles: parseJson(row.changed_files_json, []),
    profileId: row.profile_id,
    profileHash: row.profile_hash,
    status: row.status,
    failureClass: row.failure_class,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  })
}

function mapCheck(row: CheckRow): VerificationCheck {
  return VerificationCheckSchema.parse({
    id: row.id,
    runId: row.run_id,
    sequence: row.sequence,
    kind: row.kind,
    name: row.name,
    status: row.status,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    executionId: row.execution_id,
    artifactId: row.artifact_id,
    details: parseJson(row.details_json, {}),
    createdAt: row.created_at,
  })
}

function mapReview(row: ReviewRow): ReviewResult {
  return ReviewResultSchema.parse({
    id: row.id,
    runId: row.run_id,
    workflowId: row.workflow_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    headCommit: row.head_commit,
    reviewerAgentId: row.reviewer_agent_id,
    modelId: row.model_id,
    status: row.status,
    overall: row.overall,
    criteria: parseJson(row.criteria_json, []),
    findings: parseJson(row.findings_json, []),
    problem: row.problem,
    rawArtifactId: row.raw_artifact_id,
    createdAt: row.created_at,
  })
}

export interface InsertVerificationProfileInput {
  projectId: string
  version: number
  commands: VerificationCommand[]
  commandsHash: string
  approvalId: string
  requestedBy: string
}

export interface StartVerificationRunInput {
  workflowId: string
  taskId: string | null
  attemptId: string | null
  integrationRunId: string | null
  scope: VerificationScope
  worktreePath: string
  baseCommit: string
  headCommit: string
  implementerAgentId: string | null
}

export type VerificationRunPatch = Partial<
  Pick<
    VerificationRun,
    'diffHash' | 'diffArtifactId' | 'changedFiles' | 'profileId' | 'profileHash' | 'status' | 'failureClass' | 'failureReason' | 'finishedAt'
  >
>

export interface InsertVerificationCheckInput {
  runId: string
  kind: VerificationCheckKind
  name: string
  status: VerificationCheckStatus
  exitCode?: number | null
  durationMs?: number | null
  executionId?: string | null
  artifactId?: string | null
  details?: Record<string, unknown>
}

export interface InsertReviewResultInput {
  runId: string
  workflowId: string
  taskId: string | null
  attemptId: string | null
  headCommit: string
  reviewerAgentId: string | null
  modelId: string | null
  status: ReviewResultStatus
  overall: ReviewOutput['overall']
  criteria: ReviewOutput['criteria']
  findings: ReviewOutput['findings']
  problem: string | null
  rawArtifactId: string | null
}

const RUN_PATCH_COLUMNS: Record<keyof VerificationRunPatch, string> = {
  diffHash: 'diff_hash',
  diffArtifactId: 'diff_artifact_id',
  changedFiles: 'changed_files_json',
  profileId: 'profile_id',
  profileHash: 'profile_hash',
  status: 'status',
  failureClass: 'failure_class',
  failureReason: 'failure_reason',
  finishedAt: 'finished_at',
}

/** Durable audit of verification profiles, runs, checks and independent reviews. */
export class VerificationRepository {
  constructor(private readonly store: ForgeDatabase) {}

  // -- profiles --------------------------------------------------------------

  insertProfile(input: InsertVerificationProfileInput): VerificationProfile {
    const id = newId()
    this.store.db
      .prepare(`
        INSERT INTO verification_profiles (
          id, project_id, version, commands_json, commands_hash, status, approval_id, requested_by, decided_by, created_at, decided_at
        ) VALUES (?, ?, ?, ?, ?, 'pending_approval', ?, ?, NULL, ?, NULL)
      `)
      .run(id, input.projectId, input.version, toJson(input.commands), input.commandsHash, input.approvalId, input.requestedBy, now())
    return this.getProfile(id)!
  }

  getProfile(id: string): VerificationProfile | null {
    const row = this.store.db.prepare('SELECT * FROM verification_profiles WHERE id = ?').get(id) as ProfileRow | undefined
    return row ? mapProfile(row) : null
  }

  listProfiles(projectId: string): VerificationProfile[] {
    return (
      this.store.db
        .prepare('SELECT * FROM verification_profiles WHERE project_id = ? ORDER BY version DESC')
        .all(projectId) as ProfileRow[]
    ).map(mapProfile)
  }

  latestProfileVersion(projectId: string): number {
    const row = this.store.db
      .prepare('SELECT MAX(version) AS v FROM verification_profiles WHERE project_id = ?')
      .get(projectId) as { v: number | null }
    return row.v ?? 0
  }

  /** Newest approved profile of a project (at most one is approved at a time). */
  approvedProfile(projectId: string): VerificationProfile | null {
    const row = this.store.db
      .prepare("SELECT * FROM verification_profiles WHERE project_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1")
      .get(projectId) as ProfileRow | undefined
    return row ? mapProfile(row) : null
  }

  /** Compare-and-set profile decision. Returns null if the profile was not in `from`. */
  decideProfile(id: string, from: VerificationProfileStatus, to: VerificationProfileStatus, decidedBy: string | null): VerificationProfile | null {
    const result = this.store.db
      .prepare('UPDATE verification_profiles SET status = ?, decided_by = COALESCE(?, decided_by), decided_at = ? WHERE id = ? AND status = ?')
      .run(to, decidedBy, now(), id, from)
    return result.changes > 0 ? this.getProfile(id) : null
  }

  /** Marks every other approved profile of the project superseded. */
  supersedeOtherProfiles(projectId: string, keepId: string): number {
    return this.store.db
      .prepare("UPDATE verification_profiles SET status = 'superseded' WHERE project_id = ? AND status = 'approved' AND id <> ?")
      .run(projectId, keepId).changes
  }

  // -- runs ------------------------------------------------------------------

  startRun(input: StartVerificationRunInput): VerificationRun {
    const id = newId()
    this.store.db
      .prepare(`
        INSERT INTO verification_runs (
          id, workflow_id, task_id, attempt_id, integration_run_id, scope, worktree_path, base_commit, head_commit,
          implementer_agent_id, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
      `)
      .run(
        id,
        input.workflowId,
        input.taskId,
        input.attemptId,
        input.integrationRunId,
        input.scope,
        input.worktreePath,
        input.baseCommit,
        input.headCommit,
        input.implementerAgentId,
        now()
      )
    return this.getRun(id)!
  }

  updateRun(id: string, patch: VerificationRunPatch): VerificationRun {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof VerificationRunPatch, unknown]>
    if (entries.length > 0) {
      const assignments = entries.map(([key]) => `${RUN_PATCH_COLUMNS[key]} = ?`).join(', ')
      const values = entries.map(([key, value]) => (key === 'changedFiles' ? toJson(value) : value))
      this.store.db.prepare(`UPDATE verification_runs SET ${assignments} WHERE id = ?`).run(...values, id)
    }
    return this.getRun(id)!
  }

  getRun(id: string): VerificationRun | null {
    const row = this.store.db.prepare('SELECT * FROM verification_runs WHERE id = ?').get(id) as RunRow | undefined
    return row ? mapRun(row) : null
  }

  listRunsByTask(taskId: string): VerificationRun[] {
    return (
      this.store.db.prepare('SELECT * FROM verification_runs WHERE task_id = ? ORDER BY created_at ASC, rowid ASC').all(taskId) as RunRow[]
    ).map(mapRun)
  }

  listRunsByWorkflow(workflowId: string): VerificationRun[] {
    return (
      this.store.db
        .prepare('SELECT * FROM verification_runs WHERE workflow_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(workflowId) as RunRow[]
    ).map(mapRun)
  }

  /** The newest PASSED task-scope run of a task (its verified head). */
  latestPassedTaskRun(taskId: string): VerificationRun | null {
    const row = this.store.db
      .prepare("SELECT * FROM verification_runs WHERE task_id = ? AND scope = 'task' AND status = 'passed' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(taskId) as RunRow | undefined
    return row ? mapRun(row) : null
  }

  // -- checks ----------------------------------------------------------------

  addCheck(input: InsertVerificationCheckInput): VerificationCheck {
    const id = newId()
    const next = this.store.db
      .prepare('SELECT COALESCE(MAX(sequence), -1) + 1 AS seq FROM verification_checks WHERE run_id = ?')
      .get(input.runId) as { seq: number }
    this.store.db
      .prepare(`
        INSERT INTO verification_checks (
          id, run_id, sequence, kind, name, status, exit_code, duration_ms, execution_id, artifact_id, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.runId,
        next.seq,
        input.kind,
        input.name,
        input.status,
        input.exitCode ?? null,
        input.durationMs ?? null,
        input.executionId ?? null,
        input.artifactId ?? null,
        toJson(input.details ?? {}),
        now()
      )
    return mapCheck(this.store.db.prepare('SELECT * FROM verification_checks WHERE id = ?').get(id) as CheckRow)
  }

  listChecks(runId: string): VerificationCheck[] {
    return (
      this.store.db.prepare('SELECT * FROM verification_checks WHERE run_id = ? ORDER BY sequence ASC').all(runId) as CheckRow[]
    ).map(mapCheck)
  }

  // -- reviews ---------------------------------------------------------------

  addReview(input: InsertReviewResultInput): ReviewResult {
    const id = newId()
    this.store.db
      .prepare(`
        INSERT INTO review_results (
          id, run_id, workflow_id, task_id, attempt_id, head_commit, reviewer_agent_id, model_id, status, overall,
          criteria_json, findings_json, problem, raw_artifact_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.runId,
        input.workflowId,
        input.taskId,
        input.attemptId,
        input.headCommit,
        input.reviewerAgentId,
        input.modelId,
        input.status,
        input.overall,
        toJson(input.criteria),
        toJson(input.findings),
        input.problem,
        input.rawArtifactId,
        now()
      )
    return mapReview(this.store.db.prepare('SELECT * FROM review_results WHERE id = ?').get(id) as ReviewRow)
  }

  listReviews(runId: string): ReviewResult[] {
    return (
      this.store.db.prepare('SELECT * FROM review_results WHERE run_id = ? ORDER BY created_at ASC, rowid ASC').all(runId) as ReviewRow[]
    ).map(mapReview)
  }
}
