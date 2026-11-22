import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile) as (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; windowsHide: boolean }
) => Promise<{ stdout: string; stderr: string }>

export async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  return result.stdout
}

export interface GitFixture {
  root: string
  git(...args: string[]): Promise<string>
  writeFile(relativePath: string, contents: string): void
  commit(message: string): Promise<string>
}

export async function createGitFixture(root: string): Promise<GitFixture> {
  fs.mkdirSync(root, { recursive: true })
  await runGit(root, 'init', '--quiet')
  await runGit(root, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await runGit(root, 'config', 'user.name', 'Forge Worktree Test')
  await runGit(root, 'config', 'user.email', 'forge-worktree-test@example.invalid')
  await runGit(root, 'config', 'commit.gpgsign', 'false')

  const fixture: GitFixture = {
    root,
    git: (...args: string[]) => runGit(root, ...args),
    writeFile: (relativePath: string, contents: string) => {
      const target = path.join(root, relativePath)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, contents, 'utf-8')
    },
    commit: async (message: string) => {
      await runGit(root, 'add', '-A')
      await runGit(root, 'commit', '--quiet', '-m', message)
      return (await runGit(root, 'rev-parse', 'HEAD')).trim()
    },
  }

  fixture.writeFile('README.md', 'initial\n')
  await fixture.commit('initial commit')
  return fixture
}

export async function removeDirectoryWithRetry(target: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }
}
