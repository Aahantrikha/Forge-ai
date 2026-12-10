// Run on Windows after npm run build has produced the exact candidate package:
// node tests/packaging/windows-lifecycle.cjs
// Both installers have a fresh QA identity. No existing Forge install is upgraded.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')
const { build, Platform, Arch } = require('electron-builder')
const JSON5 = require('json5')
const { extractFile } = require('@electron/asar')
const { DatabaseSync } = require('node:sqlite')
const { removeGeneratedLifecycleRoot } = require('./lifecycle-temp.cjs')

function launchAndClose(executable, profile) {
  const script = path.join(__dirname, 'windows-app-smoke.ps1')
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script,
    '-Executable', executable, '-ProfileDirectory', profile], {
    windowsHide: true, stdio: 'inherit', timeout: 160000,
  })
  const log = fs.readFileSync(path.join(profile, 'electron-debug.log'), 'utf8')
  assert.match(log, /Loading file: .*app\.asar[/\\]dist[/\\]index\.html/)
  assert.doesNotMatch(log, /did-fail-load|Shutdown timed out|failed to shut down/)
  const db = new DatabaseSync(path.join(profile, 'forge.db'), { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  } finally {
    db.close()
  }
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

async function main() {
  assert.equal(process.platform, 'win32', 'This test exercises native Windows installers.')
  const projectDir = path.resolve(__dirname, '../..')
  // Do not associate a lifecycle proof with only HEAD when tracked source is dirty.
  execFileSync('git', ['diff-index', '--quiet', 'HEAD', '--'], { cwd: projectDir, stdio: 'ignore' })
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: projectDir,
    encoding: 'utf8',
  }).split(/\r?\n/).filter(Boolean)
  const preservedUntrackedRoots = new Set(['.test-temp', 'acceptance-profile-20261201'])
  const unexpectedUntracked = untracked.filter((file) => {
    const rootName = file.replaceAll('\\', '/').split('/')[0]
    return !preservedUntrackedRoots.has(rootName)
  })
  assert.deepEqual(unexpectedUntracked, [], 'Lifecycle proof requires all untracked files to be explicitly accounted for.')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-installer-'))
  const guid = randomUUID()
  const name = 'forge-qa-' + guid.slice(0, 8)
  const id = 'test.forge.lifecycle.' + guid
  const installDir = path.join(root, name)
  // Keep the actual app profile inside this unique test root so the app-data
  // retention assertion covers the profile Forge really used, while remaining
  // isolated from any existing user or installation.
  const userData = path.join(root, 'profile-data')
  const marker = path.join(userData, 'retention-test.txt')
  const knownFile = path.join(installDir, 'resources', 'app.asar')
  const uninstallKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid
  const registered = () => {
    const result = spawnSync('reg.exe', ['query', uninstallKey, '/reg:64'], { windowsHide: true })
    if (result.error) throw result.error
    assert.ok(result.status === 0 || result.status === 1, 'Unable to check the QA registration.')
    return result.status === 0
  }
  const runInstaller = (file, args) => execFileSync(file, args, {
    cwd: root, stdio: 'inherit', timeout: 180000, windowsHide: true,
    // NSIS requires the install path as the final unquoted parameter, including its spaces.
    windowsVerbatimArguments: true,
  })
  const versionInstalled = () => JSON.parse(extractFile(knownFile, 'package.json').toString()).version
  const smokeProfile = userData
  const releaseVersion = require(path.join(projectDir, 'package.json')).version
  const candidateResources = path.join(projectDir, 'release', releaseVersion, 'win-unpacked', 'resources')
  const candidateAsar = path.join(candidateResources, 'app.asar')
  const opencodeSource = path.join(candidateResources, 'opencode', 'opencode.exe')
  assert.ok(fs.existsSync(opencodeSource), 'The bundled OpenCode runtime must exist before lifecycle packaging.')
  const opencodeHash = sha256(opencodeSource)
  const candidateAsarHash = sha256(candidateAsar)
  const opencodeSourceRelative = path.relative(projectDir, opencodeSource)
  const lifecycleConfigPath = path.join(root, 'lifecycle-electron-builder.json5')
  const lifecycleConfig = JSON5.parse(fs.readFileSync(path.join(projectDir, 'electron-builder.json5'), 'utf8'))
  assert.deepEqual(lifecycleConfig.win.extraResources, [{
    from: 'node_modules/opencode-windows-x64-baseline/bin/opencode.exe',
    to: 'opencode/opencode.exe',
  }], 'Unexpected production OpenCode resource mapping; review the lifecycle config override.')
  // electron-builder deep-merges arrays. Use a generated base config without
  // the default extraResource so only the hash-verified candidate binary is
  // copied into each QA package (the node_modules copy is EBUSY on this host).
  delete lifecycleConfig.win.extraResources
  fs.writeFileSync(lifecycleConfigPath, JSON.stringify(lifecycleConfig, null, 2), { flag: 'wx' })
  const lifecycleArtifacts = []
  const currentSidOutput = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  const currentSid = currentSidOutput.match(/S-1-(?:\d+-)+\d+/)?.[0]
  assert.ok(currentSid, 'Could not identify the current Windows user for ACL lifecycle checks.')
  const denyDirectoryListing = (directory) => {
    execFileSync('icacls.exe', [directory, '/deny', '*' + currentSid + ':(RD)'], { windowsHide: true, stdio: 'pipe' })
    assert.throws(() => fs.readdirSync(directory), 'The fixture must deny directory listing to be meaningful.')
  }
  const allowDirectoryListing = (directory) => {
    execFileSync('icacls.exe', [directory, '/remove:d', '*' + currentSid], { windowsHide: true, stdio: 'pipe' })
  }

  async function installer(version) {
    let verified = false
    const output = path.join(root, version)
    await build({
      projectDir,
      targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
      config: {
        extends: lifecycleConfigPath,
        directories: { output },
        appId: id,
        productName: name,
        extraMetadata: { name, productName: name, version },
        electronDist: path.dirname(require('electron')),
        win: {
          executableName: name,
          artifactName: name + '-setup.exe',
          signExecutable: false,
          extraResources: [{
            from: opencodeSourceRelative,
            to: 'opencode/opencode.exe',
          }],
        },
        nsis: { guid, perMachine: false, allowElevation: false, createDesktopShortcut: false,
          createStartMenuShortcut: false, runAfterFinish: false },
      },
      effectiveOptionComputed: async (options) => {
        if (!Array.isArray(options) || !options[0]?.APP_GUID) return false
        const [defines] = options
        assert.equal(defines.APP_GUID, guid)
        assert.equal(defines.UNINSTALL_APP_KEY, guid)
        assert.equal(defines.APP_ID, id)
        for (const field of ['APP_FILENAME', 'PRODUCT_FILENAME', 'PRODUCT_NAME', 'APP_PACKAGE_NAME']) {
          assert.equal(defines[field], name, field)
        }
        for (const field of ['DO_NOT_CREATE_DESKTOP_SHORTCUT', 'DO_NOT_CREATE_START_MENU_SHORTCUT']) {
          assert.ok(Object.hasOwn(defines, field), field)
        }
        verified = true
        return false
      },
    })
    assert.ok(verified, 'Refusing to run an installer without a verified disposable identity.')
    const setupPath = path.join(output, name + '-setup.exe')
    const asarPath = path.join(output, 'win-unpacked', 'resources', 'app.asar')
    const packagedOpenCode = path.join(output, 'win-unpacked', 'resources', 'opencode', 'opencode.exe')
    assert.equal(sha256(packagedOpenCode), opencodeHash, 'The QA install must contain the production OpenCode runtime.')
    const artifact = {
      version,
      setupPath,
      setupSha256: sha256(setupPath),
      asarSha256: sha256(asarPath),
      opencodeSha256: sha256(packagedOpenCode),
      defaultCandidateAsarSha256: candidateAsarHash,
    }
    lifecycleArtifacts.push(artifact)
    const stagingDirectory = path.join(output, 'win-unpacked')
    const relativeStagingPath = path.relative(root, stagingDirectory)
    assert.ok(
      relativeStagingPath && !relativeStagingPath.startsWith('..') && !path.isAbsolute(relativeStagingPath),
      'Refusing to remove a staging directory outside the unique lifecycle root.'
    )
    const rootStats = fs.lstatSync(root)
    const outputStats = fs.lstatSync(output)
    const stagingStats = fs.lstatSync(stagingDirectory)
    assert.ok(rootStats.isDirectory() && !rootStats.isSymbolicLink(), 'Expected a real unique lifecycle root.')
    assert.ok(outputStats.isDirectory() && !outputStats.isSymbolicLink(), 'Expected a real version output directory.')
    assert.ok(stagingStats.isDirectory() && !stagingStats.isSymbolicLink(), 'Expected a generated staging directory.')
    const realRoot = fs.realpathSync(root)
    const realOutput = fs.realpathSync(output)
    const realStaging = fs.realpathSync(stagingDirectory)
    for (const realPath of [realOutput, realStaging]) {
      const relativeRealPath = path.relative(realRoot, realPath)
      assert.ok(
        relativeRealPath && !relativeRealPath.startsWith('..') && !path.isAbsolute(relativeRealPath),
        'Refusing to remove a staging directory whose real path escapes the lifecycle root.'
      )
    }
    fs.rmSync(stagingDirectory, { recursive: true, force: false })
    return setupPath
  }

  console.log('Windows lifecycle evidence directory:', root)
  const first = await installer('0.1.0')
  const second = await installer('0.1.1')
  assert.equal(registered(), false)
  const occupied = path.join(root, 'occupied', name)
  fs.mkdirSync(occupied, { recursive: true })
  fs.writeFileSync(path.join(occupied, 'keep.txt'), guid, { flag: 'wx' })
  const rejected = spawnSync(first, ['/S', '/currentuser', '/D=' + occupied], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (rejected.error) throw rejected.error
  assert.ok(Number.isInteger(rejected.status) && rejected.status !== 0, 'Expected occupied destination to be refused.')
  assert.deepEqual(fs.readdirSync(occupied), ['keep.txt'])
  assert.equal(fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8'), guid)
  assert.equal(registered(), false)

  const deniedTarget = path.join(root, 'denied-listing', name)
  fs.mkdirSync(deniedTarget, { recursive: true })
  const deniedSentinel = path.join(deniedTarget, 'keep.txt')
  fs.writeFileSync(deniedSentinel, 'denied-listing sentinel ' + guid, { flag: 'wx' })
  denyDirectoryListing(deniedTarget)
  fs.writeFileSync(path.join(deniedTarget, 'write-still-allowed.txt'), guid, { flag: 'wx' })
  const refusedUnreadableTarget = spawnSync(first, ['/S', '/currentuser', '/D=' + deniedTarget], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedUnreadableTarget.error) throw refusedUnreadableTarget.error
  assert.ok(Number.isInteger(refusedUnreadableTarget.status) && refusedUnreadableTarget.status !== 0,
    'Expected an existing but unenumerable destination to be refused.')
  allowDirectoryListing(deniedTarget)
  assert.deepEqual(fs.readdirSync(deniedTarget).sort(), ['keep.txt', 'write-still-allowed.txt'])
  assert.equal(fs.readFileSync(deniedSentinel, 'utf8'), 'denied-listing sentinel ' + guid)
  assert.equal(registered(), false)

  const missingTarget = path.join(root, name + '-missing-control')
  assert.equal(fs.existsSync(missingTarget), false)
  runInstaller(first, ['/S', '/currentuser', '/D=' + missingTarget])
  assert.equal(registered(), true)
  const missingTargetUninstaller = path.join(missingTarget, 'Uninstall ' + name + '.exe')
  const removedMissingTarget = spawnSync(missingTargetUninstaller, ['/S', '/currentuser'], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (removedMissingTarget.error) throw removedMissingTarget.error
  assert.equal(removedMissingTarget.status, 0, 'Expected the missing-target control install to uninstall cleanly.')
  const missingTargetDeadline = Date.now() + 30000
  while (Date.now() < missingTargetDeadline && registered()) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(registered(), false)

  fs.mkdirSync(userData) // Fail if the random identity unexpectedly already has a profile.
  fs.writeFileSync(marker, guid, { flag: 'wx' })
  fs.mkdirSync(installDir) // Existing empty destination remains a supported install target.
  runInstaller(first, ['/S', '/currentuser', '/D=' + installDir])
  assert.equal(versionInstalled(), '0.1.0')
  assert.equal(sha256(knownFile), lifecycleArtifacts[0].asarSha256, 'Installed 0.1.0 ASAR must match the tested package.')
  assert.equal(
    sha256(path.join(installDir, 'resources', 'opencode', 'opencode.exe')),
    opencodeHash,
    'Installed 0.1.0 OpenCode runtime must match the production binary.'
  )
  assert.equal(registered(), true)
  launchAndClose(path.join(installDir, name + '.exe'), smokeProfile)

  const protectedResourcesDirectory = path.join(installDir, 'resources')
  const installedAsarHash = sha256(knownFile)
  denyDirectoryListing(protectedResourcesDirectory)
  const refusedUnreadableUpgrade = spawnSync(second, ['/S', '/currentuser'], {
    cwd: root, timeout: 180000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedUnreadableUpgrade.error) throw refusedUnreadableUpgrade.error
  assert.ok(Number.isInteger(refusedUnreadableUpgrade.status) && refusedUnreadableUpgrade.status !== 0,
    'Expected upgrade to refuse an unenumerable registered subtree.')
  allowDirectoryListing(protectedResourcesDirectory)
  assert.equal(versionInstalled(), '0.1.0')
  assert.equal(registered(), true)
  assert.equal(sha256(knownFile), installedAsarHash)

  const foreignUpgradeFile = path.join(installDir, 'unrelated-upgrade-file.txt')
  fs.writeFileSync(foreignUpgradeFile, 'foreign upgrade data ' + guid, { flag: 'wx' })
  const refusedForeignUpgrade = spawnSync(second, ['/S', '/currentuser'], {
    cwd: root, timeout: 180000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedForeignUpgrade.error) throw refusedForeignUpgrade.error
  assert.ok(Number.isInteger(refusedForeignUpgrade.status) && refusedForeignUpgrade.status !== 0,
    'Expected upgrade to refuse an unrelated file in the install tree.')
  assert.equal(versionInstalled(), '0.1.0')
  assert.equal(registered(), true)
  assert.equal(fs.readFileSync(foreignUpgradeFile, 'utf8'), 'foreign upgrade data ' + guid)
  fs.unlinkSync(foreignUpgradeFile)

  const reservedDebugLog = path.join(installDir, 'debug.log')
  fs.writeFileSync(reservedDebugLog, 'user-owned ' + guid, { flag: 'wx' })
  const refusedDebugLogUpgrade = spawnSync(second, ['/S', '/currentuser'], {
    cwd: root, timeout: 180000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedDebugLogUpgrade.error) throw refusedDebugLogUpgrade.error
  assert.ok(Number.isInteger(refusedDebugLogUpgrade.status) && refusedDebugLogUpgrade.status !== 0,
    'Expected upgrade to refuse a foreign reserved-name debug.log.')
  assert.equal(versionInstalled(), '0.1.0')
  assert.equal(fs.readFileSync(reservedDebugLog, 'utf8'), 'user-owned ' + guid)
  fs.unlinkSync(reservedDebugLog)

  const reservedIcon = path.join(installDir, 'uninstallerIcon.ico')
  fs.writeFileSync(reservedIcon, 'user-owned icon ' + guid, { flag: 'wx' })
  const refusedIconUpgrade = spawnSync(second, ['/S', '/currentuser'], {
    cwd: root, timeout: 180000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedIconUpgrade.error) throw refusedIconUpgrade.error
  assert.ok(Number.isInteger(refusedIconUpgrade.status) && refusedIconUpgrade.status !== 0,
    'Expected upgrade to refuse a foreign reserved-name uninstallerIcon.ico.')
  assert.equal(versionInstalled(), '0.1.0')
  assert.equal(fs.readFileSync(reservedIcon, 'utf8'), 'user-owned icon ' + guid)
  fs.unlinkSync(reservedIcon)

  const upgradeHardlink = path.join(root, 'hardlink-upgrade.exe')
  const installedExecutable = path.join(installDir, name + '.exe')
  fs.linkSync(installedExecutable, upgradeHardlink)
  assert.equal(fs.statSync(installedExecutable).nlink, 2)
  const refusedHardlinkUpgrade = spawnSync(second, ['/S', '/currentuser'], {
    cwd: root, timeout: 180000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedHardlinkUpgrade.error) throw refusedHardlinkUpgrade.error
  assert.ok(Number.isInteger(refusedHardlinkUpgrade.status) && refusedHardlinkUpgrade.status !== 0,
    'Expected upgrade to refuse a hard-linked owned executable.')
  assert.equal(versionInstalled(), '0.1.0')
  assert.equal(fs.statSync(installedExecutable).nlink, 2)
  assert.equal(fs.existsSync(upgradeHardlink), true)
  fs.unlinkSync(upgradeHardlink)

  runInstaller(second, ['/S', '/currentuser'])
  assert.equal(versionInstalled(), '0.1.1')
  assert.equal(sha256(knownFile), lifecycleArtifacts[1].asarSha256, 'Upgraded 0.1.1 ASAR must match the tested package.')
  assert.equal(
    sha256(path.join(installDir, 'resources', 'opencode', 'opencode.exe')),
    opencodeHash,
    'Installed 0.1.1 OpenCode runtime must match the production binary.'
  )
  launchAndClose(path.join(installDir, name + '.exe'), smokeProfile)
  assert.equal(fs.readFileSync(marker, 'utf8'), guid)

  const decoyDir = path.join(root, 'uninstall-decoy')
  const decoyAsar = path.join(decoyDir, 'resources', 'app.asar')
  fs.mkdirSync(path.dirname(decoyAsar), { recursive: true })
  fs.writeFileSync(decoyAsar, 'decoy data ' + guid, { flag: 'wx' })
  const uninstall = path.join(installDir, 'Uninstall ' + name + '.exe')
  const refusedWrongTarget = spawnSync(uninstall, [
    '/S', '/currentuser', '_?=' + installDir, '/D=' + decoyDir,
  ], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedWrongTarget.error) throw refusedWrongTarget.error
  assert.ok(Number.isInteger(refusedWrongTarget.status) && refusedWrongTarget.status !== 0,
    'Expected uninstaller to refuse a /D path that differs from its registered installation.')
  assert.equal(fs.readFileSync(decoyAsar, 'utf8'), 'decoy data ' + guid)
  assert.equal(fs.existsSync(knownFile), true)
  assert.equal(registered(), true)

  const resourcesDirectory = path.join(installDir, 'resources')
  const parkedResources = path.join(installDir, 'resources-original')
  const decoyResources = path.join(decoyDir, 'resources')
  const decoyHash = sha256(decoyAsar)
  fs.renameSync(resourcesDirectory, parkedResources)
  fs.symlinkSync(decoyResources, resourcesDirectory, 'junction')
  const refusedJunctionUninstall = spawnSync(uninstall, ['/S', '/currentuser', '_?=' + installDir], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedJunctionUninstall.error) throw refusedJunctionUninstall.error
  assert.ok(Number.isInteger(refusedJunctionUninstall.status) && refusedJunctionUninstall.status !== 0,
    'Expected uninstaller to refuse a reparse-point install directory.')
  assert.equal(registered(), true)
  assert.equal(fs.existsSync(path.join(parkedResources, 'app.asar')), true)
  assert.equal(sha256(decoyAsar), decoyHash)
  fs.rmdirSync(resourcesDirectory)
  fs.renameSync(parkedResources, resourcesDirectory)

  const uninstallHardlink = path.join(root, 'hardlink-uninstall.asar')
  const asarHash = sha256(knownFile)
  fs.linkSync(knownFile, uninstallHardlink)
  assert.equal(fs.statSync(knownFile).nlink, 2)
  const refusedHardlinkUninstall = spawnSync(uninstall, ['/S', '/currentuser', '_?=' + installDir], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (refusedHardlinkUninstall.error) throw refusedHardlinkUninstall.error
  assert.ok(Number.isInteger(refusedHardlinkUninstall.status) && refusedHardlinkUninstall.status !== 0,
    'Expected uninstaller to refuse a hard-linked owned file.')
  assert.equal(fs.existsSync(knownFile), true)
  assert.equal(registered(), true)
  assert.equal(fs.statSync(knownFile).nlink, 2)
  assert.equal(sha256(uninstallHardlink), asarHash)
  fs.unlinkSync(uninstallHardlink)

  const foreign = path.join(installDir, 'unrelated-file.txt')
  fs.writeFileSync(foreign, guid, { flag: 'wx' })
  fs.writeFileSync(reservedDebugLog, 'user-owned ' + guid, { flag: 'wx' })
  fs.writeFileSync(reservedIcon, 'user-owned icon ' + guid, { flag: 'wx' })
  const normalUninstall = spawnSync(uninstall, ['/S', '/currentuser'], {
    cwd: root, timeout: 60000, windowsHide: true, windowsVerbatimArguments: true,
  })
  if (normalUninstall.error) throw normalUninstall.error
  assert.equal(normalUninstall.status, 0, 'Expected the registered uninstaller to exit successfully.')
  const uninstallDeadline = Date.now() + 30000
  while (Date.now() < uninstallDeadline && (registered() || fs.existsSync(knownFile) || fs.existsSync(uninstall))) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(fs.existsSync(knownFile), false)
  assert.equal(registered(), false)
  assert.equal(fs.existsSync(uninstall), false, 'Expected normal NSIS uninstall to remove its installed executable.')
  assert.equal(fs.readFileSync(marker, 'utf8'), guid)
  const retainedDatabase = new DatabaseSync(path.join(userData, 'forge.db'), { readOnly: true })
  try {
    assert.equal(retainedDatabase.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  } finally {
    retainedDatabase.close()
  }
  assert.equal(fs.readFileSync(foreign, 'utf8'), guid)
  assert.equal(fs.readFileSync(reservedDebugLog, 'utf8'), 'user-owned ' + guid)
  assert.equal(fs.readFileSync(reservedIcon, 'utf8'), 'user-owned icon ' + guid)
  const verified = ['occupied target refused', '0.1.0 installed',
    'nonexistent and existing-empty destinations accepted',
    'unreadable destinations and registered subtrees refused',
    'foreign debug.log and uninstallerIcon.ico rejected during upgrade', '0.1.1 upgraded',
    'both renderers loaded', 'both versions exited normally', 'SQLite PRAGMA quick_check',
    'wrong-target uninstaller refused', 'junction refused', 'hardlinks refused for upgrade and uninstall',
    'registration removed', 'active app profile and unrelated files retained after uninstall']
  const passedEvidence = {
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: projectDir, encoding: 'utf8' }).trim(),
    lifecycleResult: 'passed',
    cleanupStatus: 'pending',
    installers: lifecycleArtifacts.map(({ version, setupSha256, asarSha256, opencodeSha256, defaultCandidateAsarSha256 }) => ({
      version, setupSha256, asarSha256, opencodeSha256, defaultCandidateAsarSha256,
    })),
    verified,
  }
  const releaseRoot = path.join(projectDir, 'release')
  const evidenceDirectory = path.join(releaseRoot, 'lifecycle-evidence')
  const releaseStats = fs.lstatSync(releaseRoot)
  assert.ok(releaseStats.isDirectory() && !releaseStats.isSymbolicLink(),
    'Lifecycle evidence must be written under the real release output directory.')
  const realProject = fs.realpathSync(projectDir)
  const realReleaseRoot = fs.realpathSync(releaseRoot)
  const releaseRelative = path.relative(realProject, realReleaseRoot)
  assert.ok(releaseRelative && !releaseRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(releaseRelative),
    'Refusing to write lifecycle evidence outside the project release directory.')
  fs.mkdirSync(evidenceDirectory, { recursive: true })
  assert.ok(fs.lstatSync(evidenceDirectory).isDirectory() && !fs.lstatSync(evidenceDirectory).isSymbolicLink(),
    'Lifecycle evidence directory must not be a symlink.')
  const realEvidenceDirectory = fs.realpathSync(evidenceDirectory)
  const evidenceRelative = path.relative(realProject, realEvidenceDirectory)
  assert.ok(evidenceRelative && !evidenceRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(evidenceRelative),
    'Refusing to write lifecycle evidence outside the project release directory.')
  const evidencePath = path.join(evidenceDirectory, `windows-lifecycle-${Date.now()}-${guid.slice(0, 8)}.json`)
  fs.writeFileSync(evidencePath, JSON.stringify(passedEvidence, null, 2), { flag: 'wx' })
  if (process.env.FORGE_KEEP_LIFECYCLE_ARTIFACTS === '1') {
    passedEvidence.cleanupStatus = 'retained-for-review'
    console.log('Lifecycle artifacts retained for review:', root)
  } else {
    try {
      removeGeneratedLifecycleRoot(root, os.tmpdir())
      passedEvidence.cleanupStatus = 'passed'
    } catch (error) {
      passedEvidence.cleanupStatus = 'failed'
      passedEvidence.cleanupErrorCode = error && typeof error === 'object' && 'code' in error ? error.code : 'unknown'
      fs.writeFileSync(evidencePath, JSON.stringify(passedEvidence, null, 2))
      throw error
    }
    console.log('Lifecycle temp artifacts removed after saving sanitized proof.')
  }
  fs.writeFileSync(evidencePath, JSON.stringify(passedEvidence, null, 2))
  console.log('Lifecycle proof:', path.relative(projectDir, evidencePath))
  console.log('Verified fresh install, packaged launch and graceful exit on both versions, user-data retention and scoped uninstall.')
}

module.exports = { launchAndClose }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
