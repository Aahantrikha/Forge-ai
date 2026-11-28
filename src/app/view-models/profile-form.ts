import {
  AgentProfileDefinitionSchema,
  FORGE_TOOL_NAMES,
  PROFILE_HARD_LIMITS,
  PROFILE_LIMITS,
  PROFILE_WRITE_TOOLS,
  canonicalJson,
  definitionOf,
  type AgentProfile,
  type AgentProfileDefinition,
  type ForgeToolName,
} from '../../shared/domain'

/**
 * Profile create/edit form model. Validation runs the SAME zod schema main
 * uses (AgentProfileDefinitionSchema, read-only import), so client rules can
 * never drift from the server; the server's own errors are still mapped back
 * onto the fields because main remains authoritative.
 */

export type ProfileFormField =
  | 'name'
  | 'role'
  | 'specialization'
  | 'systemInstructions'
  | 'skills'
  | 'model'
  | 'toolPermissions'
  | 'readOnly'
  | 'writableGlobs'
  | 'tokenBudget'
  | 'timeoutSeconds'
  | 'maxRetries'
  | 'maxConcurrentInstances'
  | 'form'

export interface ProfileFormState {
  name: string
  role: string
  specialization: string
  systemInstructions: string
  /** One skill per line. */
  skillsText: string
  /** '' = app default model, otherwise "providerId/modelId". */
  modelKey: string
  toolPermissions: ForgeToolName[]
  readOnly: boolean
  /** One glob per line. */
  globsText: string
  tokenBudget: string
  timeoutSeconds: string
  maxRetries: string
  maxConcurrentInstances: string
}

export type ProfileFormErrors = Partial<Record<ProfileFormField, string>>

export const PROFILE_FORM_TOOLS: readonly ForgeToolName[] = FORGE_TOOL_NAMES

export function emptyProfileForm(): ProfileFormState {
  return {
    name: '',
    role: '',
    specialization: '',
    systemInstructions: '',
    skillsText: '',
    modelKey: '',
    toolPermissions: ['read_file', 'list_directory', 'search_codebase'],
    readOnly: true,
    globsText: '',
    tokenBudget: '200000',
    timeoutSeconds: '900',
    maxRetries: '1',
    maxConcurrentInstances: '1',
  }
}

export function modelKeyOf(model: { providerId: string; modelId: string } | null): string {
  return model ? `${model.providerId}/${model.modelId}` : ''
}

export function parseModelKey(key: string): { providerId: string; modelId: string } | null {
  const trimmed = key.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return null
  return { providerId: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) }
}

export function profileToForm(profile: AgentProfile): ProfileFormState {
  return {
    name: profile.name,
    role: profile.role,
    specialization: profile.specialization,
    systemInstructions: profile.systemInstructions,
    skillsText: profile.skills.join('\n'),
    modelKey: modelKeyOf(profile.model),
    toolPermissions: [...profile.toolPermissions],
    readOnly: profile.filesystem.readOnly,
    globsText: profile.filesystem.writableGlobs.join('\n'),
    tokenBudget: String(profile.budgets.tokenBudget),
    // Exact: ms / 1000 with up to 3 decimals, so editing other fields never changes the budget.
    timeoutSeconds: String(profile.budgets.timeoutMs / 1000),
    maxRetries: String(profile.budgets.maxRetries),
    maxConcurrentInstances: String(profile.maxConcurrentInstances),
  }
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function parseInteger(value: string): number | null {
  const trimmed = value.trim()
  if (!/^-?\d+$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/** "1.5" -> 1500. Seconds with at most 3 decimals (millisecond precision); null when malformed. */
export function parseSecondsToMs(value: string): number | null {
  const trimmed = value.trim()
  if (!/^\d+(\.\d{1,3})?$/.test(trimmed)) return null
  const ms = Math.round(Number(trimmed) * 1000)
  return Number.isSafeInteger(ms) ? ms : null
}

/** Maps a zod issue path (optionally prefixed with "definition"/"patch") onto a form field. */
export function fieldForPath(path: readonly (string | number)[] | string): ProfileFormField {
  const parts = (typeof path === 'string' ? path.split('.') : path.map(String)).filter((part) => part.length > 0)
  const relevant = parts[0] === 'definition' || parts[0] === 'patch' ? parts.slice(1) : parts
  const [head, second] = relevant
  switch (head) {
    case 'name':
    case 'role':
    case 'specialization':
    case 'systemInstructions':
    case 'skills':
    case 'model':
    case 'toolPermissions':
    case 'maxConcurrentInstances':
      return head
    case 'filesystem':
      return second === 'readOnly' ? 'readOnly' : 'writableGlobs'
    case 'budgets':
      if (second === 'timeoutMs') return 'timeoutSeconds'
      if (second === 'maxRetries') return 'maxRetries'
      return 'tokenBudget'
    default:
      return 'form'
  }
}

/** Server-side field errors (from UiError.fieldErrors) re-keyed onto form fields. */
export function serverFieldErrors(fieldErrors: Record<string, string>): ProfileFormErrors {
  const result: ProfileFormErrors = {}
  for (const [path, message] of Object.entries(fieldErrors)) {
    const field = fieldForPath(path === '_' ? '' : path)
    if (!result[field]) result[field] = message
  }
  return result
}

export interface ProfileFormResult {
  definition: AgentProfileDefinition | null
  errors: ProfileFormErrors
}

/** Converts form state into a validated definition, or field errors. */
export function validateProfileForm(form: ProfileFormState): ProfileFormResult {
  const errors: ProfileFormErrors = {}
  const tokenBudget = parseInteger(form.tokenBudget)
  const timeoutMs = parseSecondsToMs(form.timeoutSeconds)
  const maxRetries = parseInteger(form.maxRetries)
  const maxConcurrent = parseInteger(form.maxConcurrentInstances)
  if (tokenBudget === null) errors.tokenBudget = `Enter a whole number from 1 to ${PROFILE_HARD_LIMITS.tokenBudget}.`
  if (timeoutMs === null) {
    errors.timeoutSeconds = `Enter seconds from 1 to ${PROFILE_HARD_LIMITS.timeoutMs / 1000} (up to 3 decimals).`
  }
  if (maxRetries === null) errors.maxRetries = `Enter a whole number from 0 to ${PROFILE_HARD_LIMITS.maxRetries}.`
  if (maxConcurrent === null) {
    errors.maxConcurrentInstances = `Enter a whole number from ${PROFILE_LIMITS.maxConcurrentInstancesMin} to ${PROFILE_LIMITS.maxConcurrentInstancesMax}.`
  }
  const model = parseModelKey(form.modelKey)
  if (form.modelKey.trim() && !model) errors.model = 'Choose a model from the list or the app default.'

  const candidate = {
    name: form.name,
    role: form.role.trim(),
    specialization: form.specialization,
    systemInstructions: form.systemInstructions,
    skills: lines(form.skillsText),
    model,
    toolPermissions: FORGE_TOOL_NAMES.filter((tool) => form.toolPermissions.includes(tool)),
    filesystem: { writableGlobs: lines(form.globsText), readOnly: form.readOnly },
    budgets: {
      tokenBudget: tokenBudget ?? 0,
      timeoutMs: timeoutMs ?? 0,
      maxRetries: maxRetries ?? -1,
    },
    maxConcurrentInstances: maxConcurrent ?? 0,
  }
  const parsed = AgentProfileDefinitionSchema.safeParse(candidate)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = fieldForPath(issue.path as (string | number)[])
      if (errors[field]) continue
      if (field === 'timeoutSeconds') {
        errors.timeoutSeconds = `Timeout must be between 1 and ${PROFILE_HARD_LIMITS.timeoutMs / 1000} seconds.`
      } else {
        errors[field] = issue.message
      }
    }
  }
  if (Object.keys(errors).length > 0) return { definition: null, errors }
  return { definition: parsed.success ? parsed.data : null, errors }
}

/** Tools a read-only profile may not hold (UI disables these checkboxes). */
export function isWriteTool(tool: ForgeToolName): boolean {
  return PROFILE_WRITE_TOOLS.includes(tool)
}

/** Toggling read-only on drops write tools and globs, mirroring the schema's cross-field rule. */
export function applyReadOnly(form: ProfileFormState, readOnly: boolean): ProfileFormState {
  if (!readOnly) return { ...form, readOnly }
  return { ...form, readOnly, toolPermissions: form.toolPermissions.filter((tool) => !isWriteTool(tool)), globsText: '' }
}

/** Only the top-level keys whose canonical value changed (the update channel takes a partial patch). */
export function buildProfilePatch(
  before: AgentProfile,
  after: AgentProfileDefinition
): Partial<AgentProfileDefinition> {
  const original = definitionOf(before)
  const patch: Record<string, unknown> = {}
  for (const key of Object.keys(after) as Array<keyof AgentProfileDefinition>) {
    if (canonicalJson(original[key]) !== canonicalJson(after[key])) patch[key] = after[key]
  }
  return patch as Partial<AgentProfileDefinition>
}
