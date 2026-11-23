import { PlanArtifactSchema, type PlanArtifact } from '../../src/shared/domain'
import { validateTaskDependencies, type DependencyValidationResult } from './dependency-resolver'

export interface ValidatedPlan extends DependencyValidationResult {
  plan: PlanArtifact
}

/** Validates planner output before any task, artifact, or dispatch is created. */
export function validatePlanArtifact(input: unknown): ValidatedPlan {
  const plan = PlanArtifactSchema.parse(input)
  const result = validateTaskDependencies(
    plan.tasks.map((task) => ({
      id: task.id,
      workflowId: plan.workflowId,
      dependencies: task.dependencies,
    })),
    plan.workflowId
  )
  return { plan, ...result }
}
