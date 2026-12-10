import { describe, expect, it } from 'vitest'
import { IpcChannels } from '../../../src/shared/ipc'
import { IpcArgs, IpcValidationError, validateArgs } from '../../../electron/ipc/validation'

const command = {
  executable: 'node',
  args: ['--version'],
  cwd: 'C:\\repo\\project',
}

const startRequest = {
  workflowId: 'wf-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  worktreeId: 'wt-1',
  kind: 'command',
  command,
  tool: 'execute_command',
  timeoutMs: 60_000,
}

function expectInvalid(schema: (typeof IpcArgs)[keyof typeof IpcArgs], args: unknown[]): void {
  expect(() => validateArgs(schema, args, 'test:channel')).toThrow(IpcValidationError)
}

describe('IPC argument validation — workspace channels', () => {
  it('accepts only an empty argument list for get-recents', () => {
    expect(validateArgs(IpcArgs.getRecents, [], IpcChannels.workspaceGetRecents)).toEqual([])
    expectInvalid(IpcArgs.getRecents, ['unexpected'])
  })
})

describe('IPC argument validation — cache cleanup settings', () => {
  it('accepts an empty preview request and only a strict UUID confirmation token', () => {
    expect(validateArgs(
      IpcArgs.settingsPreviewCacheCleanup,
      [],
      IpcChannels.settingsPreviewCacheCleanup
    )).toEqual([])
    expectInvalid(IpcArgs.settingsPreviewCacheCleanup, ['unexpected'])

    const request = { previewId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479' }
    expect(validateArgs(IpcArgs.settingsClearCache, [request], IpcChannels.settingsClearCache)).toEqual([request])
    expectInvalid(IpcArgs.settingsClearCache, [])
    expectInvalid(IpcArgs.settingsClearCache, [{ previewId: 'not-a-uuid' }])
    expectInvalid(IpcArgs.settingsClearCache, [{ ...request, path: 'C:\\Users\\owner' }])
  })
})

describe('IPC argument validation — worktree channels', () => {
  it('accepts a minimal and a fully populated worktree create input', () => {
    const minimal = { sourceRepository: 'C:\\repo\\project' }
    expect(validateArgs(IpcArgs.worktreeCreate, [minimal], IpcChannels.worktreeCreate)[0]).toEqual(minimal)

    const full = {
      workflowId: 'wf-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      sourceRepository: '/tmp/project',
      branch: 'forge/agent-1',
      baseRef: 'main',
    }
    expect(validateArgs(IpcArgs.worktreeCreate, [full], IpcChannels.worktreeCreate)[0]).toEqual(full)
  })

  it('rejects missing, mistyped and unsafe worktree create fields', () => {
    expectInvalid(IpcArgs.worktreeCreate, [])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: '' }])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: 42 }])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: 'C:\\repo\\..\\secret' }])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: 'C:\\repo\\project\0' }])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: 'C:\\repo\\project', branch: 7 }])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: 'C:\\repo\\project', baseRef: '../main' }])
    expectInvalid(IpcArgs.worktreeCreate, [{ sourceRepository: 'C:\\repo\\project', surprise: true }])
  })

  it('validates worktree list, inspect, diff and cleanup tuples', () => {
    expect(validateArgs(IpcArgs.worktreeList, [], IpcChannels.worktreeList)).toEqual([])
    expectInvalid(IpcArgs.worktreeList, ['wf-1'])

    expect(validateArgs(IpcArgs.worktreeInspect, ['wt-1'], IpcChannels.worktreeInspect)).toEqual(['wt-1'])
    expectInvalid(IpcArgs.worktreeInspect, [])
    expectInvalid(IpcArgs.worktreeInspect, [42])
    expect(validateArgs(IpcArgs.worktreeDiff, ['wt-1'], IpcChannels.worktreeDiff)).toEqual(['wt-1'])
    expectInvalid(IpcArgs.worktreeDiff, [''])

    expect(validateArgs(IpcArgs.worktreeCleanup, ['wt-1'], IpcChannels.worktreeCleanup)).toEqual(['wt-1'])
    expect(
      validateArgs(
        IpcArgs.worktreeCleanup,
        ['wt-1', { force: true, approvalId: 'appr-1' }],
        IpcChannels.worktreeCleanup
      )
    ).toEqual(['wt-1', { force: true, approvalId: 'appr-1' }])
    expectInvalid(IpcArgs.worktreeCleanup, ['wt-1', true])
    expectInvalid(IpcArgs.worktreeCleanup, ['wt-1', { force: 'yes' }])
    expectInvalid(IpcArgs.worktreeCleanup, ['wt-1', { unexpected: true }])
    expectInvalid(IpcArgs.worktreeCleanup, ['wt-1', { force: true }, 'extra'])
  })
})

describe('IPC argument validation — execution channels', () => {
  it('accepts a complete start request', () => {
    expect(validateArgs(IpcArgs.executionStart, [startRequest], IpcChannels.executionStart)[0]).toEqual(startRequest)
  })

  it('rejects missing, mistyped and unsafe start request fields', () => {
    expectInvalid(IpcArgs.executionStart, [])
    const { workflowId: _workflowId, ...missingWorkflow } = startRequest
    void _workflowId
    expectInvalid(IpcArgs.executionStart, [missingWorkflow])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, kind: 'bogus' }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, tool: 'delete_file' }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, timeoutMs: -1 }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, timeoutMs: 1.5 }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, approvalId: '' }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, unexpected: true }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, command: { ...command, cwd: '../outside' } }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, command: { ...command, executable: 'node\0' } }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, command: { ...command, args: 'not-an-array' } }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, command: { ...command, env: { KEY: 1 } } }])
    expectInvalid(IpcArgs.executionStart, [{ ...startRequest, command: { executable: 'node', cwd: command.cwd } }])
  })

  it('validates execution status and cancel tuples', () => {
    expect(validateArgs(IpcArgs.executionStatus, ['exec-1'], IpcChannels.executionStatus)).toEqual(['exec-1'])
    expect(validateArgs(IpcArgs.executionCancel, ['exec-1'], IpcChannels.executionCancel)).toEqual(['exec-1'])
    expectInvalid(IpcArgs.executionStatus, [])
    expectInvalid(IpcArgs.executionStatus, [null])
    expectInvalid(IpcArgs.executionCancel, [''])
    expectInvalid(IpcArgs.executionCancel, ['exec-1', true])
  })
})

describe('IPC argument validation — chat history channels', () => {
  const message = {
    id: 'msg-1',
    sessionId: 'chat-1',
    role: 'user',
    content: 'Hello',
    status: 'done',
  }

  it('validates chat session lookup tuples', () => {
    expect(validateArgs(IpcArgs.chatListSessions, [], IpcChannels.chatListSessions)).toEqual([])
    expectInvalid(IpcArgs.chatListSessions, ['extra'])
    expect(validateArgs(IpcArgs.chatGetSession, ['chat-1'], IpcChannels.chatGetSession)).toEqual(['chat-1'])
    expect(validateArgs(IpcArgs.chatGetMessages, ['chat-1'], IpcChannels.chatGetMessages)).toEqual(['chat-1'])
    expectInvalid(IpcArgs.chatGetSession, [])
    expectInvalid(IpcArgs.chatGetMessages, [42])
  })

  it('validates persisted message writes and rejects streaming statuses', () => {
    expect(validateArgs(IpcArgs.chatSaveMessage, [message], IpcChannels.chatSaveMessage)[0]).toEqual(message)
    expect(
      validateArgs(
        IpcArgs.chatSaveMessage,
        [{ ...message, role: 'assistant', status: 'error', error: 'boom', createdAt: 1 }],
        IpcChannels.chatSaveMessage
      )[0]
    ).toMatchObject({ role: 'assistant', status: 'error', error: 'boom', createdAt: 1 })
    expectInvalid(IpcArgs.chatSaveMessage, [])
    expectInvalid(IpcArgs.chatSaveMessage, [{ ...message, status: 'streaming' }])
    expectInvalid(IpcArgs.chatSaveMessage, [{ ...message, role: 'system' }])
    expectInvalid(IpcArgs.chatSaveMessage, [{ ...message, content: 42 }])
    expectInvalid(IpcArgs.chatSaveMessage, [{ ...message, surprise: true }])
  })
})

describe('IPC argument validation — agent spawn intent', () => {
  it('strips renderer-controlled execution fields instead of trusting them', () => {
    const parsed = validateArgs(
      IpcArgs.agentSpawn,
      [
        {
          workflowId: 'wf-1',
          role: 'research',
          objective: 'Inspect the repository',
          workingDirectory: 'C:\\Windows',
          modelConfig: { providerId: 'evil', modelId: 'evil/model' },
          taskId: 'task-1',
          parentAgentId: 'parent-1',
          executionLimits: { timeoutMs: 9_999_999 },
          dynamicProfile: { allowedTools: ['execute_command'] },
        },
      ],
      IpcChannels.agentSpawn
    )[0]

    expect(parsed).toEqual({
      workflowId: 'wf-1',
      role: 'research',
      objective: 'Inspect the repository',
    })
  })
})
