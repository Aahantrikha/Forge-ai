import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkScope, parseNameStatusZ, parseNumstatZ, pathOwnedBy, pathProblem } from '../../../electron/verification/diff-facts'
import { assertLocalOnly } from '../../../electron/verification/git'
import { isEnvFile, runStaticChecks, scanAddedLines, LARGE_BINARY_BYTES } from '../../../electron/verification/static-checks'
import {
  assertUserActor,
  detectVerificationCommands,
  hashVerificationCommands,
} from '../../../electron/verification/verification-profile-service'
import { ledgerFailureClass } from '../../../electron/verification/verification-service'
import { isRetryableFailure, type VerificationCommand } from '../../../src/shared/domain'

const key = (...parts: string[]) => parts.join('')

describe('diff parsing', () => {
  it('parses -z name-status and numstat (binary = -/-)', () => {
    expect(parseNameStatusZ('M\0src/a.ts\0A\0b c.txt\0D\0old.txt\0')).toEqual([
      { status: 'M', path: 'src/a.ts' },
      { status: 'A', path: 'b c.txt' },
      { status: 'D', path: 'old.txt' },
    ])
    const stats = parseNumstatZ('3\t1\tsrc/a.ts\0-\t-\timg.png\0')
    expect(stats.get('src/a.ts')).toEqual({ added: 3, deleted: 1, binary: false })
    expect(stats.get('img.png')).toEqual({ added: null, deleted: null, binary: true })
  })
})

describe('path validation and scope', () => {
  it('rejects .git internals, absolute paths, traversal and control characters', () => {
    expect(pathProblem('.git/config')).toBe('git_internal')
    expect(pathProblem('sub/.GIT/hooks/pre-commit')).toBe('git_internal')
    expect(pathProblem('.git.')).toBe('git_internal')
    expect(pathProblem('GIT~1/config')).toBe('git_internal')
    expect(pathProblem('/etc/passwd')).toBe('absolute')
    expect(pathProblem('C:/Windows/system.ini')).toBe('absolute')
    expect(pathProblem('src/../../outside')).toBe('traversal')
    expect(pathProblem('a\nb')).toBe('control_chars')
    expect(pathProblem('.github/workflows/ci.yml')).toBeNull()
    expect(pathProblem('src/.gitignore')).toBeNull()
  })

  it('matches ownership strictly with directory semantics', () => {
    expect(pathOwnedBy('src/a/b.ts', 'src/**')).toBe(true)
    expect(pathOwnedBy('src/a.ts', 'src/*.ts')).toBe(true)
    expect(pathOwnedBy('src/a/b.ts', 'src/*.ts')).toBe(false)
    expect(pathOwnedBy('src/x/y.ts', 'src')).toBe(true)
    expect(pathOwnedBy('srcx/y.ts', 'src')).toBe(false)
    expect(pathOwnedBy('docs/a.md', '**/*.md')).toBe(true)
    expect(pathOwnedBy('a.md', '**/*.md')).toBe(true)
    expect(pathOwnedBy('SRC/a.ts', 'src/**')).toBe(false)
    expect(pathOwnedBy('anything', '../**')).toBe(false)
    expect(pathOwnedBy('anything', '/abs/**')).toBe(false)
  })

  it('reports out-of-scope and invalid paths separately', () => {
    const result = checkScope(['src/a.ts', 'package.json', '.git/hooks/post-merge'], ['src/**'])
    expect(result).toEqual({ ok: false, outOfScope: ['package.json'], invalid: [{ path: '.git/hooks/post-merge', problem: 'git_internal' }] })
    expect(checkScope(['src/a.ts'], ['src/**']).ok).toBe(true)
    expect(checkScope(['src/a.ts'], []).ok).toBe(false)
  })
})

describe('static checks', () => {
  const diff = (file: string, ...added: string[]) =>
    [`diff --git a/${file} b/${file}`, 'new file mode 100644', '--- /dev/null', `+++ b/${file}`, `@@ -0,0 +1,${added.length} @@`, ...added.map((line) => `+${line}`)].join('\n')

  it('detects each secret shape on added lines, with line numbers and redaction', () => {
    const secrets = [
      key('AKIA', 'IOSFODNN7', 'QWERTYU'),
      key('-----BEGIN OPENSSH ', 'PRIVATE KEY-----'),
      key('ghp_', 'a'.repeat(36)),
      key('github_pat_', 'B'.repeat(30)),
      key('sk-ant-api03-', 'x'.repeat(40)),
      key('sk-proj-', 'y'.repeat(50)),
      key('aws_secret_access_key = "', 'z'.repeat(40), '"'),
    ]
    const findings = scanAddedLines(diff('src/keys.ts', 'const ok = 1', ...secrets))
    expect(findings.map((finding) => finding.rule)).toEqual([
      'aws_access_key_id',
      'private_key',
      'github_token',
      'github_token',
      'anthropic_key',
      'openai_key',
      'aws_secret_access_key',
    ])
    expect(findings[0]).toMatchObject({ file: 'src/keys.ts', line: 2, severity: 'failure' })
    for (const [index, finding] of findings.entries()) expect(finding.preview).not.toContain(secrets[index].slice(6))
  })

  it('ignores removed lines and context, and benign look-alikes', () => {
    const removal = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,2 +1,1 @@', `-${key('AKIA', 'IOSFODNN7', 'QWERTYU')}`, ' keep'].join('\n')
    expect(scanAddedLines(removal)).toEqual([])
    expect(scanAddedLines(diff('a.ts', 'const skip = "sk-short"', 'AKIA lowercase akiaiosfodnn7qwertyu'))).toEqual([])
  })

  it('flags .env files (not examples) and large binaries (warning only)', () => {
    expect(isEnvFile('.env')).toBe(true)
    expect(isEnvFile('config/.env.production')).toBe(true)
    expect(isEnvFile('prod.env')).toBe(true)
    expect(isEnvFile('.env.example')).toBe(false)
    expect(isEnvFile('environment.ts')).toBe(false)
    const result = runStaticChecks(
      '',
      [
        { path: '.env.local', status: 'A', added: 1, deleted: 0, binary: false },
        { path: 'big.bin', status: 'A', added: null, deleted: null, binary: true },
        { path: '.env', status: 'D', added: 0, deleted: 1, binary: false },
      ],
      new Map([['big.bin', LARGE_BINARY_BYTES + 1]])
    )
    expect(result.ok).toBe(false)
    expect(result.findings.map((finding) => `${finding.kind}:${finding.severity}`)).toEqual(['env_file:failure', 'large_binary:warning'])
    const binaryOnly = runStaticChecks('', [{ path: 'big.bin', status: 'A', added: null, deleted: null, binary: true }], new Map([['big.bin', LARGE_BINARY_BYTES + 1]]))
    expect(binaryOnly.ok).toBe(true)
  })
})

describe('verification profile hashing and actors', () => {
  const command: VerificationCommand = { name: 'tests', executable: 'npx', args: ['vitest', 'run'], timeoutMs: 1000 }

  it('changes the hash on any edit (order, args, timeout, project)', () => {
    const base = hashVerificationCommands('p1', [command])
    expect(hashVerificationCommands('p1', [command])).toBe(base)
    expect(hashVerificationCommands('p1', [{ ...command, args: ['vitest'] }])).not.toBe(base)
    expect(hashVerificationCommands('p1', [{ ...command, timeoutMs: 1001 }])).not.toBe(base)
    expect(hashVerificationCommands('p2', [command])).not.toBe(base)
    const second = { ...command, name: 'lint', args: ['eslint', '.'] }
    expect(hashVerificationCommands('p1', [command, second])).not.toBe(hashVerificationCommands('p1', [second, command]))
  })

  it('only the user actor can decide', () => {
    expect(() => assertUserActor('user', 'x')).not.toThrow()
    for (const actor of ['agent-1', 'USER', 'forge-verification', '']) expect(() => assertUserActor(actor, 'x')).toThrow(/Only the user/)
  })

  it('maps scope/security failures to non-retryable classes and command/review failures to retryable', () => {
    expect(isRetryableFailure(ledgerFailureClass('scope_violation'))).toBe(false)
    expect(isRetryableFailure(ledgerFailureClass('secret_detected'))).toBe(false)
    expect(isRetryableFailure(ledgerFailureClass('invalid_path'))).toBe(false)
    expect(isRetryableFailure(ledgerFailureClass('command_failed'))).toBe(true)
    expect(isRetryableFailure(ledgerFailureClass('review_not_met'))).toBe(true)
  })
})

describe('detectVerificationCommands (proposal only)', () => {
  it('proposes direct npx invocations for plain tool scripts and npm run otherwise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-detect-'))
    try {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { test: 'vitest run', typecheck: 'tsc --noEmit', lint: 'eslint . && echo done', build: 'node build.js', dev: 'vite' } })
      )
      const proposals = detectVerificationCommands(dir)
      expect(proposals.map((proposal) => proposal.command)).toEqual([
        { name: 'test', executable: 'npx', args: ['vitest', 'run'], timeoutMs: 15 * 60_000 },
        { name: 'typecheck', executable: 'npx', args: ['tsc', '--noEmit'], timeoutMs: 10 * 60_000 },
        { name: 'lint', executable: 'npm', args: ['run', 'lint'], timeoutMs: 10 * 60_000 },
        { name: 'build', executable: 'npm', args: ['run', 'build'], timeoutMs: 15 * 60_000 },
      ])
      expect(proposals[2].reason).toContain('shell')
      expect(detectVerificationCommands(path.join(dir, 'missing'))).toEqual([])
      fs.writeFileSync(path.join(dir, 'package.json'), '{not json')
      expect(detectVerificationCommands(dir)).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('git runner', () => {
  it('never runs network subcommands', () => {
    for (const sub of ['push', 'fetch', 'pull', 'clone', 'remote', 'ls-remote', 'submodule']) {
      expect(() => assertLocalOnly([sub, 'origin'])).toThrowError(/never run/)
    }
    expect(() => assertLocalOnly(['merge', '--no-ff', 'abc'])).not.toThrow()
  })
})
