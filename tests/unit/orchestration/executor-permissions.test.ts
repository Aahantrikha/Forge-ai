import { describe, expect, it } from 'vitest'
import {
  buildApprovalFollowUp,
  buildTaskPrompt,
  computeEffectivePermissions,
} from '../../../electron/orchestration/agent-task-executor'
import { globSubsumes, intersectGlobLists, isWritableUnderNarrowing } from '../../../electron/opencode/forge-tools'
import type { ForgeToolName } from '../../../src/shared/domain'

const ALL: ForgeToolName[] = ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file', 'run_command', 'send_message', 'read_messages']

function profile(toolPermissions: ForgeToolName[], writableGlobs: string[] = [], readOnly = false) {
  return { toolPermissions, filesystem: { writableGlobs, readOnly } }
}

describe('computeEffectivePermissions: worker ceiling ∩ snapshot, task ownership ∩ profile globs', () => {
  it.each([
    ['full profile', ALL, false, ALL, ['read_file', 'list_directory', 'search_codebase', 'write_file', 'edit_file', 'execute_command', 'send_message', 'read_messages']],
    ['no write_file', ['read_file', 'edit_file'] as ForgeToolName[], false, ['read_file', 'edit_file'], ['read_file', 'edit_file']],
    ['readOnly drops every write tool even if listed', ALL, true, ['read_file', 'list_directory', 'search_codebase', 'send_message', 'read_messages'], ['read_file', 'list_directory', 'search_codebase', 'send_message', 'read_messages']],
    ['empty tools', [] as ForgeToolName[], false, [], []],
    ['only run_command', ['run_command'] as ForgeToolName[], false, ['run_command'], ['execute_command']],
  ])('%s', (_label, tools, readOnly, forgeTools, agentTools) => {
    const result = computeEffectivePermissions(profile(tools, [], readOnly), { fileOwnership: ['src/**'] })
    expect(result.forgeTools).toEqual(forgeTools)
    expect(result.agentTools).toEqual(agentTools)
    expect(result.narrowing.allowedTools).toEqual(forgeTools)
    expect(result.readOnly).toBe(readOnly)
  })

  it('tool order is the canonical ceiling order and never exceeds the ceiling', () => {
    const result = computeEffectivePermissions(
      { toolPermissions: ['run_command', 'read_file', 'nonsense' as ForgeToolName], filesystem: { writableGlobs: [], readOnly: false } },
      { fileOwnership: [] }
    )
    expect(result.forgeTools).toEqual(['read_file', 'run_command'])
  })

  const matrix: Array<{ label: string; task: string[]; globs: string[]; readOnly: boolean; path: string; writable: boolean }> = [
    { label: 'empty profile globs => task ownership only (inside)', task: ['src/**'], globs: [], readOnly: false, path: 'src/a.ts', writable: true },
    { label: 'empty profile globs => task ownership only (outside)', task: ['src/**'], globs: [], readOnly: false, path: 'docs/a.md', writable: false },
    { label: 'intersection: both match', task: ['src/**'], globs: ['src/api/**'], readOnly: false, path: 'src/api/x.ts', writable: true },
    { label: 'intersection: task only', task: ['src/**'], globs: ['src/api/**'], readOnly: false, path: 'src/ui/x.ts', writable: false },
    { label: 'intersection: profile only', task: ['src/**'], globs: ['**'], readOnly: false, path: 'README.md', writable: false },
    { label: 'no task ownership => nothing', task: [], globs: ['**'], readOnly: false, path: 'src/a.ts', writable: false },
    { label: 'readOnly => nothing', task: ['**'], globs: [], readOnly: true, path: 'src/a.ts', writable: false },
    { label: '.git never writable even with **', task: ['**'], globs: ['**'], readOnly: false, path: '.git/config', writable: false },
    { label: 'nested .git never writable', task: ['**'], globs: ['**'], readOnly: false, path: 'src/.git/hooks/pre-commit', writable: false },
    { label: 'case-variant .GIT never writable', task: ['**'], globs: ['**'], readOnly: false, path: '.GIT/config', writable: false },
    { label: 'secrets never writable', task: ['**'], globs: ['**'], readOnly: false, path: 'config/.env', writable: false },
    { label: 'traversal never writable', task: ['**'], globs: ['**'], readOnly: false, path: 'src/../../x', writable: false },
    { label: 'invalid task glob targeting .git is dropped', task: ['.git/**'], globs: [], readOnly: false, path: '.git/x', writable: false },
    { label: 'absolute task glob is dropped', task: ['/etc/**'], globs: [], readOnly: false, path: 'etc/passwd', writable: false },
  ]

  it.each(matrix)('$label', ({ task, globs, readOnly, path, writable }) => {
    const tools: ForgeToolName[] = readOnly ? ['read_file'] : ALL
    const result = computeEffectivePermissions(profile(tools, globs, readOnly), { fileOwnership: task })
    expect(isWritableUnderNarrowing(path, result.narrowing)).toBe(writable)
  })

  it('agent-record ownership is task ownership while separate narrowing sets enforce profile scope', () => {
    const scoped = computeEffectivePermissions(profile(ALL, ['src/api/**']), { fileOwnership: ['src/**', '.git/**'] })
    expect(scoped.writableOwnership).toEqual(['src/**'])
    expect(scoped.narrowing.writableGlobSets).toEqual([['src/**'], ['src/api/**']])
    expect(computeEffectivePermissions(profile(['read_file'], [], true), { fileOwnership: ['src/**'] }).writableOwnership).toEqual([])
  })
})

describe('review M-2: sound glob intersection persisted on the agent record', () => {
  it.each([
    [['src/**'], ['src/api/**'], ['src/api/**']],
    [['src/api/**'], ['src/**'], ['src/api/**']],
    [['src/**'], ['**'], ['src/**']],
    [['src/*.ts'], ['src/**'], ['src/*.ts']],
    [['src/**', 'docs/**'], ['docs/guide/**', 'tests/**'], ['docs/guide/**']],
    // R-1: dir/** ∩ **/T => dir/T + dir/**/T (exact in this dialect), both orders.
    [['src/**'], ['**/*.ts'], ['src/*.ts', 'src/**/*.ts']],
    [['**/*.test.ts'], ['src/api/**'], ['src/api/*.test.ts', 'src/api/**/*.test.ts']],
    [['**'], ['**/*.ts'], ['**/*.ts']],
    [['**/*.ts'], ['**'], ['**/*.ts']],
    // Not provable => dropped (fail closed, never wider than the true intersection).
    [['src/*'], ['**/*.ts'], []],
    [['s?c/**'], ['**/*.ts'], []],
    [['src/**'], ['**/a/*.ts'], []],
    [['src/*/x/**'], ['src/a/**'], []],
    [[], ['**'], []],
  ])('%j ∩ %j => %j', (task, profileGlobs, expected) => {
    expect(intersectGlobLists(task, profileGlobs)).toEqual(expected)
  })

  it('globSubsumes never claims containment it cannot prove', () => {
    expect(globSubsumes('src/**', 'src/a/b.ts')).toBe(true)
    expect(globSubsumes('src/**', 'srcx/a.ts')).toBe(false)
    expect(globSubsumes('s*c/**', 's*c/a')).toBe(false)
    expect(globSubsumes('src/*', 'src/a/b')).toBe(false)
  })

  it('R-1: the new shapes are never wider and lose nothing (path sample)', () => {
    const paths = ['src/a.ts', 'src/a/b.ts', 'src/a/b/c.ts', 'src/a.js', 'srcx/a.ts', 'a.ts', 'lib/src/a.ts', 'src/.ts', 'src/a/b.test.ts']
    const matches = (glob: string, file: string) =>
      isWritableUnderNarrowing(file, { allowedTools: [], readOnly: false, writableGlobSets: [[glob]] })
    for (const [a, b] of [
      ['src/**', '**/*.ts'],
      ['src/a/**', '**/*.test.ts'],
      ['src/**', '**/?.ts'],
    ]) {
      const result = intersectGlobLists([a], [b])
      for (const file of paths) {
        const truly = matches(a, file) && matches(b, file)
        expect(result.some((glob) => matches(glob, file)), `${a} ∩ ${b} on ${file}`).toBe(truly)
      }
    }
  })

  it('R-1: unprovable non-empty scopes are reported as a configuration conflict; empty or readOnly scopes are not', () => {
    expect(computeEffectivePermissions(profile(ALL, ['docs/**']), { fileOwnership: ['src/**'] }).writableScopeConflict).toContain('docs/**')
    expect(computeEffectivePermissions(profile(ALL, []), { fileOwnership: ['src/**'] }).writableScopeConflict).toBeNull()
    expect(computeEffectivePermissions(profile(ALL, ['docs/**']), { fileOwnership: [] }).writableScopeConflict).toBeNull()
    expect(computeEffectivePermissions(profile(['read_file'], [], true), { fileOwnership: ['src/**'] }).writableScopeConflict).toBeNull()
  })

  it('fails closed for a malformed non-empty profile scope while preserving genuinely empty-scope semantics', () => {
    const malformed = computeEffectivePermissions(profile(ALL, ['../outside/**']) as never, { fileOwnership: ['src/**'] })
    expect(malformed.writableOwnership).toEqual([])
    expect(malformed.writableScopeConflict).toContain('invalid writable globs')

    const unrestricted = computeEffectivePermissions(profile(ALL, []), { fileOwnership: ['src/**'] })
    expect(unrestricted.writableOwnership).toEqual(['src/**'])
    expect(unrestricted.writableScopeConflict).toBeNull()
  })

  it('keeps real overlap that cannot be represented by one intersected glob and enforces both constraints at runtime', () => {
    const permissions = computeEffectivePermissions(profile(ALL, ['**/*.ts']), { fileOwnership: ['src/*'] })
    expect(permissions.writableScopeConflict).toBeNull()
    expect(permissions.writableOwnership).toEqual(['src/*'])
    expect(permissions.narrowing.writableGlobSets).toEqual([['src/*'], ['**/*.ts']])
    expect(isWritableUnderNarrowing('src/a.ts', permissions.narrowing)).toBe(true)
    expect(isWritableUnderNarrowing('src/a.js', permissions.narrowing)).toBe(false)
    expect(isWritableUnderNarrowing('src/nested/a.ts', permissions.narrowing)).toBe(false)
  })

  it('the record keeps task ownership while narrowing separately enforces the profile limit', () => {
    const result = computeEffectivePermissions(profile(ALL, ['src/api/**']), { fileOwnership: ['src/**'] })
    expect(result.writableOwnership).toEqual(['src/**'])
    expect(result.narrowing.writableGlobSets).toEqual([['src/**'], ['src/api/**']])
    expect(isWritableUnderNarrowing('src/api/file.ts', result.narrowing)).toBe(true)
    expect(isWritableUnderNarrowing('src/ui/file.ts', result.narrowing)).toBe(false)
  })
})

describe('task prompt and approval follow-up', () => {
  const task = {
    id: 'task-1',
    objective: 'Add the widget',
    description: 'Make a widget.',
    acceptanceCriteria: ['widget exists'],
    expectedOutput: 'src/widget.ts',
    fileOwnership: ['src/**'],
  }

  it('starts with the snapshot instructions and states the task contract, scope and Forge-only rules', () => {
    const permissions = computeEffectivePermissions(profile(['read_file', 'write_file'], ['src/**']), task)
    const prompt = buildTaskPrompt({
      profile: { id: 'p1', version: 3, name: 'Coder', role: 'backend', systemInstructions: 'SNAPSHOT-INSTRUCTIONS' },
      task,
      permissions,
    })
    expect(prompt.startsWith('SNAPSHOT-INSTRUCTIONS')).toBe(true)
    for (const fragment of ['task-1', 'Add the widget', 'Make a widget.', '- widget exists', 'src/widget.ts', 'p1@3', 'forge_read_file, forge_write_file', 'Native tools']) {
      expect(prompt).toContain(fragment)
    }
    expect(prompt).not.toContain('forge_run_command')
  })

  it('tells a read-only agent it cannot write', () => {
    const permissions = computeEffectivePermissions(profile(['read_file'], [], true), task)
    const prompt = buildTaskPrompt({ profile: { id: 'p', version: 1, name: 'R', role: 'reviewer', systemInstructions: '' }, task, permissions })
    expect(prompt).toContain('READ-ONLY')
  })

  it('approval follow-up asks for an identical single re-issue only when approved', () => {
    const text = buildApprovalFollowUp([
      { approvalId: 'a1', approval: null, outcome: 'approved' },
      { approvalId: 'a2', approval: null, outcome: 'rejected' },
    ])
    expect(text).toContain('approvalId "a1": APPROVED')
    expect(text).toContain('approvalId "a1"')
    expect(text).toContain('approvalId "a2": REJECTED')
    expect(text).toContain('Do not run this command again')
  })
})
