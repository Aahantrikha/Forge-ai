import { z } from 'zod'
import { ProjectIdSchema } from './ids'

/**
 * Single source of truth for the defensive ceilings in the context contract.
 * The main-process planning config reuses these values, so renderer-facing
 * validation and main-process collection cannot drift apart.
 */
export const PROJECT_CONTEXT_SCHEMA_LIMITS = Object.freeze({
  maxManifestFiles: 5_000,
  maxExcerptFiles: 100,
  maxExcerptBytes: 262_144,
  maxTotalBytes: 1_048_576,
  maxDepth: 20,
  maxRelativePathLength: 4_096,
  maxReasonLength: 200,
  maxProjectNameLength: 500,
  maxRepoRemoteLength: 2_048,
  maxDefaultBranchLength: 500,
  maxInaccessiblePaths: 5_000,
} as const)

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

/**
 * All paths in a ProjectContext are repo-relative. The builder never emits the
 * absolute project root because it is main-process-local and not useful to a
 * future planner.
 */
function isProjectRelative(value: string, allowEmpty: boolean): boolean {
  if (value.length === 0) return allowEmpty
  if (value.startsWith('/') || value.startsWith('\\')) return false
  if (/^[A-Za-z]:[\\/]/.test(value)) return false
  return !value.split(/[\\/]/).includes('..')
}

const RelativePathSchema = z
  .string()
  .min(1)
  .max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxRelativePathLength)
  .refine((value) => isProjectRelative(value, false), {
    message: 'Path must be project-relative and contain no traversal segments.',
  })

const RelativeDirectorySchema = z
  .string()
  .max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxRelativePathLength)
  .refine((value) => isProjectRelative(value, true), {
    message: 'Directory must be project-relative or empty.',
  })

const BoundedContentSchema = z.string().refine(
  (value) => utf8ByteLength(value) <= PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptBytes,
  { message: 'Excerpt content exceeds the maximum byte limit.' }
)

export const ProjectContextFileSchema = z
  .object({
    path: RelativePathSchema,
    extension: z.string().max(32),
    sizeBytes: z.number().int().nonnegative().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxTotalBytes),
    depth: z.number().int().positive().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxDepth),
    directory: RelativeDirectorySchema,
    selectedForExcerpt: z.boolean(),
  })
  .strict()

export const ProjectContextExcerptSchema = z
  .object({
    path: RelativePathSchema,
    reason: z.string().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxReasonLength),
    content: BoundedContentSchema,
    bytes: z.number().int().nonnegative().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptBytes),
    truncated: z.boolean(),
    /** Contract-level trust boundary: this content is untrusted collected file data. */
    untrusted: z.literal(true),
  })
  .strict()
  .refine((excerpt) => excerpt.bytes === utf8ByteLength(excerpt.content), {
    message: 'Excerpt byte count does not match its content.',
  })

export const ProjectContextDiagnosticsSchema = z
  .object({
    gitignoreLoaded: z.boolean(),
    gitignoreInvalid: z.boolean(),
    gitignoreTruncated: z.boolean(),
    ignoredByGitignore: z.number().int().nonnegative(),
    excludedByName: z.number().int().nonnegative(),
    excludedAsBinary: z.number().int().nonnegative(),
    excludedAsSecret: z.number().int().nonnegative(),
    excludedAsLarge: z.number().int().nonnegative(),
    symlinksSkipped: z.number().int().nonnegative(),
    inaccessiblePaths: z.array(RelativePathSchema).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxInaccessiblePaths),
    traversalTruncated: z.boolean(),
    depthLimited: z.boolean(),
  })
  .strict()

export const ProjectContextBoundsSchema = z
  .object({
    maxDepth: z.number().int().positive().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxDepth),
    maxFiles: z.number().int().positive().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxManifestFiles),
    maxExcerptFiles: z.number().int().positive().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptFiles),
    maxExcerptBytes: z.number().int().positive().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptBytes),
    maxTotalBytes: z.number().int().positive().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxTotalBytes),
    usedBytes: z.number().int().nonnegative().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxTotalBytes),
    totalTruncated: z.boolean(),
  })
  .strict()
  .refine((bounds) => bounds.usedBytes <= bounds.maxTotalBytes, {
    message: 'Used context bytes exceed the configured total limit.',
  })
  .refine((bounds) => bounds.maxExcerptFiles <= bounds.maxFiles, {
    message: 'Excerpt file limit exceeds the manifest file limit.',
  })

export const ProjectContextSchema = z
  .object({
    projectId: ProjectIdSchema,
    projectName: z.string().min(1).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxProjectNameLength),
    repoRemote: z.string().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxRepoRemoteLength).nullable(),
    defaultBranch: z.string().max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxDefaultBranchLength).nullable(),
    root: z.literal('.'),
    manifest: z.array(ProjectContextFileSchema).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxManifestFiles),
    excerpts: z.array(ProjectContextExcerptSchema).max(PROJECT_CONTEXT_SCHEMA_LIMITS.maxExcerptFiles),
    diagnostics: ProjectContextDiagnosticsSchema,
    bounds: ProjectContextBoundsSchema,
  })
  .strict()
  .refine((context) => context.manifest.length <= context.bounds.maxFiles, {
    message: 'Manifest exceeds the configured file limit.',
  })
  .refine((context) => context.excerpts.length <= context.bounds.maxExcerptFiles, {
    message: 'Excerpts exceed the configured excerpt limit.',
  })
  .refine(
    (context) => context.excerpts.reduce((total, excerpt) => total + excerpt.bytes, 0) === context.bounds.usedBytes,
    { message: 'Used context bytes do not match the excerpt totals.' }
  )

export type ProjectContextFile = z.infer<typeof ProjectContextFileSchema>
export type ProjectContextExcerpt = z.infer<typeof ProjectContextExcerptSchema>
export type ProjectContextDiagnostics = z.infer<typeof ProjectContextDiagnosticsSchema>
export type ProjectContextBounds = z.infer<typeof ProjectContextBoundsSchema>
export type ProjectContext = z.infer<typeof ProjectContextSchema>
