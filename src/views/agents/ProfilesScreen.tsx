import { useMemo, useState } from 'react'
import { forgeClient } from '../../app/forge-client'
import { useAction, useAsyncData } from '../../app/forge-events'
import { toUiError, type UiError } from '../../app/view-models/errors'
import { formatDuration, formatTimestamp, shortHash } from '../../app/view-models/format'
import {
  PROFILE_FORM_TOOLS,
  applyReadOnly,
  buildProfilePatch,
  emptyProfileForm,
  isWriteTool,
  profileToForm,
  serverFieldErrors,
  validateProfileForm,
  type ProfileFormErrors,
  type ProfileFormField,
  type ProfileFormState,
} from '../../app/view-models/profile-form'
import { buildModelPickerItems, describeModelKey, modelDisplayId } from '../../app/view-models/model-picker'
import { PROFILE_LIMITS, type AgentProfile } from '../../shared/domain'
import { Empty, ErrorBanner, KeyValue, Loading, PagedList, Section, StatusPill } from '../../components/agents/Common'
import { ModelCatalogStatus, ModelPicker } from '../../components/agents/ModelPicker'

type Filter = 'active' | 'archived' | 'all'
type Mode = { kind: 'view' } | { kind: 'create' } | { kind: 'edit'; profile: AgentProfile }

export function ProfilesScreen() {
  const profiles = useAsyncData(() => forgeClient.listProfiles(true), 'profiles-all', ['profiles'])
  const [filter, setFilter] = useState<Filter>('active')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>({ kind: 'view' })
  const list = (profiles.data ?? []).filter((profile) => filter === 'all' || profile.status === filter)
  const selected = (profiles.data ?? []).find((profile) => profile.id === selectedId) ?? null

  return (
    <div className="ag-screen ag-two-col">
      <Section
        title="Agent profiles"
        actions={
          <button type="button" className="btn btn-sm" onClick={() => setMode({ kind: 'create' })}>
            New profile
          </button>
        }
      >
        <div className="ag-segmented" role="tablist">
          {(['active', 'archived', 'all'] as Filter[]).map((value) => (
            <button key={value} type="button" role="tab" aria-selected={filter === value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)}>
              {value}
            </button>
          ))}
        </div>
        <ErrorBanner error={profiles.error} />
        {profiles.loading && !profiles.data ? <Loading /> : null}
        {profiles.data && list.length === 0 ? <Empty>No {filter === 'all' ? '' : filter} profiles.</Empty> : null}
        <PagedList
          items={list}
          render={(rows) => (
        <ul className="ag-list">
          {rows.map((profile) => (
            <li key={profile.id}>
              <button
                type="button"
                className={`ag-list-item${profile.id === selectedId ? ' active' : ''}`}
                onClick={() => {
                  setSelectedId(profile.id)
                  setMode({ kind: 'view' })
                }}
              >
                <span className="ag-row">
                  <span className="ag-strong">{profile.name}</span>
                  <span className={`ag-pill ${profile.builtIn ? 'ag-tone-info' : 'ag-tone-neutral'}`}>{profile.builtIn ? 'built-in' : 'custom'}</span>
                  {profile.status === 'archived' ? <StatusPill status="archived" /> : null}
                </span>
                <span className="ag-muted ag-small">
                  {profile.role} · v{profile.version} · {profile.filesystem.readOnly ? 'read-only' : profile.toolPermissions.some((tool) => tool === 'write_file' || tool === 'edit_file') ? 'writes files' : 'no write/edit tools'}
                  {profile.toolPermissions.includes('run_command') ? ' · run_command' : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
          )}
        />
      </Section>
      <div className="ag-stack">
        {mode.kind === 'create' ? (
          <ProfileForm
            key="create"
            initial={emptyProfileForm()}
            title="New profile"
            onCancel={() => setMode({ kind: 'view' })}
            onSubmit={async (form) => {
              const created = await forgeClient.createProfile({ definition: form })
              setSelectedId(created.id)
              setMode({ kind: 'view' })
              profiles.reload()
            }}
          />
        ) : mode.kind === 'edit' ? (
          <ProfileForm
            key={`edit-${mode.profile.id}-${mode.profile.version}`}
            initial={profileToForm(mode.profile)}
            title={`Edit ${mode.profile.name} (creates v${mode.profile.version + 1})`}
            onCancel={() => setMode({ kind: 'view' })}
            onSubmit={async (definition) => {
              const patch = buildProfilePatch(mode.profile, definition)
              if (Object.keys(patch).length === 0) throw Object.assign(new Error('No changes to save.'), { code: 'NO_CHANGES' })
              await forgeClient.updateProfile({ profileId: mode.profile.id, patch })
              setMode({ kind: 'view' })
              profiles.reload()
            }}
          />
        ) : selected ? (
          <ProfileDetail
            key={selected.id}
            profile={selected}
            onEdit={(profile) => setMode({ kind: 'edit', profile })}
            onChanged={(id) => {
              if (id) setSelectedId(id)
              profiles.reload()
            }}
          />
        ) : (
          <Empty>Select a profile to see its definition and version history.</Empty>
        )}
      </div>
    </div>
  )
}

function ProfileDetail({
  profile,
  onEdit,
  onChanged,
}: {
  profile: AgentProfile
  onEdit: (profile: AgentProfile) => void
  onChanged: (selectId?: string) => void
}) {
  const versions = useAsyncData(() => forgeClient.profileVersions(profile.id), `versions:${profile.id}:${profile.version}`, ['profiles'])
  const [viewVersion, setViewVersion] = useState<number | null>(null)
  const shown = useAsyncData(
    viewVersion && viewVersion !== profile.version ? () => forgeClient.getProfile(profile.id, viewVersion) : null,
    viewVersion && viewVersion !== profile.version ? `profile:${profile.id}@${viewVersion}` : null
  )
  const action = useAction()
  const [dupName, setDupName] = useState(`${profile.name} (copy)`)
  const display = shown.data ?? profile

  const duplicate = () =>
    void action.run('duplicate', async () => {
      const created = await forgeClient.duplicateProfile({ profileId: profile.id, name: dupName.trim() || undefined, ...(viewVersion ? { version: viewVersion } : {}) })
      onChanged(created.id)
    })
  const archive = () => {
    if (!window.confirm(`Archive "${profile.name}"? Archived profiles cannot receive new assignments.`)) return
    void action.run('archive', async () => {
      await forgeClient.archiveProfile(profile.id)
      onChanged()
    })
  }

  return (
    <>
      <Section
        title={`${display.name} — v${display.version}${display.version !== profile.version ? ' (historical)' : ''}`}
        actions={
          <>
            {!profile.builtIn && profile.status === 'active' ? (
              <button type="button" className="btn btn-sm" onClick={() => onEdit(profile)}>
                Edit
              </button>
            ) : null}
            {!profile.builtIn && profile.status === 'active' ? (
              <button type="button" className="btn btn-sm" onClick={archive} disabled={!!action.busy}>
                Archive
              </button>
            ) : null}
          </>
        }
      >
        <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
        <ErrorBanner error={shown.error} />
        <KeyValue
          items={[
            ['Kind', profile.builtIn ? 'Built-in (duplicate to customize)' : 'Custom'],
            ['Status', <StatusPill key="s" status={profile.status} />],
            ['Role', display.role],
            ['Specialization', display.specialization || '—'],
            ['Model', display.model ? <span key="m" className="ag-mono">{modelDisplayId(display.model.providerId, display.model.modelId)}</span> : 'App default'],
            ['Tools', display.toolPermissions.join(', ') || 'none'],
            ['Filesystem', display.filesystem.readOnly ? 'Read-only' : `Writable: ${display.filesystem.writableGlobs.join(', ') || '(task scope only)'}`],
            ['Budgets', `tokens ${display.budgets.tokenBudget} · timeout ${formatDuration(display.budgets.timeoutMs)} · retries ${display.budgets.maxRetries}`],
            ['Max concurrent', String(display.maxConcurrentInstances)],
            ['Skills', display.skills.join(', ') || '—'],
            ['Updated', formatTimestamp(display.updatedAt)],
          ]}
        />
        <div className="ag-subhead">System instructions</div>
        <pre className="ag-pre">{display.systemInstructions || '(none)'}</pre>
        <div className="ag-form-row">
          <input className="ag-input" value={dupName} maxLength={PROFILE_LIMITS.nameMax} onChange={(event) => setDupName(event.target.value)} aria-label="Duplicate name" />
          <button type="button" className="btn btn-sm" onClick={duplicate} disabled={!!action.busy}>
            Duplicate{viewVersion && viewVersion !== profile.version ? ` v${viewVersion}` : ''}
          </button>
        </div>
      </Section>
      <Section title="Version history">
        <ErrorBanner error={versions.error} />
        {versions.loading && !versions.data ? <Loading /> : null}
        <table className="ag-table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Name</th>
              <th>Role</th>
              <th>Definition hash</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {[...(versions.data ?? [])]
              .sort((a, b) => b.version - a.version)
              .map((item) => (
                <tr key={item.version} className={item.version === display.version ? 'ag-selected' : undefined}>
                  <td>v{item.version}</td>
                  <td>{item.name}</td>
                  <td>{item.role}</td>
                  <td className="ag-mono">{shortHash(item.definitionHash)}</td>
                  <td className="ag-small">{formatTimestamp(item.createdAt)}</td>
                  <td>
                    <button type="button" className="btn btn-sm" onClick={() => setViewVersion(item.version)} disabled={item.version === display.version}>
                      View
                    </button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </Section>
    </>
  )
}

function FieldError({ errors, field }: { errors: ProfileFormErrors; field: ProfileFormField }) {
  const message = errors[field]
  return message ? <div className="ag-field-error">{message}</div> : null
}

function ProfileForm({
  initial,
  title,
  onSubmit,
  onCancel,
}: {
  initial: ProfileFormState
  title: string
  onSubmit: (definition: NonNullable<ReturnType<typeof validateProfileForm>['definition']>) => Promise<void>
  onCancel: () => void
}) {
  const [form, setForm] = useState<ProfileFormState>(initial)
  const [errors, setErrors] = useState<ProfileFormErrors>({})
  const [serverError, setServerError] = useState<UiError | null>(null)
  const [busy, setBusy] = useState(false)
  const models = useAsyncData(() => forgeClient.listModels(), 'models')
  const modelItems = useMemo(() => (models.data ? buildModelPickerItems(models.data) : null), [models.data])
  const set = <K extends keyof ProfileFormState>(key: K, value: ProfileFormState[K]) => setForm((prev) => ({ ...prev, [key]: value }))

  const submit = async () => {
    const result = validateProfileForm(form)
    setErrors(result.errors)
    setServerError(null)
    if (!result.definition) return
    setBusy(true)
    try {
      await onSubmit(result.definition)
    } catch (caught) {
      const uiError = toUiError(caught)
      setServerError(uiError)
      setErrors(serverFieldErrors(uiError.fieldErrors))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title={title}>
      <form
        className="ag-form"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <ErrorBanner error={serverError} />
        <FieldError errors={errors} field="form" />
        <div className="ag-form-row">
          <label className="ag-field">
            <span>Name</span>
            <input className="ag-input" value={form.name} maxLength={PROFILE_LIMITS.nameMax + 20} onChange={(event) => set('name', event.target.value)} />
            <FieldError errors={errors} field="name" />
          </label>
          <label className="ag-field">
            <span>Role (lowercase, hyphens)</span>
            <input className="ag-input" value={form.role} maxLength={80} onChange={(event) => set('role', event.target.value)} placeholder="e.g. backend-engineer" />
            <FieldError errors={errors} field="role" />
          </label>
        </div>
        <label className="ag-field">
          <span>Specialization</span>
          <input className="ag-input" value={form.specialization} onChange={(event) => set('specialization', event.target.value)} />
          <FieldError errors={errors} field="specialization" />
        </label>
        <label className="ag-field">
          <span>System instructions</span>
          <textarea rows={6} value={form.systemInstructions} onChange={(event) => set('systemInstructions', event.target.value)} />
          <span className="ag-small ag-muted">
            {form.systemInstructions.length}/{PROFILE_LIMITS.systemInstructionsMax}
          </span>
          <FieldError errors={errors} field="systemInstructions" />
        </label>
        <label className="ag-field">
          <span>Skills (one per line)</span>
          <textarea rows={3} value={form.skillsText} onChange={(event) => set('skillsText', event.target.value)} />
          <FieldError errors={errors} field="skills" />
        </label>
        <div className="ag-field">
          <span>Model — {form.modelKey ? describeModelKey(form.modelKey, modelItems).label : 'App default'}</span>
          <ModelCatalogStatus loading={models.loading} hasData={!!models.data} error={models.error} onRetry={models.reload} />
          <ModelPicker label="Profile model" catalog={models.data} value={form.modelKey} onChange={(key) => set('modelKey', key)} allowAppDefault />
          <FieldError errors={errors} field="model" />
        </div>
        <fieldset className="ag-fieldset">
          <legend>Tool permissions</legend>
          <label className="ag-check">
            <input type="checkbox" checked={form.readOnly} onChange={(event) => setForm(applyReadOnly(form, event.target.checked))} />
            Read-only profile (no file writes, no run_command, no writable globs)
          </label>
          <div className="ag-checks">
            {PROFILE_FORM_TOOLS.map((tool) => {
              const disabled = form.readOnly && isWriteTool(tool)
              return (
                <label key={tool} className={`ag-check${disabled ? ' ag-disabled' : ''}`}>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={form.toolPermissions.includes(tool)}
                    onChange={(event) =>
                      set('toolPermissions', event.target.checked ? [...form.toolPermissions, tool] : form.toolPermissions.filter((item) => item !== tool))
                    }
                  />
                  <span className="ag-mono">{tool}</span>
                </label>
              )
            })}
          </div>
          <FieldError errors={errors} field="toolPermissions" />
          <FieldError errors={errors} field="readOnly" />
        </fieldset>
        <label className="ag-field">
          <span>Writable globs (one per line, repository-relative; intersected with task scope)</span>
          <textarea rows={3} value={form.globsText} disabled={form.readOnly} onChange={(event) => set('globsText', event.target.value)} />
          <FieldError errors={errors} field="writableGlobs" />
        </label>
        <div className="ag-form-row">
          <label className="ag-field">
            <span>Token budget</span>
            <input className="ag-input" inputMode="numeric" value={form.tokenBudget} onChange={(event) => set('tokenBudget', event.target.value)} />
            <FieldError errors={errors} field="tokenBudget" />
          </label>
          <label className="ag-field">
            <span>Timeout (seconds)</span>
            <input className="ag-input" inputMode="decimal" value={form.timeoutSeconds} onChange={(event) => set('timeoutSeconds', event.target.value)} />
            <FieldError errors={errors} field="timeoutSeconds" />
          </label>
          <label className="ag-field">
            <span>Max retries</span>
            <input className="ag-input" inputMode="numeric" value={form.maxRetries} onChange={(event) => set('maxRetries', event.target.value)} />
            <FieldError errors={errors} field="maxRetries" />
          </label>
          <label className="ag-field">
            <span>Max concurrent instances</span>
            <input className="ag-input" inputMode="numeric" value={form.maxConcurrentInstances} onChange={(event) => set('maxConcurrentInstances', event.target.value)} />
            <FieldError errors={errors} field="maxConcurrentInstances" />
          </label>
        </div>
        <div className="ag-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn btn-sm" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </Section>
  )
}
