import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openBoundedTextLog } from '../../../electron/observability/bounded-text-log'

const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempLogFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bounded-log-'))
  dirs.push(directory)
  return path.join(directory, 'electron-debug.log')
}

describe('openBoundedTextLog', () => {
  it('replaces a prior regular single-link log without opening it for truncation', () => {
    const file = tempLogFile()
    fs.writeFileSync(file, 'previous session')

    const log = openBoundedTextLog(file)
    expect(log.isEnabled()).toBe(true)
    log.write('current session')
    log.close()

    expect(fs.readFileSync(file, 'utf8')).toBe('current session\n')
  })

  it('keeps one session file within the configured total cap and bounds each UTF-8 entry', () => {
    const file = tempLogFile()
    const cap = 1024
    const log = openBoundedTextLog(file, cap)
    log.write('界'.repeat(100_000))
    log.write('later record must not exceed cap')

    const contents = fs.readFileSync(file, 'utf8')
    expect(fs.statSync(file).size).toBeLessThanOrEqual(cap)
    expect(contents).toContain('[truncated; original bytes=')
    expect(contents.endsWith('\n')).toBe(true)
    expect(contents).not.toContain('\uFFFD')
    expect(fs.existsSync(`${file}.1`)).toBe(false)
    log.close()
  })

  it('refuses symlink/reparse-point metadata before opening the path', () => {
    const file = tempLogFile()
    // Windows may deny creating symlinks when Developer Mode/privilege is off.
    // Exercise the exact lstat branch regardless of host privilege; hardlink
    // behavior below is also exercised against the real filesystem.
    const unsafeLinkStat = {
      isFile: () => false,
      isSymbolicLink: () => true,
      nlink: 1,
    } as fs.Stats
    const directoryStat = fs.lstatSync(path.dirname(file))
    vi.spyOn(fs, 'lstatSync').mockReturnValueOnce(directoryStat).mockReturnValueOnce(unsafeLinkStat)
    const open = vi.spyOn(fs, 'openSync')

    const log = openBoundedTextLog(file)
    expect(log.isEnabled()).toBe(false)
    log.write('must not be written')

    expect(open).not.toHaveBeenCalled()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('refuses a hard-linked existing path without modifying the shared file', () => {
    const file = tempLogFile()
    const target = path.join(path.dirname(file), 'outside.txt')
    fs.writeFileSync(target, 'preserve this content')
    fs.linkSync(target, file)

    const log = openBoundedTextLog(file)
    expect(log.isEnabled()).toBe(false)
    log.write('must not be written')

    expect(fs.readFileSync(target, 'utf8')).toBe('preserve this content')
    expect(fs.statSync(target).nlink).toBe(2)
  })

  it('fails closed if another entry wins the exclusive-create race', () => {
    const file = tempLogFile()
    const competingContent = 'created by competing process'
    const open = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      fs.writeFileSync(file, competingContent)
      const error = new Error('file exists') as NodeJS.ErrnoException
      error.code = 'EEXIST'
      throw error
    })

    const log = openBoundedTextLog(file)
    expect(log.isEnabled()).toBe(false)
    log.write('must not overwrite the competing entry')

    expect(fs.readFileSync(file, 'utf8')).toBe(competingContent)
    open.mockRestore()
  })

  it('stops writing if the owned pathname is replaced after creation', () => {
    const file = tempLogFile()
    const target = path.join(path.dirname(file), 'outside.txt')
    fs.writeFileSync(target, 'preserve this content')
    const log = openBoundedTextLog(file)
    expect(log.isEnabled()).toBe(true)

    fs.unlinkSync(file)
    fs.linkSync(target, file)
    log.write('must not reach the replacement')

    expect(log.isEnabled()).toBe(false)
    expect(fs.readFileSync(target, 'utf8')).toBe('preserve this content')
    log.close()
  })
})
