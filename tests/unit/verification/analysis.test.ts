import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkScope, isNonRegularChange, parseNameStatusZ, parseNumstatZ, parseRawZ, pathOwnedBy, pathProblem, type DiffFile } from '../../../electron/verification/diff-facts'
import { assertLocalOnly } from '../../../electron/verification/git'
import { archiveKind, decodeForScan, isEnvFile, runStaticChecks, scanAddedLines, scanContent, LARGE_BINARY_BYTES, MAX_SCANNABLE_BLOB_BYTES } from '../../../electron/verification/static-checks'
import {
  assertUserActor,
  detectVerificationCommands,
  forbiddenPackageManagerUse,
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
    const sha = 'a'.repeat(40)
    expect(parseRawZ(`:000000 120000 ${'0'.repeat(40)} ${sha} A\0src/link\0:100644 100644 ${sha} ${sha} M\0b c.txt\0`)).toEqual([
      { status: 'A', path: 'src/link', oldMode: '000000', newMode: '120000' },
      { status: 'M', path: 'b c.txt', oldMode: '100644', newMode: '100644' },
    ])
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

  const file = (path: string, overrides: Partial<DiffFile> = {}): DiffFile => ({ path, status: 'A', added: 1, deleted: 0, binary: false, oldMode: '000000', newMode: '100644', ...overrides })
  const blob = (content: string) => ({ size: content.length, content })

  it('flags .env files (not examples) and large binaries (warning only)', () => {
    expect(isEnvFile('.env')).toBe(true)
    expect(isEnvFile('config/.env.production')).toBe(true)
    expect(isEnvFile('prod.env')).toBe(true)
    expect(isEnvFile('.env.example')).toBe(false)
    expect(isEnvFile('environment.ts')).toBe(false)
    const big = 'x'.repeat(LARGE_BINARY_BYTES + 1)
    const result = runStaticChecks({
      scanText: '',
      files: [file('.env.local'), file('big.bin', { binary: true, added: null, deleted: null }), file('.env', { status: 'D', newMode: '000000' })],
      blobs: new Map([['.env.local', blob('X=1\n')], ['big.bin', blob(big)]]),
    })
    expect(result.ok).toBe(false)
    expect(result.findings.map((finding) => `${finding.kind}:${finding.severity}`)).toEqual(['env_file:failure', 'large_binary:warning'])
    const binaryOnly = runStaticChecks({ scanText: '', files: [file('big.bin', { binary: true })], blobs: new Map([['big.bin', blob(big)]]) })
    expect(binaryOnly).toMatchObject({ ok: true, hold: false })
  })

  it('R1: inside a hunk, an added line starting with "++ " is an added line, not a file header', () => {
    const secret = key('AKIA', 'IOSFODNN7', 'QWERTYU')
    const diffText = ['diff --git a/k b/k', '--- a/k', '+++ b/k', '@@ -1,2 +1,3 @@', ' keep', `+++ ${secret}`, `--- removed`, '+tail', ''].join('\n')
    expect(scanAddedLines(diffText)).toEqual([expect.objectContaining({ rule: 'aws_access_key_id', file: 'k', line: 2 })])
    // a following file header is recognised again once the hunk is exhausted
    const two = [...diffText.split('\n').slice(0, -1), 'diff --git a/z b/z', '--- /dev/null', '+++ b/z', '@@ -0,0 +1 @@', `+${secret}`, ''].join('\n')
    expect(scanAddedLines(two).map((finding) => `${finding.file}:${finding.line}`)).toEqual(['k:2', 'z:1'])
  })

  it('R2/R3: scans the full blob content as bytes, independent of the diff text', () => {
    const secret = key('ghp_', 'a'.repeat(36))
    const result = runStaticChecks({ scanText: '', files: [file('src/blob.bin', { binary: true })], blobs: new Map([['src/blob.bin', blob(`\u0000\u0000${String.fromCharCode(0xff)}=${secret}\n`)]]) })
    expect(result.ok).toBe(false)
    expect(result.findings).toEqual([expect.objectContaining({ kind: 'secret', rule: 'github_token', file: 'src/blob.bin', line: 1 })])
    expect(JSON.stringify(result.findings)).not.toContain(secret)
  })

  it('unscannable blobs are held for a human; non-regular modes fail (R11)', () => {
    const held = runStaticChecks({ scanText: '', files: [file('huge.dat')], blobs: new Map([['huge.dat', { size: MAX_SCANNABLE_BLOB_BYTES + 1, content: null }]]) })
    expect(held).toMatchObject({ ok: false, hold: true })
    expect(held.findings[0]).toMatchObject({ kind: 'unscannable', severity: 'hold' })
    const link = runStaticChecks({ scanText: '', files: [file('src/link', { newMode: '120000' }), file('vendor/sub', { newMode: '160000' })], blobs: new Map() })
    expect(link).toMatchObject({ ok: false, hold: false })
    expect(link.findings.map((finding) => finding.rule)).toEqual(['mode_120000', 'mode_160000'])
    expect(isNonRegularChange({ status: 'M', newMode: '100755' })).toBe(false)
    expect(isNonRegularChange({ status: 'D', newMode: '000000' })).toBe(false)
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

  it('R6: skips global option values and refuses protocol overrides', () => {
    expect(() => assertLocalOnly(['-C', '/tmp', 'push'])).toThrowError(/never run/)
    expect(() => assertLocalOnly(['--git-dir', 'x', '--work-tree', 'y', 'fetch'])).toThrowError(/never run/)
    expect(() => assertLocalOnly(['--git-dir=x', 'PUSH'])).toThrowError(/never run/)
    expect(() => assertLocalOnly(['-c', 'user.name=x', 'pull'])).toThrowError(/never run/)
    expect(() => assertLocalOnly(['-c', 'protocol.allow=always', 'status'])).toThrowError(/protocol/)
    expect(() => assertLocalOnly(['-cprotocol.file.allow=always', 'status'])).toThrowError(/protocol/)
    expect(() => assertLocalOnly(['-c', 'core.quotePath=false', 'status'])).not.toThrow()
    // a value that merely looks like a subcommand is not one
    expect(() => assertLocalOnly(['-C', 'push', 'status'])).not.toThrow()
  })
})

describe('R5: verification profile command policy', () => {
  it('refuses package-manager publish / registry / git verbs, including nested invocations', () => {
    expect(forbiddenPackageManagerUse('npm', ['publish'])).toBe('npm publish')
    expect(forbiddenPackageManagerUse('npx', ['npm', 'publish', '--access', 'public'])).toBe('npx publish')
    expect(forbiddenPackageManagerUse('pnpm', ['--filter', 'x', 'publish'])).toBe('pnpm publish')
    expect(forbiddenPackageManagerUse('npx', ['git', 'push'])).toBe('npx git')
    expect(forbiddenPackageManagerUse('yarn', ['npm', 'login'])).toBe('yarn login')
    expect(forbiddenPackageManagerUse('npm', ['run', 'build'])).toBeNull()
    expect(forbiddenPackageManagerUse('npx', ['vitest', 'run', 'token'])).toBeNull()
    expect(forbiddenPackageManagerUse('node', ['publish.js'])).toBeNull()
  })
})

describe('re-review fixes (N4, N5, R5 residual)', () => {
  const awsKey = key('AKIA', 'IOSFODNN7', 'QWERTYU')

  it('N4: refuses -c alias.* and --config-env', () => {
    expect(() => assertLocalOnly(['-c', 'alias.sync=push', 'sync'])).toThrowError(/alias/)
    expect(() => assertLocalOnly(['-cALIAS.get=!git fetch', 'get'])).toThrowError(/alias/)
    expect(() => assertLocalOnly(['--config-env', 'core.x=ENV', 'status'])).toThrowError(/config-env/)
    expect(() => assertLocalOnly(['--config-env=core.x=ENV', 'status'])).toThrowError(/config-env/)
  })

  it('N5: decodes UTF-16 LE/BE (BOM or NUL pattern) before scanning', () => {
    const text = `aws = ${awsKey}\n`
    const le = Buffer.from(text, 'utf16le')
    const be = Buffer.from(le)
    for (let index = 0; index + 1 < be.length; index += 2) [be[index], be[index + 1]] = [be[index + 1], be[index]]
    for (const bytes of [le, be, Buffer.concat([Buffer.from([0xff, 0xfe]), le]), Buffer.concat([Buffer.from([0xfe, 0xff]), be])]) {
      const latin1 = bytes.toString('latin1')
      expect(decodeForScan(latin1).some((view) => view.includes(awsKey))).toBe(true)
      expect(scanContent('creds.txt', latin1).map((finding) => finding.rule)).toEqual(['aws_access_key_id'])
    }
    expect(decodeForScan('plain ascii text')).toHaveLength(1)
  })

  it('N5: archives are held as unscannable by magic bytes', () => {
    const latin1 = (bytes: number[], tail = 'payload') => Buffer.concat([Buffer.from(bytes), Buffer.from(tail)]).toString('latin1')
    expect(archiveKind(latin1([0x50, 0x4b, 0x03, 0x04]))).toBe('zip')
    expect(archiveKind(latin1([0x1f, 0x8b, 0x08]))).toBe('gzip')
    expect(archiveKind(latin1([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))).toBe('7z')
    expect(archiveKind(latin1([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]))).toBe('rar')
    expect(archiveKind(`${'\0'.repeat(257)}ustar\0`)).toBe('tar')
    expect(archiveKind('PK is just text')).toBeNull()
    const held = runStaticChecks({
      scanText: '',
      files: [{ path: 'fixtures/data.zip', status: 'A', added: null, deleted: null, binary: true, oldMode: '000000', newMode: '100644' }],
      blobs: new Map([['fixtures/data.zip', { size: 10, content: latin1([0x50, 0x4b, 0x03, 0x04]) }]]),
    })
    expect(held).toMatchObject({ ok: false, hold: true })
    expect(held.findings[0].preview).toContain('zip archive')
  })

  it('R5 residual: package-manager exec verbs are refused; npx <tool> stays allowed', () => {
    expect(forbiddenPackageManagerUse('npm', ['exec', 'git', 'push'])).toBe('npm exec')
    expect(forbiddenPackageManagerUse('npm', ['x', 'something'])).toBe('npm x')
    expect(forbiddenPackageManagerUse('pnpm', ['dlx', 'tool'])).toBe('pnpm dlx')
    expect(forbiddenPackageManagerUse('pnpm', ['exec', 'tool'])).toBe('pnpm exec')
    expect(forbiddenPackageManagerUse('yarn', ['dlx', 'tool'])).toBe('yarn dlx')
    expect(forbiddenPackageManagerUse('yarn', ['exec', 'tool'])).toBe('yarn exec')
    expect(forbiddenPackageManagerUse('bun', ['x', 'tool'])).toBe('bun x')
    expect(forbiddenPackageManagerUse('bunx', ['tool'])).toBe('bunx')
    expect(forbiddenPackageManagerUse('pnpx', ['git', 'push'])).toBe('pnpx git')
    expect(forbiddenPackageManagerUse('npx', ['vitest', 'run'])).toBeNull()
    expect(forbiddenPackageManagerUse('npx', ['tsc', '--noEmit'])).toBeNull()
  })
})