import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import { IdmlStoryRecordSchema } from './idml-inspection.ts';
import { NativeArtifactMetadataSchema, NativeJobRecordSchema } from './native-jobs.ts';

// ---------------------------------------------------------------------------
// 6.2 VERSIONED NATIVE INSPECTION CONTRACTS (G1.1) — SCHEMAS
// ---------------------------------------------------------------------------

const NativeIdSchema = NativeJobRecordSchema.shape.jobId;
const NativeTextSchema = z.string().min(1).max(512);
const NativeSha256Schema = NativeArtifactMetadataSchema.shape.sha256;
const NativeFiniteSchema = z.number().finite();
const NativeStringListSchema = z.array(z.string().min(1).max(256)).max(256);
export const NativeMatrixSchema = z.array(NativeFiniteSchema).length(6);
const NativeBoundsSchema = z.object({
  x: NativeFiniteSchema,
  y: NativeFiniteSchema,
  width: NativeFiniteSchema.positive(),
  height: NativeFiniteSchema.positive(),
}).strict();
const NativeObjectBoundsSchema = z.object({
  x: NativeFiniteSchema,
  y: NativeFiniteSchema,
  width: NativeFiniteSchema.nonnegative(),
  height: NativeFiniteSchema.nonnegative(),
}).strict();

export const NativeTargetSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  projectId: NativeJobRecordSchema.shape.projectId,
  sourceArtifactId: NativeArtifactMetadataSchema.shape.artifactId,
  sourceSha256: NativeSha256Schema,
  derivativeArtifactId: NativeArtifactMetadataSchema.shape.artifactId,
  derivativeSha256: NativeSha256Schema,
  expectedIssuePlanId: NativeJobRecordSchema.shape.issuePlanId,
  expectedIssuePlanVersion: NativeJobRecordSchema.shape.issuePlanVersion,
  requestId: NativeIdSchema,
  opaqueTargetId: z.string().min(1).max(512),
  nativeDocumentId: NativeIdSchema.optional(),
}).strict();
export type NativeTarget = z.infer<typeof NativeTargetSchema>;

export const NativeInspectionRequestSchema = NativeTargetSchema.extend({
  mode: z.literal('inspect'),
  capabilities: z.array(z.enum(['inspect-geometry', 'inspect-stories', 'inspect-styles'])).min(1).max(3),
}).strict();
export type NativeInspectionRequest = z.infer<typeof NativeInspectionRequestSchema>;

/** Explicitly bounded page size for future paged native reads. */
export const NativeInspectionLimitsSchema = z.object({
  maxRecords: z.number().int().min(1).max(1000).default(250),
  maxPayloadBytes: z.number().int().min(1024).max(1024 * 1024).default(256 * 1024),
  deadlineMs: z.number().int().min(100).max(30_000).default(5_000),
}).strict();
export type NativeInspectionLimits = z.infer<typeof NativeInspectionLimitsSchema>;

/** Additive A4 request contract; this declaration does not enable a host adapter. */
export const NativeInspectionBoundedRequestSchema = NativeInspectionRequestSchema.extend({
  limits: NativeInspectionLimitsSchema.default({ maxRecords: 250, maxPayloadBytes: 256 * 1024, deadlineMs: 5_000 }),
}).strict();
export type NativeInspectionBoundedRequest = z.infer<typeof NativeInspectionBoundedRequestSchema>;

export const NativeFieldValueSchema = z.object({
  status: z.enum(['measured', 'unknown', 'unsupported', 'not-measured']),
  value: z.union([
    NativeTextSchema,
    NativeFiniteSchema,
    z.boolean(),
    z.null(),
    z.array(z.union([NativeTextSchema, NativeFiniteSchema, z.boolean()])).max(256),
    NativeBoundsSchema,
    NativeObjectBoundsSchema,
  ]).optional(),
}).strict().superRefine((field, ctx) => {
  const hasValue = Object.prototype.hasOwnProperty.call(field, 'value');
  if ((field.status === 'measured') !== hasValue) {
    ctx.addIssue({ code: 'custom', message: 'Measured fields require a value; other availability states must omit it.' });
  }
});
export type NativeFieldValue = z.infer<typeof NativeFieldValueSchema>;

const NativeStringFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || typeof field.value === 'string');
const NativeOptionalStringFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || field.value === null || typeof field.value === 'string');
const NativeBooleanFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || typeof field.value === 'boolean');
const NativeStringListFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || (Array.isArray(field.value) && field.value.every((item) => typeof item === 'string')));

const NativeHostFieldSchema = NativeFieldValueSchema.refine(
  (field) => field.value === undefined || (typeof field.value === 'string' && field.value.length <= 256),
  'Host metadata values must be bounded strings.'
);
export const NativeInspectionProvenanceSchema = z.object({
  kind: z.enum(['mock', 'host-observed']),
  host: NativeHostFieldSchema,
  version: NativeHostFieldSchema,
  capabilities: z.array(z.enum(['inspect-read-only', 'inspect-geometry', 'inspect-stories', 'inspect-styles'])).max(16),
}).strict().superRefine((provenance, ctx) => {
  if (provenance.kind === 'mock' && (provenance.host.status !== 'not-measured' || provenance.version.status !== 'not-measured')) {
    ctx.addIssue({ code: 'custom', message: 'Mock provenance must not claim host or application version observations.' });
  }
  if (provenance.kind === 'host-observed' && (provenance.host.status !== 'measured' || provenance.version.status === 'not-measured')) {
    ctx.addIssue({ code: 'custom', message: 'Host-observed provenance requires an observed host and an explicit version state.' });
  }
});
export type NativeInspectionProvenance = z.infer<typeof NativeInspectionProvenanceSchema>;

export const NativeCoordinateContextSchema = z.object({
  units: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['pt', 'mm', 'px'].includes(String(v.value))),
  origin: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['top-left', 'bottom-left'].includes(String(v.value))),
  referenceFrame: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['document', 'spread', 'page', 'object'].includes(String(v.value))),
  xAxisDirection: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['right', 'left'].includes(String(v.value))),
  yAxisDirection: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['down', 'up'].includes(String(v.value))),
  transform: NativeFieldValueSchema,
}).strict().superRefine((context, ctx) => {
  if (context.transform.status === 'measured' && !NativeMatrixSchema.safeParse(context.transform.value).success) {
    ctx.addIssue({ code: 'custom', path: ['transform'], message: 'A measured transform must be a finite six-value affine matrix.' });
  }
});
export type NativeCoordinateContext = z.infer<typeof NativeCoordinateContextSchema>;

const NativeMeasuredBoundsSchema = NativeFieldValueSchema.refine(
  (field) => field.status !== 'measured' || NativeBoundsSchema.safeParse(field.value).success,
  'Measured bounds must have finite coordinates and positive dimensions.'
);
const NativeMeasuredObjectBoundsSchema = NativeFieldValueSchema.refine(
  (field) => field.status !== 'measured' || NativeObjectBoundsSchema.safeParse(field.value).success,
  'Measured object bounds must have finite coordinates and nonnegative dimensions.'
);
export const NativeSpreadRecordSchema = z.object({
  id: NativeIdSchema,
  type: z.enum(['document-spread', 'master-spread']),
  pageCount: z.number().int().nonnegative().max(1000),
  bounds: NativeMeasuredBoundsSchema,
  pageIds: NativeStringListSchema,
}).strict();
export type NativeSpreadRecord = z.infer<typeof NativeSpreadRecordSchema>;

export const NativePageRecordSchema = z.object({
  id: NativeIdSchema,
  spreadId: NativeIdSchema,
  index: z.number().int().nonnegative().max(1000),
  type: z.enum(['document-page', 'master-page']),
  bounds: NativeMeasuredBoundsSchema,
  name: NativeOptionalStringFieldSchema.optional(),
  appliedMasterId: NativeOptionalStringFieldSchema.optional(),
  appliedMasterName: NativeOptionalStringFieldSchema.optional(),
}).strict();
export type NativePageRecord = z.infer<typeof NativePageRecordSchema>;

export const NativeObjectRecordSchema = z.object({
  id: NativeIdSchema,
  spreadId: NativeIdSchema,
  pageIds: NativeStringListFieldSchema,
  kind: z.enum(['text-frame', 'image-frame', 'graphic', 'group', 'other']),
  rawBounds: NativeMeasuredObjectBoundsSchema,
  transform: NativeFieldValueSchema,
  geometryInterpretation: z.enum(['raw-object-space', 'approximate-document-space', 'unknown']),
  visible: NativeBooleanFieldSchema,
  hidden: NativeBooleanFieldSchema,
  masterContext: NativeStringFieldSchema.refine((field) => field.status !== 'measured' || ['document', 'master', 'mixed', 'not-applicable'].includes(String(field.value))),
  groupIds: NativeStringListFieldSchema,
}).strict();
export type NativeObjectRecord = z.infer<typeof NativeObjectRecordSchema>;

export const NativeFrameRecordSchema = z.object({
  id: NativeIdSchema,
  objectId: NativeIdSchema,
  spreadId: NativeIdSchema,
  pageIds: NativeStringListFieldSchema,
  storyId: NativeStringFieldSchema,
  styleIds: NativeStringListFieldSchema,
  previousFrameId: NativeOptionalStringFieldSchema,
  nextFrameId: NativeOptionalStringFieldSchema,
}).strict();
export type NativeFrameRecord = z.infer<typeof NativeFrameRecordSchema>;

export const NativeStoryRecordSchema = z.object({
  id: NativeIdSchema,
  context: z.union([IdmlStoryRecordSchema.shape.storyContext, z.literal('unknown')]),
  name: NativeStringFieldSchema,
  overset: NativeBooleanFieldSchema,
  frameIds: NativeStringListFieldSchema,
  styleIds: NativeStringListFieldSchema,
}).strict();
export type NativeStoryRecord = z.infer<typeof NativeStoryRecordSchema>;

export const NativeStyleRecordSchema = z.object({
  id: NativeIdSchema,
  kind: z.enum(['paragraph', 'character', 'object', 'table', 'cell']),
  name: NativeStringFieldSchema.refine(
    (field) => field.status !== 'measured' || (typeof field.value === 'string' && field.value.length > 0 && field.value.length <= 256),
    'Measured style names must be bounded nonempty strings.'
  ),
  basedOn: NativeOptionalStringFieldSchema,
}).strict();
export type NativeStyleRecord = z.infer<typeof NativeStyleRecordSchema>;

export const NativeCollectionSchema = z.object({
  observedCount: z.number().int().nonnegative().max(10000),
  totalCount: z.number().int().nonnegative().max(10000).nullable(),
  completeness: z.enum(['complete', 'partial']),
  cursor: z.string().min(1).max(256).optional(),
}).strict().superRefine((collection, ctx) => {
  if (collection.completeness === 'complete' && (collection.cursor !== undefined || collection.totalCount === null || collection.observedCount !== collection.totalCount)) {
    ctx.addIssue({ code: 'custom', path: ['completeness'], message: 'A complete collection requires equal observed and total counts and no cursor.' });
  }
  if (collection.completeness === 'partial' && (collection.cursor === undefined || (collection.totalCount !== null && collection.observedCount >= collection.totalCount))) {
    ctx.addIssue({ code: 'custom', path: ['completeness'], message: 'A partial collection requires a cursor and an unknown or greater total count.' });
  }
});
export type NativeCollection = z.infer<typeof NativeCollectionSchema>;

export const NativeInspectionErrorSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  code: z.enum(['INVALID_REQUEST', 'IDENTITY_MISMATCH', 'TARGET_UNAVAILABLE', 'UNSUPPORTED_CAPABILITY', 'UNSUPPORTED_HOST_VERSION', 'INCOMPLETE_INSPECTION', 'INSPECTION_UNAVAILABLE', 'PAYLOAD_TOO_LARGE', 'INTERNAL_ERROR']),
  message: NativeTextSchema,
  retryable: z.boolean(),
  requestId: NativeIdSchema.optional(),
}).strict();
export type NativeInspectionError = z.infer<typeof NativeInspectionErrorSchema>;

const NativeCollectionsSchema = z.object({
  spreads: NativeCollectionSchema,
  pages: NativeCollectionSchema,
  objects: NativeCollectionSchema,
  frames: NativeCollectionSchema,
  stories: NativeCollectionSchema,
  styles: NativeCollectionSchema,
}).strict();

export const NativeInspectionEnvelopeBaseSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  target: NativeTargetSchema,
  request: NativeInspectionRequestSchema,
  provenance: NativeInspectionProvenanceSchema,
  coordinates: NativeCoordinateContextSchema,
  inspectionCompleteness: z.enum(['complete', 'partial']),
  unresolvedReferences: z.array(z.object({
    sourceCollection: z.enum(['spreads', 'pages', 'objects', 'frames', 'stories', 'styles']),
    sourceId: NativeIdSchema,
    field: z.string().min(1).max(64),
    targetCollection: z.enum(['spreads', 'pages', 'objects', 'frames', 'stories', 'styles']),
    targetId: NativeIdSchema,
  }).strict()).max(10000),
  collections: NativeCollectionsSchema,
  spreads: z.array(NativeSpreadRecordSchema).max(10000),
  pages: z.array(NativePageRecordSchema).max(10000),
  objects: z.array(NativeObjectRecordSchema).max(10000),
  frames: z.array(NativeFrameRecordSchema).max(10000),
  stories: z.array(NativeStoryRecordSchema).max(10000),
  styles: z.array(NativeStyleRecordSchema).max(10000),
  fieldAvailability: z.array(z.object({
    fieldId: z.enum(['coordinates.units', 'coordinates.origin', 'coordinates.referenceFrame', 'coordinates.xAxisDirection', 'coordinates.yAxisDirection', 'coordinates.transform', 'spread.bounds', 'page.bounds', 'page.name', 'page.appliedMasterId', 'page.appliedMasterName', 'object.pageIds', 'object.rawBounds', 'object.transform', 'object.visible', 'object.hidden', 'object.masterContext', 'object.groupIds', 'story.name', 'story.context', 'story.overset', 'story.frameIds', 'story.styleIds', 'style.name', 'style.basedOn', 'frame.pageIds', 'frame.storyId', 'frame.styleIds', 'frame.previousFrameId', 'frame.nextFrameId']),
    status: z.enum(['measured', 'unknown', 'unsupported', 'not-measured']),
    recordId: NativeIdSchema.optional(),
    reason: z.string().min(1).max(256).optional(),
  }).strict()).max(10000),
  capturedAt: z.string().datetime(),
  cursor: z.string().min(1).max(256).nullable(),
}).strict();
