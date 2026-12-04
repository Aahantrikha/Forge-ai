import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AgentProfileDefinitionSchema,
  PROFILE_HARD_LIMITS,
  PROFILE_TOOL_CEILING,
  PROFILE_TOOL_NAMES,
  canonicalJson,
  clampProfileBudgets,
  parseAgentProfileDefinition,
  writableGlobIssue,
} from '../../../../src/shared/domain'
import { EXECUTION_PROFILES, FORGE_TOOL_NAMES } from '../../../../electron/opencode/execution-profiles'
import { builtInProfileSeeds } from '../../../../electron/agents/profiles/built-in-profiles'
import { definition } from './helpers'

function rejects(overrides: Record<string, unknown>): void {
  expect(AgentProfileDefinitionSchema.safeParse({ ...definition(), ...overrides }).success).toBe(false)
}

describe('Agent profile definition validation', () => {
  it('accepts a valid definition and normalizes tool order', () => {
    const parsed = parseAgentProfileDefinition(
      definition({ toolPermissions: ['edit_file', 'read_file', 'write_file'] })
    )
    expect(parsed.toolPermissions).toEqual(['read_file', 'write_file', 'edit_file'])
  })

  it.each([
    '/etc/**',
    'C:/Windows/**',
    'c:relative',
    '\\\\server\\share\\**',
    'src\\main\\**',
    '~/secrets/**',
    '../outside/**',
    'src/../../outside',
    'src/..',
    './src/**',
    'src//x',
    '',
    ' src/**',
    'src/\u0000',
  ])('rejects unsafe writable glob %j', (glob) => {
    expect(writableGlobIssue(glob)).not.toBeNull()
    rejects({ filesystem: { writableGlobs: [glob], readOnly: false } })
  })

  it.each(['src/**', 'electron/persistence/**', 'tests/unit/*.test.ts', 'README', 'docs/'])(
    'accepts repo-relative glob %j',
    (glob) => {
      expect(writableGlobIssue(glob)).toBeNull()
    }
  )

  it.each(['bash', 'webfetch', 'execute_command', 'list_files', 'search_files', 'create_worktree', 'READ_FILE'])(
    'rejects tool %j outside the Forge worker ceiling',
    (tool) => {
      rejects({ toolPermissions: ['read_file', tool] })
    }
  )

  it('rejects duplicate tools, skills and globs', () => {
    rejects({ toolPermissions: ['read_file', 'read_file'] })
    rejects({ skills: ['IPC', 'ipc'] })
    rejects({ filesystem: { writableGlobs: ['src/**', 'src/**'], readOnly: false } })
  })

  it('rejects budgets above the hard execution limits', () => {
    rejects({ budgets: { ...definition().budgets, tokenBudget: PROFILE_HARD_LIMITS.tokenBudget + 1 } })
    rejects({ budgets: { ...definition().budgets, timeoutMs: PROFILE_HARD_LIMITS.timeoutMs + 1 } })
    rejects({ budgets: { ...definition().budgets, maxRetries: PROFILE_HARD_LIMITS.maxRetries + 1 } })
    rejects({ budgets: { ...definition().budgets, tokenBudget: 0 } })
    rejects({ budgets: { ...definition().budgets, maxRetries: -1 } })
    rejects({ budgets: { ...definition().budgets, timeoutMs: 1.5 } })
    rejects({ budgets: { ...definition().budgets, extra: 1 } })
  })

  it('enforces field bounds and strictness', () => {
    rejects({ name: '' })
    rejects({ name: 'x'.repeat(81) })
    rejects({ specialization: 'x'.repeat(201) })
    rejects({ systemInstructions: 'x'.repeat(20_001) })
    rejects({ skills: Array.from({ length: 51 }, (_, index) => `skill-${index}`) })
    rejects({ skills: ['x'.repeat(81)] })
    rejects({ maxConcurrentInstances: 0 })
    rejects({ maxConcurrentInstances: 9 })
    rejects({ role: 'Not A Role' })
    rejects({ model: { providerId: 'p', modelId: 'm', apiKey: 'secret' } })
    rejects({ unknownField: true })
    rejects({ executionProfile: 'worker' })
  })

  it('forbids write-capable tools (including run_command) and writable globs on read-only profiles', () => {
    rejects({ filesystem: { writableGlobs: [], readOnly: true }, toolPermissions: ['read_file', 'write_file'] })
    rejects({ filesystem: { writableGlobs: [], readOnly: true }, toolPermissions: ['read_file', 'edit_file'] })
    rejects({ filesystem: { writableGlobs: ['src/**'], readOnly: true }, toolPermissions: ['read_file'] })
    // Review R1: a shell can mutate the worktree, so read-only excludes run_command.
    rejects({ filesystem: { writableGlobs: [], readOnly: true }, toolPermissions: ['read_file', 'run_command'] })
    expect(
      AgentProfileDefinitionSchema.safeParse(
        definition({
          filesystem: { writableGlobs: [], readOnly: true },
          toolPermissions: ['read_file', 'list_directory', 'search_codebase'],
        })
      ).success
    ).toBe(true)
  })

  it.each(['.git', '.git/**', '**/.git/**', 'src/.git/config', '.GIT/**', '.g*/**', '.gi?', '.[g]it/**', '!src/**', '!**'])(
    'rejects .git-targeting or negation glob %j (review N4)',
    (glob) => {
      expect(writableGlobIssue(glob)).not.toBeNull()
      rejects({ filesystem: { writableGlobs: [glob], readOnly: false } })
    }
  )

  it.each(['.github/**', '.gitignore', 'src/.eslintrc', '.vscode/*'])('accepts dot paths that are not .git: %j', (glob) => {
    expect(writableGlobIssue(glob)).toBeNull()
  })

  it('keeps Forge tool names in one zero-dependency shared module (review R5)', () => {
    const root = path.join(__dirname, '../../../../')
    const shared = fs.readFileSync(path.join(root, 'src/shared/domain/forge-tools.ts'), 'utf8')
    expect(shared).not.toMatch(/^\s*import\s/m)
    const profileSource = fs.readFileSync(path.join(root, 'src/shared/domain/agent-profile.ts'), 'utf8')
    expect(profileSource).not.toMatch(/from\s+['"][^'"]*electron\//)
    const executionProfiles = fs.readFileSync(path.join(root, 'electron/opencode/execution-profiles.ts'), 'utf8')
    expect(executionProfiles).toContain("from '../../src/shared/domain/forge-tools'")
    expect(executionProfiles).not.toMatch(/const FORGE_TOOL_NAMES\s*=/)
  })

  it('uses the canonical Forge tool list and can never exceed the worker ceiling', () => {
    expect(PROFILE_TOOL_NAMES).toBe(FORGE_TOOL_NAMES)
    expect(PROFILE_TOOL_CEILING).toBe(EXECUTION_PROFILES.worker.forgeTools)
    const everything = parseAgentProfileDefinition(definition({ toolPermissions: [...FORGE_TOOL_NAMES] }))
    for (const tool of everything.toolPermissions) expect(EXECUTION_PROFILES.worker.forgeTools).toContain(tool)
  })

  it('keeps hard limits in sync with the trusted spawn request builder', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../../../electron/orchestration/trusted-spawn-request-builder.ts'),
      'utf8'
    )
    const block = /HARD_EXECUTION_LIMITS\s*=\s*\{([\s\S]*?)\}/.exec(source)?.[1] ?? ''
    const read = (key: string) => Number((new RegExp(`${key}:\\s*([\\d_]+)`).exec(block)?.[1] ?? 'NaN').replace(/_/g, ''))
    expect(read('timeoutMs')).toBe(PROFILE_HARD_LIMITS.timeoutMs)
    expect(read('tokenBudget')).toBe(PROFILE_HARD_LIMITS.tokenBudget)
    expect(read('maxRetries')).toBe(PROFILE_HARD_LIMITS.maxRetries)
  })

  it('clamps persisted budgets defensively', () => {
    expect(clampProfileBudgets({ tokenBudget: 9e9, timeoutMs: -5, maxRetries: 99 })).toEqual({
      tokenBudget: PROFILE_HARD_LIMITS.tokenBudget,
      timeoutMs: 1_000,
      maxRetries: PROFILE_HARD_LIMITS.maxRetries,
    })
  })

  it('produces canonical JSON independent of key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe(canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }))
    expect(() => canonicalJson({ a: Number.NaN })).toThrow()
  })

  it('derives valid built-in definitions from roles.ts within the ceiling', () => {
    const seeds = builtInProfileSeeds()
    expect(seeds.map((seed) => seed.id)).toEqual(
      expect.arrayContaining(['builtin:architect', 'builtin:backend', 'builtin:qa', 'builtin:code-reviewer'])
    )
    for (const seed of seeds) {
      expect(AgentProfileDefinitionSchema.safeParse(seed.definition).success).toBe(true)
    }
    const architect = seeds.find((seed) => seed.id === 'builtin:architect')!.definition
    expect(architect.filesystem.readOnly).toBe(true)
    expect(architect.toolPermissions).toEqual(['read_file', 'list_directory', 'search_codebase', 'send_message', 'read_messages'])
    const backend = seeds.find((seed) => seed.id === 'builtin:backend')!.definition
    expect(backend.toolPermissions).toContain('run_command')
    expect(backend.filesystem.writableGlobs).toEqual(['electron/**', 'src/shared/**'])
  })
})
