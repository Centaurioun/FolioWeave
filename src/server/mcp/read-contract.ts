import { z } from 'zod';
import {
  PROJECT_NAME_MAX_LENGTH,
  PUBLICATION_TITLE_MAX_LENGTH,
} from '../../../packages/contracts/src/index.ts';

export const READ_SCHEMA_VERSION = '1.0.0' as const;
export const READ_MAX_BYTES = 32_768;
export const READ_MAX_PROJECTS = 100;
// Bound identity validation and membership checks independently of result size.
export const READ_MAX_GRANTS = 1024;
export const ReadId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const ProjectNameLabel = z.string().min(1).max(PROJECT_NAME_MAX_LENGTH);
const PublicationTitleLabel = z.string().min(1).max(PUBLICATION_TITLE_MAX_LENGTH);
const Version = z.string().min(1).max(128);
export const ReadKind = z.enum(['system_status', 'list_projects', 'get_project_overview', 'get_job_status']);
export type ReadKind = z.infer<typeof ReadKind>;
export const McpCapabilityScope = z.enum([
  'core_read',
  'manuscripts_read',
  'publication_design_read',
  'issue_planning_read',
  'editorial_diagnostics_read',
  'agent_proposals_read',
  'style_history_read',
  'issue_workflow_read',
  'production_read',
  'composition_read',
  'image_planning_read',
  'inbox_read',
  'proposal_write',
]);
export type McpCapabilityScope = z.infer<typeof McpCapabilityScope>;
export const ALL_READ_SCOPES: readonly McpCapabilityScope[] = Object.freeze([
  'core_read',
  'manuscripts_read',
  'publication_design_read',
  'issue_planning_read',
  'editorial_diagnostics_read',
  'agent_proposals_read',
  'style_history_read',
  'issue_workflow_read',
  'production_read',
  'composition_read',
  'image_planning_read',
  'inbox_read',
]);
export const ALL_PROPOSAL_SCOPES: readonly McpCapabilityScope[] = Object.freeze([
  ...ALL_READ_SCOPES,
  'proposal_write',
]);
export const PROPOSAL_WRITE_TOOLS: ReadonlySet<string> = new Set([
  // src/server/mcp/agent-proposals.ts (4)
  'propose_profile_template',
  'propose_reference_era',
  'propose_project',
  'propose_issue',
  // src/server/mcp/production-runs.ts (5)
  'start_imported_issue',
  'start_issue_run',
  'adjust_issue_run',
  'run_controlled_issue',
  'advance_issue_run',
  // src/server/mcp/production-drafts.ts (4)
  'propose_revision_reuse',
  'propose_ordered_bindings',
  'propose_styled_issue',
  'propose_issue_images',
  // src/server/mcp/composition.ts (4)
  'propose_continuation_draft',
  'propose_issue_revision',
  'propose_story_bindings',
  'propose_idml_composition',
  // src/server/mcp/image-planning.ts (1)
  'propose_image_plan',
  // src/server/mcp/inbox.ts (3)
  'propose_inbox_import',
  'prepare_inbox_template',
  'export_retouch_copy',
  // src/server/mcp/publication-design.ts (2)
  'export_publication_profile',
  'import_publication_profile',
  // src/server/mcp/neon106/native-stage-tools.ts (3)
  'package_native_draft',
  'reconcile_failed_native_draft',
  'advance_native_stage',
]);
export const ReadRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('system_status') }).strict(),
  z.object({ kind: z.literal('list_projects') }).strict(),
  z.object({ kind: z.literal('get_project_overview'), projectId: ReadId }).strict(),
  z.object({ kind: z.literal('get_job_status'), jobId: ReadId }).strict(),
]);
export type ReadRequest = z.infer<typeof ReadRequestSchema>;

export const ReadBindingSchema = z.object({
  workspaceId: ReadId, serviceId: ReadId, runtimeVersion: Version,
  schemaVersion: z.literal(READ_SCHEMA_VERSION), authorityGeneration: Version.nullable(),
}).strict();
export type ReadBinding = z.infer<typeof ReadBindingSchema>;
// Zod's array max check still visits elements. Reject oversized arrays before
// passing them to the element parser.
function boundedGrants<T extends z.ZodTypeAny>(entry: T, max: number) {
  return z.custom<unknown[]>(value => Array.isArray(value) && value.length <= max)
    .pipe(z.array(entry).max(max));
}
export const ReadIdentitySchema = z.object({
  binding: ReadBindingSchema, actorId: ReadId,
  capabilities: boundedGrants(ReadKind, ReadKind.options.length),
  projectIds: boundedGrants(ReadId, READ_MAX_GRANTS), jobIds: boundedGrants(ReadId, READ_MAX_GRANTS),
  scopes: boundedGrants(McpCapabilityScope, McpCapabilityScope.options.length).optional(),
}).strict();
export type ReadIdentity = z.infer<typeof ReadIdentitySchema>;

export const ProjectProjectionSchema = z.object({
  projectId: ReadId, name: ProjectNameLabel, publicationTitle: PublicationTitleLabel, createdAt: z.string().min(1).max(64),
  isSampleData: z.boolean(), fileCount: z.number().int().nonnegative(),
  issuePlanCount: z.number().int().nonnegative(),
}).strict();
export type ProjectProjection = z.infer<typeof ProjectProjectionSchema>;
export const JobState = z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN_AFTER_DISPATCH']);
export const JobProjectionSchema = z.object({
  jobId: ReadId, projectId: ReadId, ownerActorId: ReadId, state: JobState,
}).strict();
export type JobProjection = z.infer<typeof JobProjectionSchema>;

// Only a trusted host may supply these interfaces. The MCP tool arguments never carry identity.
export interface TrustedReadChannel { resolveIdentity(): Promise<ReadIdentity | null> }
export interface ReadSnapshot {
  binding: ReadBinding; actorId: string; revision: string;
  projects: readonly ProjectProjection[]; jobs: readonly JobProjection[];
}
// Sources doing asynchronous work should cooperate with cancellation. A signal
// cannot forcibly stop an implementation that ignores it.
export interface ReadSnapshotSource { read(identity: ReadIdentity, request: ReadRequest, signal?: AbortSignal): Promise<ReadSnapshot | null> }

export const ReadErrorCode = z.enum([
  'INVALID_INPUT', 'UNAUTHENTICATED', 'FORBIDDEN', 'IDENTITY_MISMATCH', 'UNAVAILABLE',
  'NOT_FOUND', 'RESULT_TOO_LARGE', 'INVALID_PROJECTION',
]);
export type ReadErrorCode = z.infer<typeof ReadErrorCode>;
const Base = { schemaVersion: z.literal(READ_SCHEMA_VERSION), observedAt: z.string().datetime() };
const Success = { ...Base, status: z.literal('OK'), workspaceId: ReadId, revision: Version };
export const ReadSuccessSchema = z.discriminatedUnion('kind', [
  z.object({ ...Success, kind: z.literal('system_status'), data: z.object({ readOnly: z.literal(true) }).strict() }).strict(),
  z.object({ ...Success, kind: z.literal('list_projects'), data: z.array(ProjectProjectionSchema).max(READ_MAX_PROJECTS) }).strict(),
  z.object({ ...Success, kind: z.literal('get_project_overview'), data: ProjectProjectionSchema }).strict(),
  z.object({ ...Success, kind: z.literal('get_job_status'), data: z.object({ jobId: ReadId, state: JobState }).strict() }).strict(),
]);
export const ReadFailureSchema = z.object({
  ...Base, status: z.literal('ERROR'), error: z.object({ code: ReadErrorCode, retryable: z.boolean() }).strict(),
}).strict();
export const ReadResultSchema = z.union([ReadSuccessSchema, ReadFailureSchema]);
export type ReadResult = z.infer<typeof ReadResultSchema>;
export interface ReadQueryClient { query(request: unknown, signal?: AbortSignal): Promise<ReadResult> }
