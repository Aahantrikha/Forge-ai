import path from 'node:path'
import { ForgeDatabase } from './persistence/database'
import { createRepositories, type Repositories } from './persistence/repositories'
import { TypedEventBus } from './coordination/event-bus'
import { PlanArtifactService } from './orchestration/plan-artifact-service'
import { PlanMaterializationService } from './orchestration/plan-materialization-service'
import { StructuredLogger } from './observability/logger'

export interface ForgeContext {
  database: ForgeDatabase
  repositories: Repositories
  events: TypedEventBus
  planArtifacts: PlanArtifactService
  planMaterializer: PlanMaterializationService
  logger: StructuredLogger
}

export function createForgeContext(userDataPath: string): ForgeContext {
  const database = new ForgeDatabase(path.join(userDataPath, 'forge.db'))
  const repositories = createRepositories(database)
  const events = new TypedEventBus(repositories.events)
  const planArtifacts = new PlanArtifactService({
    database,
    repositories,
    events,
    artifactDirectory: path.join(userDataPath, 'artifacts', 'plans'),
  })
  const planMaterializer = new PlanMaterializationService({
    database,
    repositories,
    events,
    planArtifacts,
  })
  const logger = new StructuredLogger(path.join(userDataPath, 'forge.log'))
  logger.info('forge:context:created', { database: database.filePath })
  return { database, repositories, events, planArtifacts, planMaterializer, logger }
}

export function disposeForgeContext(context: ForgeContext): void {
  context.logger.info('forge:context:disposed')
  context.database.close()
}
