import fs from 'node:fs/promises'
import path from 'node:path'

function nsisPath(relativePath) {
  const normalized = relativePath.split(/[\\/]/).join('\\')
  if (/[\r\n"]/.test(normalized) || normalized.split('\\').some((part) => part === '..' || part === '')) {
    throw new Error(`Unsafe path in NSIS ownership manifest: ${relativePath}`)
  }
  return normalized.replaceAll('$', () => '$$')
}

export async function collectPackagedPaths(root) {
  const files = []
  const directories = []

  async function visit(directory, relative = '') {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const childRelative = relative ? path.join(relative, entry.name) : entry.name
      const fullPath = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing to package a reparse point in the NSIS ownership list: ${fullPath}`)
      }
      if (entry.isDirectory()) {
        directories.push(childRelative)
        await visit(fullPath, childRelative)
      } else if (entry.isFile()) {
        files.push(childRelative)
      } else {
        throw new Error(`Unsupported packaged file type in the NSIS ownership list: ${fullPath}`)
      }
    }
  }

  await visit(root)
  return { files, directories }
}

export function renderOwnedFilesInclude({ files, directories, uninstallerFilename = 'Uninstall Forge AI.exe' }) {
  // electron-builder's NSIS target injects this helper into the archive after
  // afterPack. Keep it in the immutable ownership set used by upgrade and uninstall.
  const filePaths = [...new Set([...files, path.join('resources', 'elevate.exe')])].map(nsisPath)
  const dirPaths = [...new Set([...directories, 'resources'])].map(nsisPath)
  const uninstallerPath = nsisPath(uninstallerFilename)
  const lines = [
    '; Generated from the packaged Windows payload by build/nsis-owned-files.mjs.',
    '; Do not edit: the NSIS installer and uninstaller use this ownership list.',
    '!macro ForgeCheckOwnedPath _path _owned',
    '  StrCpy ${_owned} "0"',
    `  \${If} \${_path} == "$INSTDIR\\${uninstallerPath}"`,
    '    StrCpy ${_owned} "1"',
    '  ${EndIf}',
  ]

  for (const relativePath of [...filePaths, ...dirPaths]) {
    lines.push(`  \${If} \${_path} == "$INSTDIR\\${relativePath}"`)
    lines.push('    StrCpy ${_owned} "1"')
    lines.push('  ${EndIf}')
  }

  lines.push('!macroend', '', '!macro ForgeDeleteOwnedFiles')
  lines.push(`  Delete "$INSTDIR\\${uninstallerPath}"`)
  for (const relativePath of filePaths) lines.push(`  Delete "$INSTDIR\\${relativePath}"`)
  lines.push('!macroend', '', '!macro ForgeCheckOwnedPathsForReparse')
  for (const relativePath of [...dirPaths, ...filePaths]) {
    lines.push(`  StrCpy $ForgePathPrefix "$INSTDIR\\${relativePath}"`)
    lines.push('  Call un.ForgeCheckOwnedPathReparse')
  }
  for (const relativePath of filePaths) {
    lines.push('  StrCpy $ForgePathPrefix "$INSTDIR\\' + relativePath + '"')
    lines.push('  Call un.ForgeCheckHardLinkCount')
  }
  lines.push('!macroend', '', '!macro ForgeGrantOwnedFileAcls')
  for (const relativePath of filePaths) {
    lines.push('  StrCpy $ForgeFailureStage "owned-file-inspection"')
    lines.push(`  StrCpy $ForgeFailurePath "${relativePath}"`)
    lines.push('  StrCpy $ForgePathPrefix "$INSTDIR\\' + relativePath + '"')
    lines.push('  Call ForgeCheckHardLinkCount')
    lines.push('  ${If} $ForgeValidationError != ""')
    lines.push('    StrCpy $ForgeFailureCode "file-metadata-check"')
    lines.push('    !insertmacro ForgeAclFailure')
    lines.push('  ${EndIf}')
  }
  for (const relativePath of dirPaths) {
    lines.push('  StrCpy $ForgeFailureStage "owned-directory-acl"')
    lines.push(`  StrCpy $ForgeFailurePath "${relativePath}"`)
    lines.push(`  ExecWait '\"$SYSDIR\\icacls.exe\" \"$INSTDIR\\${relativePath}\" /grant *S-1-15-2-1:(OI)(CI)(RX) /Q' $0`)
    lines.push('  ${If} $0 != 0')
    lines.push('    StrCpy $ForgeFailureCode "$0"')
    lines.push('    StrCpy $ForgeValidationError "Could not grant sandbox read access to a Forge folder."')
    lines.push('    !insertmacro ForgeAclFailure')
    lines.push('  ${EndIf}')
  }
  for (const relativePath of filePaths) {
    lines.push('  StrCpy $ForgeFailureStage "owned-file-acl"')
    lines.push(`  StrCpy $ForgeFailurePath "${relativePath}"`)
    lines.push(`  ExecWait '\"$SYSDIR\\icacls.exe\" \"$INSTDIR\\${relativePath}\" /grant *S-1-15-2-1:(RX) /Q' $0`)
    lines.push('  ${If} $0 != 0')
    lines.push('    StrCpy $ForgeFailureCode "$0"')
    lines.push('    StrCpy $ForgeValidationError "Could not grant sandbox read access to a Forge file."')
    lines.push('    !insertmacro ForgeAclFailure')
    lines.push('  ${EndIf}')
  }
  lines.push('!macroend', '', '!macro ForgeRemoveOwnedDirectories')
  for (const relativePath of [...dirPaths].sort((a, b) => b.split('\\').length - a.split('\\').length || b.localeCompare(a))) {
    lines.push(`  RMDir "$INSTDIR\\${relativePath}"`)
  }
  lines.push('!macroend', '')
  return lines.join('\r\n')
}

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return
  const generatedInclude = path.resolve(context.appOutDir, '..', `forge-nsis-owned-files-${process.pid}.nsh`)
  const { files, directories } = await collectPackagedPaths(context.appOutDir)
  const productFilename = context.packager.appInfo.productFilename
  if (!productFilename || /[\\/\r\n"]/.test(productFilename)) {
    throw new Error('Cannot determine a safe NSIS uninstaller filename from the packaged product identity.')
  }
  const source = renderOwnedFilesInclude({ files, directories, uninstallerFilename: `Uninstall ${productFilename}.exe` })
  if (!source.includes('!macro ForgeCheckOwnedPath') || !source.includes('!macro ForgeRemoveOwnedDirectories')) {
    throw new Error('The NSIS ownership include is incomplete.')
  }
  await fs.writeFile(generatedInclude, source, 'utf8')
  process.env.FORGE_NSIS_OWNERSHIP_INCLUDE = generatedInclude
}
