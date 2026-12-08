import type { VerificationCheck } from '../../src/shared/domain'

/** True only for a persisted policy refusal that could not have launched a command. */
export function isPreExecutionPolicyRefusal(checks: readonly VerificationCheck[]): boolean {
  const commands = checks.filter((check) => check.kind === 'command')
  return commands.length === 1 && commands[0].status === 'error' &&
    commands[0].executionId === null &&
    typeof commands[0].details.error === 'string' &&
    commands[0].details.error.startsWith('PERMISSION_DENIED:')
}
