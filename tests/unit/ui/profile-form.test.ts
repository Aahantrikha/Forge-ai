import { describe, expect, it } from 'vitest'
import {
  applyReadOnly,
  buildProfilePatch,
  emptyProfileForm,
  fieldForPath,
  parseModelKey,
  profileToForm,
  serverFieldErrors,
  validateProfileForm,
  type ProfileFormState,
} from '../../../src/app/view-models/profile-form'
import { AgentProfileDefinitionSchema, type AgentProfile } from '../../../src/shared/domain'

function form(overrides: Partial<ProfileFormState> = {}): ProfileFormState {
  return { ...emptyProfileForm(), name: 'Reviewer', role: 'reviewer', ...overrides }
}

const PROFILE: AgentProfile = {
  id: 'custom:reviewer',
  version: 3,
  status: 'active',
  builtIn: false,
  createdAt: 1,
  updatedAt: 2,
  name: 'Reviewer',
  role: 'reviewer',
  specialization: 'code review',
  systemInstructions: 'Be strict.',
  skills: ['typescript'],
  model: { providerId: 'opencode', modelId: 'big-pickle' },
  toolPermissions: ['read_file', 'search_codebase'],
  filesystem: { writableGlobs: [], readOnly: true },
  budgets: { tokenBudget: 1000, timeoutMs: 60_000, maxRetries: 1 },
  maxConcurrentInstances: 2,
}

describe('validateProfileForm', () => {
  it('accepts a valid default read-only form and produces a schema-valid definition', () => {
    const result = validateProfileForm(form())
    expect(result.errors).toEqual({})
    expect(result.definition).not.toBeNull()
    expect(AgentProfileDefinitionSchema.safeParse(result.definition).success).toBe(true)
    expect(result.definition?.budgets.timeoutMs).toBe(900_000)
    expect(result.definition?.model).toBeNull()
  })

  it('splits skills and globs by line, trims and drops blanks; orders tools canonically', () => {
    const result = validateProfileForm(
      form({ readOnly: false, toolPermissions: ['edit_file', 'read_file'], skillsText: ' ts \n\n react ', globsText: 'src/**\n\n tests/** ' })
    )
    expect(result.definition?.skills).toEqual(['ts', 'react'])
    expect(result.definition?.filesystem.writableGlobs).toEqual(['src/**', 'tests/**'])
    expect(result.definition?.toolPermissions).toEqual(['read_file', 'edit_file'])
  })

  it('rejects write tools and globs on a read-only profile (cross-field rule)', () => {
    const result = validateProfileForm(form({ readOnly: true, toolPermissions: ['read_file', 'run_command'], globsText: 'src/**' }))
    expect(result.definition).toBeNull()
    expect(result.errors.toolPermissions).toMatch(/read-only/)
    expect(result.errors.writableGlobs).toMatch(/read-only/)
  })

  it.each([
    ['../outside/**', /\.\./],
    ['.git/config', /\.git/],
    ['/abs/**', /repository-relative/],
    ['C:/x', /repository-relative/],
    ['!src/**', /Negation/],
    ['src\\a', /forward slashes/],
  ])('rejects unsafe writable glob %s', (glob, message) => {
    const result = validateProfileForm(form({ readOnly: false, toolPermissions: ['write_file'], globsText: glob }))
    expect(result.errors.writableGlobs).toMatch(message)
  })

  it('rejects bad role, empty name, duplicate skills and bad model key', () => {
    const result = validateProfileForm(form({ name: '  ', role: 'Bad Role', skillsText: 'TS\nts', modelKey: 'nomodel' }))
    expect(result.errors.name).toBeTruthy()
    expect(result.errors.role).toMatch(/lowercase/)
    expect(result.errors.skills).toMatch(/Duplicate/)
    expect(result.errors.model).toBeTruthy()
  })

  it('validates numeric fields against the hard limits', () => {
    expect(validateProfileForm(form({ tokenBudget: 'abc' })).errors.tokenBudget).toBeTruthy()
    expect(validateProfileForm(form({ tokenBudget: '1000001' })).errors.tokenBudget).toBeTruthy()
    expect(validateProfileForm(form({ timeoutSeconds: '0' })).errors.timeoutSeconds).toMatch(/1 and 3600/)
    expect(validateProfileForm(form({ timeoutSeconds: '3601' })).errors.timeoutSeconds).toBeTruthy()
    expect(validateProfileForm(form({ timeoutSeconds: '3600' })).errors.timeoutSeconds).toBeUndefined()
    expect(validateProfileForm(form({ maxRetries: '6' })).errors.maxRetries).toBeTruthy()
    expect(validateProfileForm(form({ maxRetries: '1.5' })).errors.maxRetries).toBeTruthy()
    expect(validateProfileForm(form({ maxConcurrentInstances: '9' })).errors.maxConcurrentInstances).toBeTruthy()
    expect(validateProfileForm(form({ maxConcurrentInstances: '8' })).errors.maxConcurrentInstances).toBeUndefined()
  })

  it('enforces length limits mirrored from PROFILE_LIMITS', () => {
    expect(validateProfileForm(form({ name: 'n'.repeat(81) })).errors.name).toBeTruthy()
    expect(validateProfileForm(form({ specialization: 's'.repeat(201) })).errors.specialization).toBeTruthy()
    expect(validateProfileForm(form({ systemInstructions: 'x'.repeat(20_001) })).errors.systemInstructions).toBeTruthy()
  })

  it('agrees with the shared schema on a batch of definitions (parity)', () => {
    const cases: Array<Partial<ProfileFormState>> = [
      {},
      { readOnly: false, toolPermissions: ['write_file'], globsText: 'docs/**' },
      { readOnly: true, toolPermissions: ['edit_file'] },
      { role: 'a-b-c1' },
      { role: '1abc' },
      { globsText: 'src/**', readOnly: false, toolPermissions: [] },
      { readOnly: false, globsText: 'a/**\na/**', toolPermissions: [] },
    ]
    for (const overrides of cases) {
      const result = validateProfileForm(form(overrides))
      const f = form(overrides)
      const schema = AgentProfileDefinitionSchema.safeParse({
        name: f.name,
        role: f.role,
        specialization: f.specialization,
        systemInstructions: f.systemInstructions,
        skills: f.skillsText.split('\n').map((s) => s.trim()).filter(Boolean),
        model: null,
        toolPermissions: f.toolPermissions,
        filesystem: { writableGlobs: f.globsText.split('\n').map((s) => s.trim()).filter(Boolean), readOnly: f.readOnly },
        budgets: { tokenBudget: Number(f.tokenBudget), timeoutMs: Number(f.timeoutSeconds) * 1000, maxRetries: Number(f.maxRetries) },
        maxConcurrentInstances: Number(f.maxConcurrentInstances),
      })
      expect(result.definition !== null).toBe(schema.success)
    }
  })
})

describe('profile form helpers', () => {
  it('maps zod paths (with definition/patch prefixes) onto form fields', () => {
    expect(fieldForPath(['definition', 'filesystem', 'writableGlobs', 0])).toBe('writableGlobs')
    expect(fieldForPath('patch.budgets.timeoutMs')).toBe('timeoutSeconds')
    expect(fieldForPath(['budgets', 'maxRetries'])).toBe('maxRetries')
    expect(fieldForPath(['budgets', 'tokenBudget'])).toBe('tokenBudget')
    expect(fieldForPath(['filesystem', 'readOnly'])).toBe('readOnly')
    expect(fieldForPath(['toolPermissions', 2])).toBe('toolPermissions')
    expect(fieldForPath([])).toBe('form')
    expect(fieldForPath(['unknown'])).toBe('form')
  })

  it('re-keys server field errors, keeping the first message per field', () => {
    expect(
      serverFieldErrors({ 'definition.name': 'Name taken', 'definition.skills.1': 'Dup', 'definition.skills.2': 'Other', _: 'General' })
    ).toEqual({ name: 'Name taken', skills: 'Dup', form: 'General' })
  })

  it('applyReadOnly drops write tools and globs when turned on', () => {
    const next = applyReadOnly(form({ readOnly: false, toolPermissions: ['read_file', 'write_file', 'run_command'], globsText: 'src/**' }), true)
    expect(next.toolPermissions).toEqual(['read_file'])
    expect(next.globsText).toBe('')
    expect(applyReadOnly(next, false).toolPermissions).toEqual(['read_file'])
  })

  it('parses model keys', () => {
    expect(parseModelKey('opencode/big-pickle')).toEqual({ providerId: 'opencode', modelId: 'big-pickle' })
    expect(parseModelKey('openrouter/meta/llama')).toEqual({ providerId: 'openrouter', modelId: 'meta/llama' })
    expect(parseModelKey('')).toBeNull()
    expect(parseModelKey('/x')).toBeNull()
    expect(parseModelKey('x/')).toBeNull()
  })

  it('round-trips a profile through the form unchanged and builds an empty patch', () => {
    const result = validateProfileForm(profileToForm(PROFILE))
    expect(result.errors).toEqual({})
    expect(buildProfilePatch(PROFILE, result.definition!)).toEqual({})
  })

  it('patch contains only changed top-level keys', () => {
    const changed = validateProfileForm({ ...profileToForm(PROFILE), name: 'Strict reviewer', maxConcurrentInstances: '3' })
    expect(buildProfilePatch(PROFILE, changed.definition!)).toEqual({ name: 'Strict reviewer', maxConcurrentInstances: 3 })
  })
})
