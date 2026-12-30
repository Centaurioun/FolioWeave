import { z } from 'zod';
import { CompositionJobMetadataSchema } from './issue-composition.ts';

// ---------------------------------------------------------------------------
// 6.1 DURABLE LOCAL JOB AND ARTIFACT RECORDS (G0-STATE)
// ---------------------------------------------------------------------------

export const NativeJobStateSchema = z.enum([
  'queued', 'running', 'succeeded', 'failed', 'unknown-outcome', 'reconciliation-required',
]);
export type NativeJobState = z.infer<typeof NativeJobStateSchema>;

export const NativeHostChannelSessionSchema = z.object({
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
  requestId: z.string().min(1).max(128),
  credentialDigest: z.string().regex(/^[a-f0-9]{64}$/),
  nonceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetScopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  activationScopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expectedHostVersion: z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/),
  expectedUxpVersion: z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/),
  pluginSha256: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(['pairing-active', 'request-dispatched', 'response-received', 'revoked', 'expired', 'refused', 'unknown-outcome', 'reconciliation-required']),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  responseDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().superRefine((session, ctx) => {
  if (Date.parse(session.expiresAt) <= Date.parse(session.issuedAt)) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Channel session expiry must follow issue time.' });
  }
  if (Date.parse(session.expiresAt) - Date.parse(session.issuedAt) > 60_000) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Channel session lifetime exceeds the one-minute bound.' });
  }
});
export type NativeHostChannelSession = z.infer<typeof NativeHostChannelSessionSchema>;

const LineageIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const LineageSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const LineagePathSchema = z.string().min(1).max(4096).refine((value) => value.startsWith('/') && !value.includes('\0'), 'Path must be an absolute local path.');
const LineageFileIdentitySchema = z.object({
  device: z.number().int().safe().nonnegative(),
  inode: z.number().int().safe().positive(),
  linkCount: z.literal(1),
}).strict();

/** Exact scope approved for a future IDML import / new INDD derivative operation. */
export const IdmlInddLineageScopeSchema = z.object({
  projectId: LineageIdSchema,
  sourceArtifactId: LineageIdSchema,
  sourceSha256: LineageSha256Schema,
  sourceSizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  sourcePath: LineagePathSchema,
  sourceDevice: z.number().int().safe().nonnegative(),
  sourceInode: z.number().int().safe().positive(),
  derivativeArtifactId: LineageIdSchema,
  derivativeSha256: LineageSha256Schema,
  derivativeSizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  materializationId: z.string().regex(/^mat_[a-f0-9-]{36}$/),
  materializedPath: LineagePathSchema,
  materializedDevice: z.number().int().safe().nonnegative(),
  materializedInode: z.number().int().safe().positive(),
  issuePlanId: LineageIdSchema,
  issuePlanVersion: z.number().int().positive().max(1_000_000),
  issuePlanDigest: LineageSha256Schema,
  operationDigest: LineageSha256Schema,
  outputArtifactId: LineageIdSchema,
  outputRoot: LineagePathSchema,
  outputPath: LineagePathSchema,
}).strict();
export type IdmlInddLineageScope = z.infer<typeof IdmlInddLineageScopeSchema>;

export const IdmlInddLineageFileSnapshotSchema = z.object({
  path: LineagePathSchema,
  sha256: LineageSha256Schema,
  sizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  device: LineageFileIdentitySchema.shape.device,
  inode: LineageFileIdentitySchema.shape.inode,
  linkCount: z.literal(1),
  capturedAt: z.string().datetime(),
}).strict();

export const IdmlInddLineageApprovalScopeSchema = z.object({
  projectId: LineageIdSchema,
  documentId: LineageIdSchema,
  sourceSha256: LineageSha256Schema,
  documentFingerprint: z.string().min(1).max(512),
  operationDigest: LineageSha256Schema,
  planId: LineageIdSchema,
  planVersion: z.number().int().positive().max(1_000_000),
  capabilities: z.array(z.string().min(1).max(128)).min(1).max(64)
    .refine((values) => new Set(values).size === values.length),
  idmlInddLineageScopeDigest: LineageSha256Schema,
}).strict();
export type IdmlInddLineageApprovalScope = z.infer<typeof IdmlInddLineageApprovalScopeSchema>;

export const IdmlInddLineageRecordSchema = z.object({
  schemaVersion: z.literal(1),
  classification: z.literal('idml-to-indd-lineage-host-reported-untrusted-v1'),
  jobId: LineageIdSchema,
  scope: IdmlInddLineageScopeSchema,
  approval: z.object({
    approvalId: LineageIdSchema,
    actorId: LineageIdSchema,
    scope: IdmlInddLineageApprovalScopeSchema,
    approvalScopeDigest: LineageSha256Schema,
    scopeDigest: LineageSha256Schema,
    approvedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    consumedAt: z.string().datetime(),
  }).strict(),
  startedAt: z.string().datetime(),
  hostObservation: z.object({
    classification: z.literal('host-reported-untrusted'),
    host: z.literal('InDesign'),
    hostVersion: z.string().min(1).max(64),
    hostDocumentId: z.union([LineageIdSchema, z.number().int().safe().positive()]),
    openedPath: LineagePathSchema,
    openedAt: z.string().datetime(),
    savedAsPath: LineagePathSchema,
    saveObservedAt: z.string().datetime(),
  }).strict(),
  integrity: z.object({
    sourceBefore: IdmlInddLineageFileSnapshotSchema,
    sourceAfter: IdmlInddLineageFileSnapshotSchema,
    materializedIdmlBefore: IdmlInddLineageFileSnapshotSchema,
    materializedIdmlAfter: IdmlInddLineageFileSnapshotSchema,
    outputBefore: z.object({ path: LineagePathSchema, exists: z.boolean(), capturedAt: z.string().datetime() }).strict(),
    outputAfter: IdmlInddLineageFileSnapshotSchema,
  }).strict(),
  output: z.object({
    artifactId: LineageIdSchema,
    path: LineagePathSchema,
    format: z.literal('indd'),
    sha256: LineageSha256Schema,
    sizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  }).strict(),
}).strict();
export type IdmlInddLineageRecord = z.infer<typeof IdmlInddLineageRecordSchema>;

export const NativeJobRecordSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(['inspect', 'mutate', 'compose-idml']),
  documentId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  issuePlanId: z.string().min(1).max(128),
  issuePlanVersion: z.number().int().positive(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  approvalId: z.string().min(1).max(128).optional(),
  compositionMetadata: z.lazy(() => CompositionJobMetadataSchema).optional(),
  idmlInddLineage: IdmlInddLineageRecordSchema.optional(),
  hostChannelSession: NativeHostChannelSessionSchema.optional(),
  workerSession: z.object({
    workerKind: z.literal('synthetic-readiness'),
    sessionId: z.string().regex(/^[a-f0-9]{32,128}$/),
    childPid: z.number().int().positive().optional(),
    requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
    nonceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    phase: z.enum(['starting', 'ready', 'dispatched', 'cancellation-requested', 'termination-acknowledged', 'worker-exited', 'worker-exited-unexpectedly', 'response-received', 'unknown-outcome', 'reconciliation-required']),
    deadlineAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    hostContacted: z.literal(false),
    terminationAcknowledged: z.boolean().optional(),
    exitCode: z.number().int().optional(),
    exitSignal: z.string().regex(/^SIG[A-Z]+$/).max(16).optional(),
    responseDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict().optional(),
  state: NativeJobStateSchema,
  jobVersion: z.number().int().positive(),
  resultArtifactIds: z.array(z.string().min(1).max(128)).max(128).optional(),
  failureCode: z.string().min(1).max(128).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();
export type NativeJobRecord = z.infer<typeof NativeJobRecordSchema>;

export const NativeJobEventSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  eventType: z.enum(['job-created', 'job-transitioned', 'job-recovered', 'worker-lifecycle', 'host-channel-session', 'idml-indd-lineage']),
  jobId: z.string().min(1).max(128),
  jobVersion: z.number().int().positive(),
  state: NativeJobStateSchema,
  occurredAt: z.string().datetime(),
  previousDigest: z.string().regex(/^[a-f0-9]{64}$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type NativeJobEvent = z.infer<typeof NativeJobEventSchema>;

export const NativeArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.string().min(1).max(128),
  kind: z.enum(['source', 'derivative', 'proof', 'report']),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  projectId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128).optional(),
  jobId: z.string().min(1).max(128).optional(),
  validationStatus: z.enum(['unverified', 'structural', 'native-app-verified']),
  // `pending` is a durable cleanup tombstone. Older manifests without this field
  // remain valid and are treated as active by the artifact store.
  cleanupState: z.enum(['active', 'pending']).optional(),
  cleanupEligible: z.boolean().default(false),
  // Optional storage layout marker. Older manifests without this field remain valid
  // and resolve to legacy `objects/<kind>/<artifactId>.blob` paths.
  storageLayout: z.enum(['legacy-uuid', 'content-addressed-sha256']).optional(),
  materializations: z.array(z.object({
    materializationId: z.string().regex(/^mat_[a-f0-9-]{36}$/),
    projectId: z.string().min(1).max(128),
    sourceArtifactId: z.string().min(1).max(128),
    derivativeArtifactId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(128),
    fileName: z.string().regex(/^[a-f0-9-]{36}\.idml$/),
    format: z.literal('idml'),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    device: z.number().int().nonnegative(),
    inode: z.number().int().nonnegative(),
    linkCount: z.literal(1),
    createdAt: z.string().datetime(),
    state: z.enum(['ready', 'worker-held', 'retained', 'reconciliation-required', 'removed']),
    cleanupEligible: z.literal(false),
  }).strict()).max(128).optional(),
}).strict();
export type NativeArtifactMetadata = z.infer<typeof NativeArtifactMetadataSchema>;

const NATIVE_JOB_TRANSITIONS: Readonly<Record<NativeJobState, readonly NativeJobState[]>> = {
  queued: ['running', 'failed', 'unknown-outcome'],
  running: ['succeeded', 'failed', 'unknown-outcome', 'reconciliation-required'],
  succeeded: [],
  failed: [],
  'unknown-outcome': ['reconciliation-required', 'succeeded', 'failed'],
  'reconciliation-required': ['succeeded', 'failed'],
};

export function isAllowedNativeJobTransition(from: NativeJobState, to: NativeJobState): boolean {
  return NATIVE_JOB_TRANSITIONS[from]?.includes(to) ?? false;
}
