import path from 'node:path'
import type { Project } from '../../src/shared/domain'
import { ForgeErrorImpl } from '../../src/shared/errors'
import type { Repositories } from '../persistence/repositories'
import { readOriginRemote, readRepositoryHead, resolveRepositoryRoot, samePath } from './git-repository'

export interface TrustedProject {
  project: Project
  /** Canonical, re-validated repository root. Main-process only; never sent to the renderer by this service. */
  root: string
}

/**
 * Registers and resolves projects. A project path only ever comes from main
 * (the native folder picker); the renderer names projects by id. Every
 * resolution re-validates the stored path: it must still be the same real
 * directory and still be the root of a git work tree.
 */
export class ProjectRegistry {
  constructor(private readonly repositories: Pick<Repositories, 'projects'>) {}

  list(): Project[] {
    return this.repositories.projects.list()
  }

  /** Main-process only: `candidate` must come from a trusted source (native dialog). */
  async registerPath(candidate: string): Promise<Project> {
    const root = await resolveRepositoryRoot(candidate)
    let defaultBranch: string | null = null
    try {
      defaultBranch = (await readRepositoryHead(root)).branch
    } catch {
      defaultBranch = null // an empty repository can be registered; planning will refuse until it has a commit
    }
    const repoRemote = await readOriginRemote(root)
    const project = this.repositories.projects.upsert({
      name: path.basename(root) || root,
      path: root,
      repoRemote,
      defaultBranch,
    })
    return project
  }

  async resolveTrusted(projectId: string): Promise<TrustedProject> {
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 512) {
      throw new ForgeErrorImpl('INVALID_ARGUMENT', 'A projectId is required.')
    }
    const project = this.repositories.projects.getById(projectId)
    if (!project) throw new ForgeErrorImpl('NOT_FOUND', 'Project does not exist.', { projectId })
    const root = await resolveRepositoryRoot(project.path)
    // A stored path that now resolves elsewhere (a swapped junction/symlink) is refused.
    if (!samePath(root, project.path)) {
      throw new ForgeErrorImpl('PERMISSION_DENIED', 'Project path no longer resolves to the registered directory.', {
        projectId,
      })
    }
    return { project, root }
  }
}
