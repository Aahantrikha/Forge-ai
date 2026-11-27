import { useMemo, useState } from 'react'
import type { AgentNav } from '../../app/agent-workspace'
import { forgeClient } from '../../app/forge-client'
import { useAction, useAsyncData } from '../../app/forge-events'
import { commandToRow, rowsToCommands, MAX_VERIFICATION_COMMANDS, type CommandFormRow, type VerificationCommandView, type VerificationProfileView } from '../../app/view-models/contract'
import { formatTimestamp, shortHash } from '../../app/view-models/format'
import { buildModelPickerItems, describeModelKey } from '../../app/view-models/model-picker'
import { parseModelKey } from '../../app/view-models/profile-form'
import { Empty, ErrorBanner, KeyValue, Loading, Section, StatusPill } from '../../components/agents/Common'
import { ModelCatalogStatus, ModelPicker } from '../../components/agents/ModelPicker'

export function DeliverySettingsScreen({ nav }: { nav: AgentNav }) {
  const projects = useAsyncData(() => forgeClient.listProjects(), 'projects', ['workflows'])
  const projectId = nav.selection.projectId
  return (
    <div className="ag-screen">
      <Section title="Verification profile">
        <div className="ag-form-row">
          <label className="ag-field">
            <span>Project</span>
            <select value={projectId ?? ''} onChange={(event) => nav.selectProject(event.target.value || null)}>
              <option value="">Choose project…</option>
              {(projects.data ?? []).map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <ErrorBanner error={projects.error} />
        {projectId ? <VerificationEditor key={projectId} projectId={projectId} /> : <Empty>Choose a project to manage its verification commands.</Empty>}
      </Section>
      <DefaultModelSection />
    </div>
  )
}

function VerificationEditor({ projectId }: { projectId: string }) {
  const profile = useAsyncData(() => forgeClient.getVerificationProfile(projectId), `verification:${projectId}`)
  const action = useAction()
  const [rows, setRows] = useState<CommandFormRow[] | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  if (profile.error && !profile.data) return <ErrorBanner error={profile.error} />
  if (!profile.data) return <Loading />
  const data: VerificationProfileView = profile.data
  const current = data.profile

  const startEdit = (source: 'profile' | 'proposals') => {
    const commands = source === 'profile' ? current?.commands ?? [] : data.proposals.map((proposal) => proposal.command)
    setRows(commands.length > 0 ? commands.map(commandToRow) : [{ name: '', executable: '', argsText: '', timeoutSeconds: '600' }])
    setErrors([])
  }
  const updateRow = (index: number, patch: Partial<CommandFormRow>) => setRows((prev) => (prev ?? []).map((row, i) => (i === index ? { ...row, ...patch } : row)))

  const save = () => {
    if (!rows) return
    const result = rowsToCommands(rows)
    setErrors(result.errors)
    if (!result.commands) return
    const commands = result.commands
    void action.run('save', async () => {
      await forgeClient.saveVerificationProfile(projectId, commands)
      setRows(null)
      setNotice('Saved as a new version awaiting approval. It is not used until approved.')
      profile.reload()
    })
  }
  const approve = () => {
    if (!current) return
    void action.run('approve', async () => {
      const result = await forgeClient.approveVerificationProfile(projectId, current.id)
      setNotice(result.approved === true ? 'Verification profile approved.' : 'Approval was not recorded (declined, still pending or unrecognized response).')
      profile.reload()
    })
  }

  return (
    <div className="ag-stack">
      <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
      <ErrorBanner error={profile.error} />
      {notice ? <div className="ag-notice ag-tone-info">{notice}</div> : null}
      {current ? (
        <>
          <KeyValue
            items={[
              ['Status', <StatusPill key="s" status={current.status} />],
              ['Approved', data.approved ? 'yes' : 'no — commands are not used until approved'],
              ['Version', current.version !== null ? `v${current.version}` : '—'],
              ['Commands hash', <span key="h" className="ag-mono">{shortHash(current.commandsHash)}</span>],
              ['Decided', current.decidedBy ? `${current.decidedBy} · ${formatTimestamp(current.decidedAt)}` : '—'],
            ]}
          />
          <CommandList commands={current.commands} />
        </>
      ) : (
        <Empty>No verification profile saved for this project.</Empty>
      )}
      <div className="ag-actions">
        <button type="button" className="btn btn-primary btn-sm" onClick={approve} disabled={!current || data.approved || !!action.busy}>
          Approve commands…
        </button>
        <button type="button" className="btn btn-sm" onClick={() => startEdit('profile')} disabled={!!rows}>
          {current ? 'Edit commands' : 'Write commands'}
        </button>
        <button type="button" className="btn btn-sm" onClick={() => startEdit('proposals')} disabled={!!rows || data.proposals.length === 0}>
          Start from proposals
        </button>
      </div>
      <p className="ag-muted ag-small">Approve opens a native confirmation in Forge's main process. Commands never run through a shell.</p>
      {data.proposals.length > 0 ? (
        <>
          <div className="ag-subhead">Proposed by Forge (never auto-approved)</div>
          <ul className="ag-bullets ag-small">
            {data.proposals.map((proposal, index) => (
              <li key={index}>
                <span className="ag-mono">{[proposal.command.executable, ...proposal.command.args].join(' ')}</span> — {proposal.command.name}
                {proposal.reason ? ` (${proposal.reason})` : ''}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {rows ? (
        <div className="ag-form">
          {rows.map((row, index) => (
            <fieldset key={index} className="ag-fieldset">
              <legend>Command {index + 1}</legend>
              <div className="ag-form-row">
                <label className="ag-field">
                  <span>Name</span>
                  <input className="ag-input" value={row.name} onChange={(event) => updateRow(index, { name: event.target.value })} />
                </label>
                <label className="ag-field">
                  <span>Executable</span>
                  <input className="ag-input ag-mono" value={row.executable} onChange={(event) => updateRow(index, { executable: event.target.value })} />
                </label>
                <label className="ag-field">
                  <span>Timeout (s)</span>
                  <input className="ag-input" inputMode="numeric" value={row.timeoutSeconds} onChange={(event) => updateRow(index, { timeoutSeconds: event.target.value })} />
                </label>
              </div>
              <label className="ag-field">
                <span>Arguments (one per line)</span>
                <textarea className="ag-mono" rows={2} value={row.argsText} onChange={(event) => updateRow(index, { argsText: event.target.value })} />
              </label>
              <button type="button" className="btn btn-sm" onClick={() => setRows(rows.filter((_, i) => i !== index))}>
                Remove
              </button>
            </fieldset>
          ))}
          {errors.length > 0 ? (
            <ul className="ag-bullets ag-field-error">
              {errors.map((error, index) => (
                <li key={index}>{error}</li>
              ))}
            </ul>
          ) : null}
          <div className="ag-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setRows([...rows, { name: '', executable: '', argsText: '', timeoutSeconds: '600' }])}
              disabled={rows.length >= MAX_VERIFICATION_COMMANDS}
            >
              Add command
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={action.busy === 'save'}>
              Save (requires approval)
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setRows(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function CommandList({ commands }: { commands: VerificationCommandView[] }) {
  if (commands.length === 0) return <Empty>No commands.</Empty>
  return (
    <table className="ag-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Command</th>
          <th>Timeout</th>
        </tr>
      </thead>
      <tbody>
        {commands.map((cmd, index) => (
          <tr key={index}>
            <td>{cmd.name}</td>
            <td className="ag-mono ag-small">{[cmd.executable, ...cmd.args].join(' ')}</td>
            <td>{Math.round(cmd.timeoutMs / 1000)}s</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function DefaultModelSection() {
  const current = useAsyncData(() => forgeClient.getDefaultModel(), 'default-model')
  const models = useAsyncData(() => forgeClient.listModels(), 'models')
  const action = useAction()
  const [choice, setChoice] = useState<string | null>(null)
  const currentKey = current.data ? `${current.data.providerId}/${current.data.modelId}` : ''
  const selected = choice ?? currentKey
  const items = useMemo(() => (models.data ? buildModelPickerItems(models.data) : null), [models.data])
  const currentDescription = currentKey ? describeModelKey(currentKey, items) : null

  const save = () => {
    const parsed = parseModelKey(selected)
    if (!parsed) return
    void action.run('save', async () => {
      await forgeClient.setDefaultModel(parsed)
      setChoice(null)
      current.reload()
    })
  }

  return (
    <Section title="Default model">
      <p className="ag-muted ag-small">Used by agent profiles set to “App default”. The list comes live from the model gateway.</p>
      <ErrorBanner error={current.error} />
      <ErrorBanner error={action.error} onDismiss={() => action.setError(null)} />
      {current.data && currentDescription ? (
        <div className="ag-small ag-muted">
          Current: <span>{currentDescription.label}</span>
          {items && !currentDescription.inCatalog ? <span className="ag-warn-text"> (not available in live catalog)</span> : null}
        </div>
      ) : null}
      <ModelCatalogStatus loading={models.loading} hasData={!!models.data} error={models.error} onRetry={models.reload} />
      {models.data ? <ModelPicker label="Default model" catalog={models.data} value={selected} onChange={(key) => setChoice(key)} /> : null}
      <div className="ag-form-row">
        <button type="button" className="btn btn-sm" onClick={save} disabled={!selected || selected === currentKey || !!action.busy || !!current.error}>
          Save default
        </button>
        {choice !== null && choice !== currentKey ? (
          <button type="button" className="btn btn-sm" onClick={() => setChoice(null)} disabled={!!action.busy}>
            Revert
          </button>
        ) : null}
      </div>
    </Section>
  )
}
