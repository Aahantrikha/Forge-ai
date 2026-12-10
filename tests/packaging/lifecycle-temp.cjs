const fs = require('node:fs')
const path = require('node:path')

function assertNoReparsePoints(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    const stats = fs.lstatSync(entryPath)
    if (entry.isSymbolicLink() || stats.isSymbolicLink()) {
      throw new Error(`Refusing lifecycle cleanup with a reparse point: ${entryPath}`)
    }
    if (stats.isDirectory()) assertNoReparsePoints(entryPath)
  }
}

/**
 * Remove only a unique lifecycle root created directly under its temp parent.
 * Call only after the complete test passed, all app processes exited, and the
 * sanitized proof was saved elsewhere. Failed runs intentionally retain data.
 */
function removeGeneratedLifecycleRoot(rootPath, tempParent) {
  const realParent = fs.realpathSync(tempParent)
  const realRoot = fs.realpathSync(rootPath)
  const rootStat = fs.lstatSync(rootPath)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Refusing lifecycle cleanup unless the generated root is a real directory.')
  }
  if (path.dirname(realRoot) !== realParent || !/^forge-installer-[A-Za-z0-9_-]{6,}$/.test(path.basename(realRoot))) {
    throw new Error('Refusing lifecycle cleanup outside the unique forge-installer temp root.')
  }
  assertNoReparsePoints(realRoot)
  fs.rmSync(realRoot, { recursive: true, force: false })
  if (fs.existsSync(realRoot)) throw new Error('Lifecycle temp cleanup did not remove the generated root.')
}

module.exports = { removeGeneratedLifecycleRoot }
