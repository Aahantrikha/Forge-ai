/**
 * LOCAL view types for the task-W IPC channels (verification / task detail /
 * integration / merge / approvals / report / settings). Their shared types are
 * not in this base, so the renderer defines the shapes it displays and
 * normalizes whatever main returns into them. Field names follow task F's
 * domain (src/shared/domain/{verification,integration}.ts on the F branch).
 *
 * Normalizers never invent values: a missing field becomes null / [] and the
 * UI shows "—" or an explicit empty state.
 */

type Rec = Record<string, unknown>

function isRec(value: unknown): value is Rec {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function rec(value: unknown): Rec {
  return isRec(value) ? value : {}
}
function str(source: Rec, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string') return value
  }
  return null
}
function num(source: Rec, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}
function bool(source: Rec, ...keys: string[]): boolean | null {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'boolean') return value
  }
  return null
}
function arr(source: Rec, ...keys: string[]): unknown[] {
  for (const key of keys) {
    const value = source[key]
    if (Array.isArray(value)) return value
  }
  return []
}
function strings(values: unknown[]): string[] {
  return values.filter((value): value is string => typeof value === 'string')
}

// ---------------------------------------------------------------------------
// Verification profile
// ---------------------------------------------------------------------------

export interface VerificationCommandView {
  name: string
  executable: string
  args: string[]
  timeoutMs: number
}

export interface VerificationProposalView {
  command: VerificationCommandView
  source: string | null
  reason: string | null
}

export interface VerificationProfileView {
  profile: {
    id: string
    version: number | null
    status: string
    commands: VerificationCommandView[]
    commandsHash: string | null
    decidedBy: string | null
    decidedAt: number | null
    createdAt: number | null
  } | null
  /**
   * FAIL CLOSED: true only when main says `approved === true` (W contract
   * `{ profile, approved, proposed }`) or the profile status is exactly
   * 'approved'. Never inferred from any other literal.
   */
  approved: boolean
  proposals: VerificationProposalView[]
}

function command(value: unknown): VerificationCommandView | null {
  const source = rec(value)
  const name = str(source, 'name')
  const executable = str(source, 'executable')
  if (!name || !executable) return null
  return { name, executable, args: strings(arr(source, 'args')), timeoutMs: num(source, 'timeoutMs') ?? 0 }
}

export function normalizeVerificationProfile(value: unknown): VerificationProfileView {
  const source = rec(value)
  const profileSource = isRec(source.profile) ? source.profile : isRec(source.commands) || Array.isArray(source.commands) ? source : null
  const profile = profileSource
    ? {
        id: str(profileSource, 'id') ?? '',
        version: num(profileSource, 'version'),
        status: str(profileSource, 'status') ?? 'unknown',
        commands: arr(profileSource, 'commands').map(command).filter((item): item is VerificationCommandView => !!item),
        commandsHash: str(profileSource, 'commandsHash'),
        decidedBy: str(profileSource, 'decidedBy'),
        decidedAt: num(profileSource, 'decidedAt'),
        createdAt: num(profileSource, 'createdAt'),
      }
    : null
  const proposals = arr(source, 'proposals', 'proposed')
    .map((item): VerificationProposalView | null => {
      const entry = rec(item)
      const cmd = command(entry.command ?? entry)
      return cmd ? { command: cmd, source: str(entry, 'source'), reason: str(entry, 'reason') } : null
    })
    .filter((item): item is VerificationProposalView => !!item)
  const approved = !!profile && (source.approved === true || (source.approved === undefined && profile.status === 'approved'))
  return { profile, approved, proposals }
}

/** Editable command row (strings) <-> VerificationCommandView. Args are one per line. */
export interface CommandFormRow {
  name: string
  executable: string
  argsText: string
  timeoutSeconds: string
}

export function commandToRow(cmd: VerificationCommandView): CommandFormRow {
  return { name: cmd.name, executable: cmd.executable, argsText: cmd.args.join('\n'), timeoutSeconds: String(Math.round(cmd.timeoutMs / 1000)) }
}

export const MAX_VERIFICATION_COMMANDS = 20
export const MAX_VERIFICATION_TIMEOUT_SECONDS = 3600

/** Mirrors task F's VerificationCommandSchema bounds; main re-validates. */
export function rowsToCommands(rows: CommandFormRow[]): { commands: VerificationCommandView[] | null; errors: string[] } {
  const errors: string[] = []
  if (rows.length === 0) errors.push('Add at least one verification command.')
  if (rows.length > MAX_VERIFICATION_COMMANDS) errors.push(`At most ${MAX_VERIFICATION_COMMANDS} commands.`)
  const commands = rows.map((row, index) => {
    const label = `Command ${index + 1}`
    const name = row.name.trim()
    const executable = row.executable.trim()
    const args = row.argsText.split(/\r?\n/).filter((line) => line.length > 0)
    const seconds = /^\d+$/.test(row.timeoutSeconds.trim()) ? Number(row.timeoutSeconds.trim()) : NaN
    if (!name || name.length > 80) errors.push(`${label}: name is required (max 80 characters).`)
    if (!executable || executable.length > 260) errors.push(`${label}: executable is required (max 260 characters).`)
    if (/\s/.test(executable)) errors.push(`${label}: executable must be a single program (put arguments on separate lines).`)
    if (args.length > 64) errors.push(`${label}: at most 64 arguments.`)
    if (args.some((arg) => arg.length > 4096 || arg.includes('\0'))) errors.push(`${label}: an argument is too long or invalid.`)
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_VERIFICATION_TIMEOUT_SECONDS) {
      errors.push(`${label}: timeout must be 1–${MAX_VERIFICATION_TIMEOUT_SECONDS} seconds.`)
    }
    return { name, executable, args, timeoutMs: (Number.isFinite(seconds) ? seconds : 0) * 1000 }
  })
  return errors.length > 0 ? { commands: null, errors } : { commands, errors }
}

// ---------------------------------------------------------------------------
// Task detail / diff / logs
// ---------------------------------------------------------------------------

export interface AttemptView {
  id: string
  attempt: number | null
  state: string
  failureClass: string | null
  failureReason: string | null
  profileId: string | null
  profileVersion: number | null
  maxAttempts: number | null
  startedAt: number | null
  finishedAt: number | null
}

export interface CheckView {
  id: string
  kind: string | null
  name: string
  status: string
  command: string | null
  exitCode: number | null
  durationMs: number | null
  outputExcerpt: string | null
}

export interface CriterionView {
  criterion: string
  verdict: 'met' | 'not_met' | 'unclear'
  evidence: string
}

export interface ReviewFindingView {
  severity: string
  message: string
  file: string | null
}

export interface ReviewView {
  id: string
  status: string
  overall: string | null
  modelId: string | null
  reviewerAgentId: string | null
  criteria: CriterionView[]
  findings: ReviewFindingView[]
  problem: string | null
}

export interface ScanFindingView {
  kind: string
  message: string
  file: string | null
}

export interface VerificationRunView {
  id: string
  status: string
  failureClass: string | null
  failureReason: string | null
  headCommit: string | null
  checks: CheckView[]
}

export interface TaskDetailView {
  taskId: string
  title: string | null
  status: string | null
  objective: string | null
  attemptCount: number | null
  maxAttempts: number | null
  attempts: AttemptView[]
  changedFiles: string[]
  verification: VerificationRunView[]
  reviews: ReviewView[]
  findings: ScanFindingView[]
}

function attempt(value: unknown): AttemptView {
  const source = rec(value)
  return {
    id: str(source, 'id') ?? '',
    attempt: num(source, 'attempt', 'attemptNumber'),
    state: str(source, 'state', 'status') ?? 'unknown',
    failureClass: str(source, 'failureClass'),
    failureReason: str(source, 'failureReason'),
    profileId: str(source, 'profileId'),
    profileVersion: num(source, 'profileVersion'),
    maxAttempts: num(source, 'maxAttempts'),
    startedAt: num(source, 'startedAt', 'createdAt'),
    finishedAt: num(source, 'finishedAt'),
  }
}

function commandText(details: Rec): string | null {
  const direct = str(details, 'command', 'commandLine')
  if (direct) return direct
  const executable = str(details, 'executable')
  if (!executable) return null
  return [executable, ...strings(arr(details, 'args'))].join(' ')
}

export function normalizeCheck(value: unknown): CheckView {
  const source = rec(value)
  const details = rec(source.details)
  const savedDiagnostics = [
    str(details, 'error') ? `Error: ${str(details, 'error')}` : null,
    str(details, 'reason') ? `Reason: ${str(details, 'reason')}` : null,
  ].filter((item): item is string => item !== null)
  return {
    id: str(source, 'id') ?? '',
    kind: str(source, 'kind'),
    name: str(source, 'name') ?? '(unnamed check)',
    status: str(source, 'status') ?? 'unknown',
    command: commandText(source) ?? commandText(details),
    exitCode: num(source, 'exitCode'),
    durationMs: num(source, 'durationMs'),
    outputExcerpt:
      str(source, 'outputExcerpt', 'output') ??
      str(details, 'outputExcerpt', 'excerpt', 'output', 'message') ??
      (savedDiagnostics.length > 0 ? savedDiagnostics.join('\n') : null),
  }
}

function verdict(value: unknown): CriterionView['verdict'] {
  return value === 'met' || value === 'not_met' ? value : 'unclear'
}

export function normalizeReview(value: unknown): ReviewView {
  const source = rec(value)
  return {
    id: str(source, 'id') ?? '',
    status: str(source, 'status') ?? 'unknown',
    overall: str(source, 'overall'),
    modelId: str(source, 'modelId'),
    reviewerAgentId: str(source, 'reviewerAgentId'),
    criteria: arr(source, 'criteria').map((item) => {
      const entry = rec(item)
      return { criterion: str(entry, 'criterion') ?? '', verdict: verdict(entry.verdict), evidence: str(entry, 'evidence') ?? '' }
    }),
    findings: arr(source, 'findings').map((item) => {
      const entry = rec(item)
      return { severity: str(entry, 'severity') ?? 'info', message: str(entry, 'message') ?? '', file: str(entry, 'file') }
    }),
    problem: str(source, 'problem'),
  }
}

function verificationRun(value: unknown): VerificationRunView {
  const source = rec(value)
  return {
    id: str(source, 'id') ?? '',
    status: str(source, 'status') ?? 'unknown',
    failureClass: str(source, 'failureClass'),
    failureReason: str(source, 'failureReason'),
    headCommit: str(source, 'headCommit'),
    checks: arr(source, 'checks').map(normalizeCheck),
  }
}

function scanFinding(value: unknown): ScanFindingView {
  const source = rec(value)
  return {
    kind: str(source, 'kind', 'type', 'class') ?? 'finding',
    message: str(source, 'message', 'reason', 'detail') ?? '',
    file: str(source, 'file', 'path'),
  }
}

/**
 * W contract evidence `{ runs, checks, reviews }`: checks are attached to
 * their run by `runId`; runs are returned newest first by main.
 */
function evidenceRuns(evidence: Rec): VerificationRunView[] {
  const checks = arr(evidence, 'checks').map((item) => ({ runId: str(rec(item), 'runId'), check: normalizeCheck(item) }))
  return arr(evidence, 'runs').map((item) => {
    const run = verificationRun(item)
    return { ...run, checks: [...run.checks, ...checks.filter((entry) => entry.runId === run.id).map((entry) => entry.check)] }
  })
}

function isEvidence(value: unknown): value is Rec {
  return isRec(value) && Array.isArray(value.runs)
}

export function normalizeTaskDetail(value: unknown, taskId: string): TaskDetailView {
  const source = rec(value)
  const task = rec(source.task)
  if (isEvidence(source.verification)) {
    const evidence = source.verification
    return {
      taskId: str(task, 'id') ?? taskId,
      title: str(task, 'title') ?? str(source, 'title'),
      status: str(task, 'status') ?? str(source, 'status'),
      objective: str(task, 'objective'),
      attemptCount: num(task, 'attemptCount'),
      maxAttempts: num(task, 'maxAttempts'),
      attempts: arr(source, 'attempts').map(attempt).sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0)),
      changedFiles: strings(arr(source, 'changedFiles')),
      verification: evidenceRuns(evidence),
      reviews: [...arr(evidence, 'reviews'), ...arr(source, 'reviews')].map(normalizeReview),
      findings: [...arr(source, 'findings', 'scopeFindings'), ...arr(source, 'secretFindings')].map(scanFinding),
    }
  }
  const runsRaw = arr(source, 'verificationRuns', 'verification')
  const singleRun = isRec(source.verification) ? [source.verification] : []
  const runs = (runsRaw.length > 0 ? runsRaw : singleRun).map(verificationRun)
  return {
    taskId: str(task, 'id') ?? taskId,
    title: str(task, 'title') ?? str(source, 'title'),
    status: str(task, 'status') ?? str(source, 'status'),
    objective: str(task, 'objective'),
    attemptCount: num(task, 'attemptCount'),
    maxAttempts: num(task, 'maxAttempts'),
    attempts: arr(source, 'attempts').map(attempt).sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0)),
    changedFiles: strings(arr(source, 'changedFiles')),
    verification: runs,
    reviews: arr(source, 'reviews', 'reviewResults').map(normalizeReview),
    findings: [...arr(source, 'findings', 'scopeFindings'), ...arr(source, 'secretFindings')].map(scanFinding),
  }
}

export interface DiffPayloadView {
  diff: string
  truncated: boolean
  diffHash: string | null
  files: string[]
}

export function normalizeDiff(value: unknown): DiffPayloadView {
  if (typeof value === 'string') return { diff: value, truncated: false, diffHash: null, files: [] }
  const source = rec(value)
  return {
    diff: str(source, 'diff', 'patch', 'unifiedDiff') ?? '',
    truncated: bool(source, 'truncated') ?? false,
    diffHash: str(source, 'diffHash'),
    // W contract: files are `{ path, status, additions, deletions }`; plain strings are still accepted.
    files: arr(source, 'files', 'changedFiles')
      .map((item) => (typeof item === 'string' ? item : str(rec(item), 'path')))
      .filter((item): item is string => typeof item === 'string' && item.length > 0),
  }
}

export interface LogEntryView {
  sequence: number | null
  stream: string | null
  text: string
  at: number | null
}

export interface LogsPageView {
  entries: LogEntryView[]
  nextCursor: string | number | null
  total: number | null
}

export function normalizeLogs(value: unknown): LogsPageView {
  const source = rec(value)
  const cursor = source.nextCursor
  return {
    entries: arr(source, 'entries', 'logs', 'items').map((item) => {
      if (typeof item === 'string') return { sequence: null, stream: null, text: item, at: null }
      const entry = rec(item)
      return {
        sequence: num(entry, 'sequence'),
        stream: str(entry, 'stream', 'level', 'kind'),
        text: str(entry, 'text', 'chunk', 'message', 'line') ?? '',
        at: num(entry, 'ts', 'at', 'occurredAt', 'createdAt'),
      }
    }),
    nextCursor: typeof cursor === 'string' || typeof cursor === 'number' ? cursor : null,
    total: num(source, 'total'),
  }
}

// ---------------------------------------------------------------------------
// Integration / merge
// ---------------------------------------------------------------------------

export interface IntegrationView {
  runId: string | null
  status: string
  branch: string | null
  baseCommit: string | null
  headCommit: string | null
  diffHash: string | null
  mergeOrder: string[]
  mergedTasks: Array<{ taskId: string; headCommit: string | null; mergeCommit: string | null }>
  overlaps: Array<{ taskIds: string[]; files: string[] }>
  conflicts: Array<{ taskIds: string[]; files: string[] }>
  verification: VerificationRunView | null
  failureReason: string | null
}

function pairs(values: unknown[]): Array<{ taskIds: string[]; files: string[] }> {
  return values.map((item) => {
    const entry = rec(item)
    return { taskIds: strings(arr(entry, 'taskIds')), files: strings(arr(entry, 'files')) }
  })
}

/**
 * Main returns null (or { run: null }) when no integration exists yet.
 * W contract: `{ status, runs (newest first), conflicts, overlaps, diffHash, files, verification }`;
 * no runs => null.
 */
export function normalizeIntegration(value: unknown): IntegrationView | null {
  if (!isRec(value)) return null
  if (Array.isArray(value.runs)) {
    const latest = value.runs.find(isRec)
    if (!latest) return null
    const verification = isEvidence(value.verification) ? evidenceRuns(value.verification)[0] ?? null : null
    return {
      runId: str(latest, 'id'),
      status: str(latest, 'status') ?? str(value, 'status') ?? 'unknown',
      branch: str(latest, 'branch'),
      baseCommit: str(latest, 'baseCommit'),
      headCommit: str(latest, 'headCommit'),
      diffHash: str(value, 'diffHash') ?? str(latest, 'diffHash'),
      mergeOrder: strings(arr(latest, 'mergeOrder')),
      mergedTasks: arr(latest, 'mergedTasks').map((item) => {
        const entry = rec(item)
        return { taskId: str(entry, 'taskId') ?? '', headCommit: str(entry, 'headCommit'), mergeCommit: str(entry, 'mergeCommit') }
      }),
      overlaps: pairs(arr(value, 'overlaps').length > 0 ? arr(value, 'overlaps') : arr(latest, 'overlaps')),
      conflicts: pairs(arr(value, 'conflicts').filter((item) => str(rec(item), 'integrationRunId') === null || str(rec(item), 'integrationRunId') === str(latest, 'id'))),
      verification,
      failureReason: str(latest, 'failureReason'),
    }
  }
  const run = isRec(value.run) ? value.run : isRec(value.integration) ? value.integration : value.run === null ? null : value
  if (!run || !str(run, 'status')) return null
  const verificationSource = value.verification ?? run.verification
  return {
    runId: str(run, 'id'),
    status: str(run, 'status') ?? 'unknown',
    branch: str(run, 'branch'),
    baseCommit: str(run, 'baseCommit'),
    headCommit: str(run, 'headCommit'),
    diffHash: str(run, 'diffHash'),
    mergeOrder: strings(arr(run, 'mergeOrder')),
    mergedTasks: arr(run, 'mergedTasks').map((item) => {
      const entry = rec(item)
      return { taskId: str(entry, 'taskId') ?? '', headCommit: str(entry, 'headCommit'), mergeCommit: str(entry, 'mergeCommit') }
    }),
    overlaps: arr(run, 'overlaps').map((item) => {
      const entry = rec(item)
      return { taskIds: strings(arr(entry, 'taskIds')), files: strings(arr(entry, 'files')) }
    }),
    conflicts: [...arr(value, 'conflicts'), ...(value === run ? [] : arr(run, 'conflicts'))].map((item) => {
      const entry = rec(item)
      return { taskIds: strings(arr(entry, 'taskIds')), files: strings(arr(entry, 'files')) }
    }),
    verification: isRec(verificationSource)
      ? { ...verificationRun(verificationSource), checks: [...verificationRun(verificationSource).checks, ...arr(value, 'checks').map(normalizeCheck)] }
      : arr(value, 'checks').length > 0
        ? { id: '', status: 'unknown', failureClass: null, failureReason: null, headCommit: null, checks: arr(value, 'checks').map(normalizeCheck) }
        : null,
    failureReason: str(run, 'failureReason'),
  }
}

export interface MergeView {
  id: string | null
  approvalId: string | null
  status: string
  targetBranch: string | null
  sourceRef: string | null
  sourceHeadSha: string | null
  targetHeadSha: string | null
  diffHash: string | null
  staleReason: string | null
  mergeCommitSha: string | null
  decidedBy: string | null
  decidedAt: number | null
  executedAt: number | null
}

export function normalizeMerge(value: unknown): MergeView | null {
  if (!isRec(value)) return null
  const source = isRec(value.merge) ? value.merge : isRec(value.approval) ? value.approval : value.merge === null ? null : value
  if (!source) return null
  const binding = rec(source.binding ?? source.proposal ?? value.proposal)
  const rawStatus = str(source, 'status')
  // W contract: `stale: true` marks an open (pending / approved) approval that no longer matches live git state.
  const status = value.stale === true && (rawStatus === 'pending' || rawStatus === 'approved') ? 'stale' : rawStatus
  if (!status && !str(binding, 'targetBranch')) return null
  return {
    id: str(source, 'id'),
    approvalId: str(source, 'approvalId'),
    status: status ?? 'proposed',
    targetBranch: str(binding, 'targetBranch') ?? str(source, 'targetBranch'),
    sourceRef: str(binding, 'sourceRef') ?? str(source, 'sourceRef'),
    sourceHeadSha: str(binding, 'sourceHeadSha') ?? str(source, 'sourceHeadSha'),
    targetHeadSha: str(binding, 'targetHeadSha') ?? str(source, 'targetHeadSha'),
    diffHash: str(binding, 'diffHash') ?? str(source, 'diffHash'),
    staleReason: str(source, 'staleReason'),
    // The workflow result can refer to an older approval. Only this record supplies its commit.
    mergeCommitSha: str(source, 'mergeCommitSha'),
    decidedBy: str(source, 'decidedBy'),
    decidedAt: num(source, 'decidedAt'),
    executedAt: num(source, 'executedAt'),
  }
}

// ---------------------------------------------------------------------------
// Approvals / report / settings
// ---------------------------------------------------------------------------

export interface ApprovalHistoryRow {
  id: string
  workflowId: string | null
  type: string
  hash: string | null
  status: string
  requestedBy: string | null
  decidedBy: string | null
  requestedAt: number | null
  decidedAt: number | null
  summary: string | null
}

export function normalizeApprovalHistory(value: unknown): ApprovalHistoryRow[] {
  const list = Array.isArray(value) ? value : arr(rec(value), 'approvals', 'items', 'entries')
  return list
    .map((item) => {
      const entry = rec(item)
      return {
        id: str(entry, 'id') ?? '',
        workflowId: str(entry, 'workflowId'),
        type: str(entry, 'actionType', 'type') ?? 'unknown',
        hash: str(entry, 'actionPayloadHash', 'hash', 'bindingHash'),
        status: str(entry, 'status') ?? 'unknown',
        requestedBy: str(entry, 'requestedBy'),
        decidedBy: str(entry, 'decidedBy'),
        requestedAt: num(entry, 'createdAt', 'requestedAt'),
        decidedAt: num(entry, 'decidedAt'),
        summary: str(entry, 'requestedAction', 'summary'),
      }
    })
    .sort((a, b) => (b.requestedAt ?? 0) - (a.requestedAt ?? 0))
}

export interface ReportView {
  markdown: string | null
  json: unknown
}

export function normalizeReport(value: unknown): ReportView | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return { markdown: value, json: null }
  const source = rec(value)
  const markdown = str(source, 'markdown', 'reportMarkdown')
  const json = source.json ?? source.report ?? source.data ?? null
  if (markdown === null && json === null) return null
  return { markdown, json }
}

export interface DefaultModelView {
  providerId: string
  modelId: string
}

export function normalizeDefaultModel(value: unknown): DefaultModelView | null {
  const source = rec(isRec(value) && isRec(value.model) ? value.model : value)
  const providerId = str(source, 'providerId')
  const modelId = str(source, 'modelId')
  return providerId && modelId ? { providerId, modelId } : null
}
