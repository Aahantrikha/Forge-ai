/** Preserve the policy-validated submitted argv separately from the canonical
 * executable display used for the actual process and approval audit. Existing
 * records remain unknown rather than being inferred from a path suffix. */
export const SUBMITTED_COMMAND_MIGRATION = `
ALTER TABLE execution_records ADD COLUMN submitted_command TEXT;
`

export const MIGRATIONS = [{ version: 12, name: 'submitted-command-provenance', sql: SUBMITTED_COMMAND_MIGRATION }] as const
