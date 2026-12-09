import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { removeGeneratedLifecycleRoot } = require('../../packaging/lifecycle-temp.cjs') as {
  removeGeneratedLifecycleRoot: (rootPath: string, tempParent: string) => void
}
const fixtureRoots: string[] = []

async function fixtureRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  fixtureRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(fixtureRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

describe('removeGeneratedLifecycleRoot', () => {
  it('removes only a direct generated forge-installer root', async () => {
    const parent = await fixtureRoot('forge-lifecycle-cleanup-test-')
    const root = await fs.mkdtemp(path.join(parent, 'forge-installer-'))
    await fs.writeFile(path.join(root, 'generated.bin'), 'fixture')

    removeGeneratedLifecycleRoot(root, parent)

    await expect(fs.access(root)).rejects.toThrow()
    await expect(fs.readdir(parent)).resolves.toEqual([])
  })

  it('refuses a generated-looking root outside the supplied temp parent', async () => {
    const parent = await fixtureRoot('forge-lifecycle-parent-test-')
    const outsideParent = await fixtureRoot('forge-lifecycle-outside-test-')
    const root = await fs.mkdtemp(path.join(outsideParent, 'forge-installer-'))
    const sentinel = path.join(root, 'keep.txt')
    await fs.writeFile(sentinel, 'sentinel')

    expect(() => removeGeneratedLifecycleRoot(root, parent)).toThrow(/outside the unique/)
    await expect(fs.readFile(sentinel, 'utf8')).resolves.toBe('sentinel')
  })

  it('refuses a reparse point inside an otherwise valid generated root', async ({ skip }) => {
    const parent = await fixtureRoot('forge-lifecycle-link-test-')
    const root = await fs.mkdtemp(path.join(parent, 'forge-installer-'))
    const target = await fixtureRoot('forge-lifecycle-link-target-')
    try {
      await fs.symlink(target, path.join(root, 'linked'), 'junction')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') {
        skip() // Windows may deny junction creation under a restricted test account.
        return
      }
      throw error
    }

    expect(() => removeGeneratedLifecycleRoot(root, parent)).toThrow(/reparse point/)
    await expect(fs.stat(target)).resolves.toBeDefined()
  })
})
