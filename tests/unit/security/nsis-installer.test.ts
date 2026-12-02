import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectPackagedPaths, renderOwnedFilesInclude } from '../../../build/nsis-owned-files.mjs'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

describe('NSIS ownership list', () => {
  it('collects package files and directories as relative paths', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-nsis-manifest-'))
    temporaryRoots.push(root)
    await fs.mkdir(path.join(root, 'resources', 'opencode'), { recursive: true })
    await fs.writeFile(path.join(root, 'Forge AI.exe'), 'exe')
    await fs.writeFile(path.join(root, 'resources', 'app.asar'), 'asar')
    await fs.writeFile(path.join(root, 'resources', 'opencode', 'opencode.exe'), 'runtime')

    await expect(collectPackagedPaths(root)).resolves.toEqual({
      files: [
        'Forge AI.exe',
        path.join('resources', 'app.asar'),
        path.join('resources', 'opencode', 'opencode.exe'),
      ],
      directories: [path.join('resources'), path.join('resources', 'opencode')],
    })
  })

  it('compiles exact file deletes and nonrecursive directory cleanup', () => {
    const include = renderOwnedFilesInclude({
      files: ['Forge AI.exe', path.join('resources', 'app.asar'), path.join('resources', 'cache$.bin')],
      directories: ['resources'],
      uninstallerFilename: 'Uninstall Forge AI.exe',
    })

    expect(include).toContain('Delete "$INSTDIR\\Forge AI.exe"')
    expect(include).toContain('Delete "$INSTDIR\\resources\\app.asar"')
    expect(include).toContain('Delete "$INSTDIR\\resources\\cache$$.bin"')
    expect(include).toContain('RMDir "$INSTDIR\\resources"')
    expect(include).not.toContain('RMDir /r')
    expect(include).toContain('Call un.ForgeCheckOwnedPathReparse')
    expect(include).toContain('Call un.ForgeCheckHardLinkCount')
    expect(include).toContain('Call ForgeCheckHardLinkCount')
    expect(include).toContain('Delete "$INSTDIR\\Uninstall Forge AI.exe"')
    expect(include).not.toContain('${UNINSTALL_FILENAME}')
    expect(include).not.toContain('debug.log')
    expect(include).not.toContain('uninstallerIcon.ico')
  })

  it('records safe stage, owned relative path, and result for post-registration ACL failures', async () => {
    const include = renderOwnedFilesInclude({
      files: ['Forge AI.exe', path.join('resources', 'app.asar')],
      directories: ['resources'],
    })
    const installer = await fs.readFile(new URL('../../../build/nsis-installer.nsh', import.meta.url), 'utf8')

    expect(include).toContain('StrCpy $ForgeFailureStage "owned-file-inspection"')
    expect(include).toContain('StrCpy $ForgeFailurePath "resources\\app.asar"')
    expect(include).toContain('StrCpy $ForgeFailureStage "owned-directory-acl"')
    expect(include).toContain('StrCpy $ForgeFailureStage "owned-file-acl"')
    expect(include).toContain('StrCpy $ForgeFailureCode "$0"')
    expect(include).toContain('!insertmacro ForgeAclFailure')
    expect(installer).toContain('WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "ForgeLastInstallFailure"')
    expect(installer).toContain('StrCpy $ForgeFailureStage "install-root-acl"')
    expect(installer).toContain('DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "ForgeLastInstallFailure"')
  })

  it('fails closed when link-count metadata is not exactly one and rejects non-fixed drive roots', async () => {
    const installer = await fs.readFile(new URL('../../../build/nsis-installer.nsh', import.meta.url), 'utf8')

    expect(installer).toContain('${ElseIf} $R3 != 1')
    expect(installer).toContain('GetDriveTypeW(w "$ForgePathPrefix")')
    expect(installer).toContain('${If} $0 != 3')
    expect(installer).toContain('Network, removable, and unknown drive types are not supported.')
  })

  it('fails closed on inaccessible path components and directory enumeration while allowing missing or empty folders', async () => {
    const installer = await fs.readFile(new URL('../../../build/nsis-installer.nsh', import.meta.url), 'utf8')

    expect(installer).not.toMatch(/System::Call ['"](?:Kernel32|kernel32)::GetLastError/)
    expect(installer).toContain('FindFirstFileW')
    expect(installer).toContain('FindNextFileW')
    expect(installer).toContain('?e')
    expect(installer).toContain('Could not safely inspect a destination path component.')
    expect(installer).toContain('Could not safely inspect the destination folder.')
    expect(installer).toContain('Could not safely inspect the installed file tree.')
    expect(installer).toContain('The registered install tree is missing or inaccessible.')
    expect(installer).toContain('Could not safely inspect a Forge-owned install path.')
    expect(installer).toContain('${If} $0 != 18')
  })
})
