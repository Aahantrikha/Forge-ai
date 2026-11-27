import type { Artifact } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import type { VerificationArtifactStore } from '../verification/artifact-store'
import type { AttemptResultSource } from '../verification/ports'

/**
 * Per-workflow delivery report (markdown + JSON), reconstructed from the
 * durable audit only: tasks, assignments (profile@version), attempts, changed
 * files, commits, verification checks, independent reviews, integration
 * conflicts / overlaps, approvals (hashes, actors, timestamps) and the merge.
 */

export interface DeliveryReport {
  json: Record<string, unknown>
  markdown: string
  jsonArtifact: Artifact
  markdownArtifact: Artifact
}

function iso(value: number | null | undefined): string | null {
  return typeof value === 'number' ? new Date(value).toISOString() : null
}

function cell(value: unknown): string {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export class DeliveryReportService {
  constructor(
    private readonly repositories: Repositories,
    private readonly artifacts: VerificationArtifactStore,
    private readonly attemptResults?: AttemptResultSource
  ) {}

  collect(workflowId: string): Record<string, unknown> {
    const repos = this.repositories
    const workflow = repos.workflows.getById(workflowId)
    if (!workflow) throw new ForgeErrorImpl('NOT_FOUND', 'Workflow not found.', { workflowId })
    const project = repos.projects.getById(workflow.projectId)
    const assignments = repos.taskAssignments.listByWorkflow(workflowId)
    const runs = repos.verification.listRunsByWorkflow(workflowId)
    const tasks = repos.tasks.listByWorkflow(workflowId).map((task) => ({
      id: task.id,
      objective: task.objective,
      status: task.status,
      dependencies: task.dependencies,
      fileOwnership: task.fileOwnership,
      acceptanceCriteria: task.acceptanceCriteria,
      failureReason: task.failureReason ?? null,
      completedAt: iso(task.completedAt),
      assignments: assignments
        .filter((assignment) => assignment.taskId === task.id)
        .map((assignment) => ({ id: assignment.id, profile: `${assignment.profileId}@${assignment.profileVersion}`, mode: assignment.mode, actor: assignment.actor, status: assignment.status })),
      attempts: repos.dispatch.listByTask(task.id).map((attempt) => {
        const result = this.attemptResults?.get(attempt.id) ?? null
        return {
          id: attempt.id,
          attempt: attempt.attempt,
          state: attempt.state,
          profile: `${attempt.profileId}@${attempt.profileVersion}`,
          failureClass: attempt.failureClass,
          failureReason: attempt.failureReason,
          agentId: result?.agentId ?? null,
          modelId: result?.modelId ?? null,
          baseCommit: result?.baseCommit ?? null,
          headCommit: result?.headCommit ?? null,
          startedAt: iso(attempt.startedAt),
          finishedAt: iso(attempt.finishedAt),
        }
      }),
    }))
    const verification = runs.map((run) => ({
      id: run.id,
      scope: run.scope,
      taskId: run.taskId,
      attemptId: run.attemptId,
      integrationRunId: run.integrationRunId,
      baseCommit: run.baseCommit,
      headCommit: run.headCommit,
      implementerAgentId: run.implementerAgentId,
      diffHash: run.diffHash,
      diffArtifactId: run.diffArtifactId,
      changedFiles: run.changedFiles,
      profileId: run.profileId,
      profileHash: run.profileHash,
      status: run.status,
      failureClass: run.failureClass,
      failureReason: run.failureReason,
      createdAt: iso(run.createdAt),
      finishedAt: iso(run.finishedAt),
      checks: repos.verification.listChecks(run.id).map((check) => ({
        kind: check.kind,
        name: check.name,
        status: check.status,
        exitCode: check.exitCode,
        durationMs: check.durationMs,
        executionId: check.executionId,
        artifactId: check.artifactId,
      })),
      reviews: repos.verification.listReviews(run.id).map((review) => ({
        id: review.id,
        reviewerAgentId: review.reviewerAgentId,
        modelId: review.modelId,
        status: review.status,
        overall: review.overall,
        criteria: review.criteria,
        findings: review.findings,
        problem: review.problem,
        rawArtifactId: review.rawArtifactId,
      })),
    }))
    const mergeApprovals = repos.integration.listMergeApprovals(workflowId)
    const approvals = repos.approvals.listByWorkflow(workflowId).map((approval) => ({
      id: approval.id,
      actionType: approval.actionType,
      requestedAction: approval.requestedAction,
      hash: approval.actionPayloadHash,
      status: approval.status,
      requestedBy: approval.requestedBy,
      decidedBy: approval.decidedBy,
      createdAt: iso(approval.createdAt),
      decidedAt: iso(approval.decidedAt),
      expiresAt: iso(approval.expiresAt),
    }))
    const merged = mergeApprovals.find((approval) => approval.mergeCommitSha)
    return {
      generatedAt: new Date().toISOString(),
      workflow: {
        id: workflow.id,
        objective: workflow.objective,
        status: workflow.status,
        baseCommit: workflow.baseCommit,
        baseBranch: workflow.baseBranch,
        failureReason: workflow.failureReason,
        createdAt: iso(workflow.createdAt),
        completedAt: iso(workflow.completedAt),
      },
      project: project ? { id: project.id, name: project.name, path: project.path } : null,
      tasks,
      verification,
      integration: repos.integration.listRuns(workflowId).map((run) => ({
        id: run.id,
        status: run.status,
        branch: run.branch,
        baseCommit: run.baseCommit,
        headCommit: run.headCommit,
        diffHash: run.diffHash,
        mergeOrder: run.mergeOrder,
        mergedTasks: run.mergedTasks,
        overlaps: run.overlaps,
        failureReason: run.failureReason,
        createdAt: iso(run.createdAt),
        finishedAt: iso(run.finishedAt),
      })),
      conflicts: repos.integration.listConflicts(workflowId).map((conflict) => ({ id: conflict.id, integrationRunId: conflict.integrationRunId, taskIds: conflict.taskIds, files: conflict.files, createdAt: iso(conflict.createdAt) })),
      mergeApprovals: mergeApprovals.map((approval) => ({
        id: approval.id,
        approvalId: approval.approvalId,
        integrationRunId: approval.integrationRunId,
        binding: approval.binding,
        bindingHash: approval.bindingHash,
        status: approval.status,
        requestedBy: approval.requestedBy,
        decidedBy: approval.decidedBy,
        staleReason: approval.staleReason,
        createdAt: iso(approval.createdAt),
        decidedAt: iso(approval.decidedAt),
        executedAt: iso(approval.executedAt),
      })),
      approvals,
      merge: merged
        ? { mergeCommitSha: merged.mergeCommitSha, mode: merged.mergeMode, targetBranch: merged.binding.targetBranch, worktreePath: merged.mergeWorktreePath, executedAt: iso(merged.executedAt) }
        : null,
    }
  }

  generate(workflowId: string): DeliveryReport {
    const json = this.collect(workflowId)
    const markdown = renderMarkdown(json)
    const jsonArtifact = this.artifacts.write({ workflowId, kind: 'summary', name: `delivery-report-${workflowId}.json`, content: `${JSON.stringify(json, null, 2)}\n` })
    const markdownArtifact = this.artifacts.write({ workflowId, kind: 'summary', name: `delivery-report-${workflowId}.md`, content: markdown })
    return { json, markdown, jsonArtifact, markdownArtifact }
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the report object is rendered generically */
export function renderMarkdown(report: Record<string, any>): string {
  const lines: string[] = []
  const workflow = report.workflow
  lines.push(`# Delivery report: ${cell(workflow.objective)}`, '')
  lines.push(`- Workflow: \`${workflow.id}\` — **${workflow.status}**`)
  lines.push(`- Base: \`${workflow.baseCommit ?? 'n/a'}\` on \`${workflow.baseBranch ?? 'n/a'}\``)
  if (report.project) lines.push(`- Project: ${cell(report.project.name)} (${cell(report.project.path)})`)
  lines.push(`- Generated: ${report.generatedAt}`, '')

  lines.push('## Tasks', '', '| Task | Status | Assignment | Attempts | Agent / model |', '|---|---|---|---|---|')
  for (const task of report.tasks) {
    const assignment = task.assignments.map((entry: any) => entry.profile).join(', ') || '—'
    const attempts = task.attempts.map((entry: any) => `#${entry.attempt} ${entry.state}${entry.failureClass ? ` (${entry.failureClass})` : ''}`).join('; ') || '—'
    const agents = task.attempts.map((entry: any) => `${entry.agentId ?? '?'} / ${entry.modelId ?? '?'}`).join('; ') || '—'
    lines.push(`| ${cell(task.objective)} (\`${task.id}\`) | ${task.status} | ${cell(assignment)} | ${cell(attempts)} | ${cell(agents)} |`)
  }
  lines.push('')

  lines.push('## Verification', '')
  for (const run of report.verification) {
    lines.push(`### ${run.scope === 'task' ? `Task \`${run.taskId}\`` : `Integration \`${run.integrationRunId}\``} — ${run.status}${run.failureClass ? ` (${run.failureClass})` : ''}`)
    lines.push(`- Commits: \`${run.baseCommit}\` → \`${run.headCommit}\`; diff sha256 \`${run.diffHash ?? 'n/a'}\``)
    lines.push(`- Changed files: ${run.changedFiles.length ? run.changedFiles.map((file: string) => `\`${file}\``).join(', ') : '—'}`)
    if (run.failureReason) lines.push(`- Reason: ${cell(run.failureReason)}`)
    lines.push('', '| Check | Name | Status | Exit | Duration |', '|---|---|---|---|---|')
    for (const check of run.checks) lines.push(`| ${check.kind} | ${cell(check.name)} | ${check.status} | ${check.exitCode ?? ''} | ${check.durationMs ?? ''} |`)
    for (const review of run.reviews) {
      lines.push('', `Review by \`${review.reviewerAgentId ?? 'n/a'}\` (${review.modelId ?? 'model n/a'}): **${review.status} / ${review.overall}**${review.problem ? ` — ${cell(review.problem)}` : ''}`)
      for (const criterion of review.criteria) lines.push(`- ${criterion.verdict}: ${cell(criterion.criterion)}${criterion.evidence ? ` — ${cell(criterion.evidence)}` : ''}`)
    }
    lines.push('')
  }

  lines.push('## Integration', '')
  for (const run of report.integration) {
    lines.push(`- Run \`${run.id}\` on \`${run.branch ?? 'n/a'}\`: **${run.status}**; head \`${run.headCommit ?? 'n/a'}\`; diff \`${run.diffHash ?? 'n/a'}\``)
    lines.push(`  - Merge order: ${run.mergeOrder.map((id: string) => `\`${id}\``).join(' → ')}`)
    for (const overlap of run.overlaps) lines.push(`  - Overlap flagged: ${overlap.taskIds.join(' + ')} on ${overlap.files.join(', ')}`)
    if (run.failureReason) lines.push(`  - ${cell(run.failureReason)}`)
  }
  for (const conflict of report.conflicts) lines.push(`- Conflict: tasks ${conflict.taskIds.join(', ')} on ${conflict.files.join(', ') || '(no file list)'}`)
  lines.push('')

  lines.push('## Approvals', '', '| Action | Status | Hash | Requested by | Decided by | Decided at |', '|---|---|---|---|---|---|')
  for (const approval of report.approvals) {
    lines.push(`| ${approval.actionType} | ${approval.status} | \`${approval.hash}\` | ${cell(approval.requestedBy)} | ${cell(approval.decidedBy ?? '')} | ${approval.decidedAt ?? ''} |`)
  }
  for (const merge of report.mergeApprovals) {
    lines.push(`- Merge approval \`${merge.id}\`: ${merge.status}; binding \`${merge.bindingHash}\` (${merge.binding.sourceRef} @ ${merge.binding.sourceHeadSha} → ${merge.binding.targetBranch} @ ${merge.binding.targetHeadSha}; diff ${merge.binding.diffHash})${merge.staleReason ? `; stale: ${cell(merge.staleReason)}` : ''}`)
  }
  lines.push('')
  lines.push('## Merge', '')
  lines.push(report.merge ? `Merged into \`${report.merge.targetBranch}\` as \`${report.merge.mergeCommitSha}\` (${report.merge.mode}) at ${report.merge.executedAt}. Nothing was pushed.` : 'Not merged.')
  lines.push('')
  return lines.join('\n')
}
/* eslint-enable @typescript-eslint/no-explicit-any */
