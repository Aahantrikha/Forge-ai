import fs from 'node:fs'
import path from 'node:path'
import type { Artifact, ArtifactKind } from '../../src/shared/domain'
import type { Repositories } from '../persistence/repositories'
import { sha256Hex } from './diff-facts'

/**
 * Writes verification / integration artifacts to a Forge-owned directory and
 * registers them (checksum + size) in the artifacts table.
 */
export class VerificationArtifactStore {
  constructor(
    private readonly repositories: Pick<Repositories, 'artifacts'>,
    private readonly directory: string
  ) {
    fs.mkdirSync(directory, { recursive: true })
  }

  write(input: { workflowId: string; taskId?: string | null; kind: ArtifactKind; name: string; content: Buffer | string }): Artifact {
    const safeName = input.name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 120) || 'artifact'
    const filePath = path.join(this.directory, `${globalThis.crypto.randomUUID()}-${safeName}`)
    const data = typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : input.content
    fs.writeFileSync(filePath, data)
    return this.repositories.artifacts.create({
      workflowId: input.workflowId,
      taskId: input.taskId ?? null,
      kind: input.kind,
      name: safeName,
      filePath,
      checksum: sha256Hex(data),
      sizeBytes: data.length,
    })
  }
}
