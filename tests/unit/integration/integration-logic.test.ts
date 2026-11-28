import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '../../../electron/integration/delivery-report'
import { dependencyOrder, detectOverlaps } from '../../../electron/integration/integration-service'
import { collidingPaths, hashMergeBinding, pathKey } from '../../../electron/integration/merge-approval-service'
import type { MergeBinding, Task } from '../../../src/shared/domain'

function task(id: string, dependencies: string[] = [], priority = 0, createdAt = 0): Task {
  return {
    id,
    workflowId: 'w',
    parentTaskId: null,
    objective: id,
    description: '',
    taskType: 'coding',
    status: 'completed',
    dependencies,
    expectedOutput: '',
    acceptanceCriteria: [],
    fileOwnership: [],
    assignedAgentId: null,
    priority,
    maxAttempts: 3,
    attemptCount: 1,
    executionLimits: { timeoutMs: 1, tokenBudget: 1, maxRetries: 0, maxRecursionDepth: 0 },
    resultSummary: null,
    createdAt,
    updatedAt: createdAt,
    startedAt: null,
    completedAt: null,
  }
}

describe('dependencyOrder', () => {
  it('orders dependencies first, deterministically', () => {
    const order = dependencyOrder([task('c', ['a', 'b']), task('b', ['a'], 0, 2), task('a', [], 0, 3), task('d', [], 5, 9)])
    expect(order.map((entry) => entry.id)).toEqual(['d', 'a', 'b', 'c'])
  })

  it('rejects cycles and unknown dependencies', () => {
    expect(() => dependencyOrder([task('a', ['b']), task('b', ['a'])])).toThrowError(/cycle/)
    expect(() => dependencyOrder([task('a', ['zzz'])])).toThrowError(/outside the workflow/)
  })
})

describe('detectOverlaps', () => {
  it('flags every pair of tasks whose changed files intersect', () => {
    const changed = new Map([
      ['t1', ['a.ts', 'shared.ts']],
      ['t2', ['b.ts']],
      ['t3', ['shared.ts', 'b.ts']],
    ])
    expect(detectOverlaps(['t1', 't2', 't3'], changed)).toEqual([
      { taskIds: ['t1', 't3'], files: ['shared.ts'] },
      { taskIds: ['t2', 't3'], files: ['b.ts'] },
    ])
  })
})

describe('hashMergeBinding', () => {
  const binding: MergeBinding = {
    repoPath: 'C:/repo',
    sourceRef: 'refs/heads/forge/w/integration',
    sourceHeadSha: 'a'.repeat(40),
    targetBranch: 'main',
    targetHeadSha: 'b'.repeat(40),
    diffHash: 'c'.repeat(64),
  }
  it('changes when any bound value changes', () => {
    const base = hashMergeBinding('w', 'run', binding)
    for (const key of Object.keys(binding) as Array<keyof MergeBinding>) {
      expect(hashMergeBinding('w', 'run', { ...binding, [key]: `${binding[key]}x` })).not.toBe(base)
    }
    expect(hashMergeBinding('w', 'other-run', binding)).not.toBe(base)
    expect(hashMergeBinding('w', 'run', { ...binding })).toBe(base)
  })
})

describe('renderMarkdown', () => {
  it('renders every section from the report data', () => {
    const markdown = renderMarkdown({
      generatedAt: 'now',
      workflow: { id: 'w', objective: 'Ship | it', status: 'completed', baseCommit: 'b', baseBranch: 'main' },
      project: { name: 'P', path: '/p' },
      tasks: [{ id: 't', objective: 'T', status: 'completed', assignments: [{ profile: 'coder@2' }], attempts: [{ attempt: 1, state: 'succeeded', failureClass: null, agentId: 'ag', modelId: 'm' }] }],
      verification: [{ scope: 'task', taskId: 't', status: 'passed', failureClass: null, baseCommit: 'b', headCommit: 'h', diffHash: 'd', changedFiles: ['x'], failureReason: null, checks: [{ kind: 'command', name: 'tests', status: 'passed', exitCode: 0, durationMs: 5 }], reviews: [{ reviewerAgentId: 'r', modelId: 'm', status: 'valid', overall: 'pass', problem: null, criteria: [{ criterion: 'c', verdict: 'met', evidence: 'e' }] }] }],
      integration: [{ id: 'i', branch: 'forge/w/integration', status: 'merged', headCommit: 'h2', diffHash: 'd2', mergeOrder: ['t'], overlaps: [{ taskIds: ['t', 'u'], files: ['f'] }], failureReason: null }],
      conflicts: [{ taskIds: ['t', 'u'], files: ['f'] }],
      approvals: [{ actionType: 'git_merge', status: 'consumed', hash: 'hh', requestedBy: 'forge', decidedBy: 'user', decidedAt: 'then' }],
      mergeApprovals: [{ id: 'm', status: 'consumed', bindingHash: 'bh', binding: { sourceRef: 's', sourceHeadSha: 'ss', targetBranch: 'main', targetHeadSha: 'tt', diffHash: 'd2' }, staleReason: null }],
      merge: { targetBranch: 'main', mergeCommitSha: 'mm', mode: 'merge_in_worktree', executedAt: 'then' },
    })
    expect(markdown).toContain('# Delivery report: Ship \\| it')
    expect(markdown).toContain('coder@2')
    expect(markdown).toContain('| command | tests | passed | 0 | 5 |')
    expect(markdown).toContain('Overlap flagged: t + u on f')
    expect(markdown).toContain('Conflict: tasks t, u on f')
    expect(markdown).toContain('`hh`')
    expect(markdown).toContain('Merged into `main` as `mm`')
  })
})

describe('collidingPaths (R4)', () => {
  it('detects exact files, files under ignored directories and occupied paths below a written file', () => {
    expect(collidingPaths(['cfg/local.json', 'src/a.ts', 'build', 'docs/x.md'], ['cfg/local.json', 'node_modules/', 'build/out.js', 'docs/'])).toEqual(['build', 'cfg/local.json', 'docs/x.md'])
    expect(collidingPaths(['src/a.ts'], ['src/a.ts.bak', 'srcx/'])).toEqual([])
  })
})

describe('case-insensitive collisions (N1)', () => {
  const insensitive = { caseInsensitive: true, normalizeUnicode: true }
  it('folds case (and NFC) when the file system is case-insensitive', () => {
    expect(collidingPaths(['CFG/Local.json'], ['cfg/local.json'], insensitive)).toEqual(['CFG/Local.json'])
    expect(collidingPaths(['Build/Out.js'], ['build/'], insensitive)).toEqual(['Build/Out.js'])
    expect(collidingPaths(['CFG/Local.json'], ['cfg/local.json'])).toEqual([])
    const decomposed = 'café.txt'
    expect(pathKey(decomposed, insensitive)).toBe(pathKey('CAFÉ.txt', insensitive))
    expect(collidingPaths(['CAFÉ.txt'], [decomposed], insensitive)).toEqual(['CAFÉ.txt'])
  })
})