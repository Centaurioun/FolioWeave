import { z } from 'zod';
import { SCHEMA_VERSION } from './common.ts';
import { IdmlStoryRecordSchema } from './idml.ts';
import { NativeArtifactMetadataSchema, NativeJobRecordSchema } from './native-authority.ts';

// ---------------------------------------------------------------------------
// 6.2 VERSIONED NATIVE INSPECTION CONTRACTS (G1.1)
// ---------------------------------------------------------------------------

const NativeIdSchema = NativeJobRecordSchema.shape.jobId;
const NativeTextSchema = z.string().min(1).max(512);
const NativeSha256Schema = NativeArtifactMetadataSchema.shape.sha256;
const NativeFiniteSchema = z.number().finite();
const NativeStringListSchema = z.array(z.string().min(1).max(256)).max(256);
const NativeMatrixSchema = z.array(NativeFiniteSchema).length(6);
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
function boundedEnumerableKeys(value: object, limit: number): string[] | undefined {
  const keys: string[] = [];
  for (const key in value) {
    keys.push(key);
    if (keys.length > limit) return undefined;
  }
  return keys;
}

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
const NativeInspectionEnvelopeBaseSchema = z.object({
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

function validateNativeInspectionEnvelope(envelope: z.infer<typeof NativeInspectionEnvelopeBaseSchema>, ctx: z.RefinementCtx): void {
  const unresolvedReferences: z.infer<typeof NativeInspectionEnvelopeBaseSchema>['unresolvedReferences'] = [];
  const identityFields: ReadonlyArray<keyof NativeTarget> = [
    'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId',
    'derivativeSha256', 'expectedIssuePlanId', 'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId', 'nativeDocumentId',
  ];
  if (identityFields.some((field) => envelope.target[field] !== envelope.request[field])) {
    ctx.addIssue({ code: 'custom', path: ['request'], message: 'IDENTITY_MISMATCH: request identity differs from the target.' });
  }
  if (envelope.provenance.kind === 'mock' && envelope.target.nativeDocumentId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['target', 'nativeDocumentId'], message: 'Mock inspection cannot claim a native document identifier.' });
  }
  if (envelope.request.capabilities.some((c) => !envelope.provenance.capabilities.includes(c))) ctx.addIssue({ code: 'custom', path: ['request', 'capabilities'], message: 'UNSUPPORTED_CAPABILITY: response omits a requested capability.' });
  const records = [
    ['spreads', envelope.spreads, envelope.collections.spreads], ['pages', envelope.pages, envelope.collections.pages],
    ['objects', envelope.objects, envelope.collections.objects], ['frames', envelope.frames, envelope.collections.frames],
    ['stories', envelope.stories, envelope.collections.stories], ['styles', envelope.styles, envelope.collections.styles],
  ] as const;
  for (const [name, rows, collection] of records) {
    if (collection.observedCount !== rows.length) {
      ctx.addIssue({ code: 'custom', path: ['collections', name], message: 'Collection count conflicts with records and completeness.' });
    }
  }
  if (envelope.cursor !== null && Object.values(envelope.collections).every((c) => c.completeness === 'complete')) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'An envelope cursor cannot accompany only complete collections.' });
  }
  const partialCollections = Object.values(envelope.collections).filter((c) => c.completeness === 'partial');
  if ((partialCollections.length > 0) !== (envelope.cursor !== null) ||
      partialCollections.some((c) => c.cursor !== envelope.cursor)) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'Partial collection cursors must match the envelope cursor.' });
  }
  if (envelope.inspectionCompleteness !== (partialCollections.length ? 'partial' : 'complete')) {
    ctx.addIssue({ code: 'custom', path: ['inspectionCompleteness'], message: 'Inspection completeness must summarize all collection completeness.' });
  }

  const indexById = <T extends { id: string }>(name: string, rows: ReadonlyArray<T>) => {
    const result = new Map<string, T>();
    rows.forEach((row, i) => {
      if (result.has(row.id)) ctx.addIssue({ code: 'custom', path: [name, i, 'id'], message: `Duplicate ${name} ID.` });
      else result.set(row.id, row);
    });
    return result;
  };
  const spreads = indexById('spreads', envelope.spreads), pages = indexById('pages', envelope.pages);
  const objects = indexById('objects', envelope.objects), frames = indexById('frames', envelope.frames);
  const stories = indexById('stories', envelope.stories), styles = indexById('styles', envelope.styles);
  const linkList = (sourceCollection: 'spreads' | 'pages' | 'objects' | 'frames' | 'stories' | 'styles', sourceId: string, field: string,
    path: (string | number)[], values: readonly string[], targetCollection: 'spreads' | 'pages' | 'objects' | 'frames' | 'stories' | 'styles', target: Map<string, unknown>) => {
    const seen = new Set<string>();
    values.forEach((id, i) => {
      if (!target.has(id)) {
        if (envelope.collections[targetCollection].completeness === 'complete') ctx.addIssue({ code: 'custom', path: [...path, i], message: `Dangling reference: ${id}` });
        else unresolvedReferences.push({ sourceCollection, sourceId, field, targetCollection, targetId: id });
      }
      if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [...path, i], message: `Duplicate reference: ${id}` });
      seen.add(id);
    });
  };
  const pageIdsBySpread = new Map<string, Set<string>>();
  for (const spread of envelope.spreads) {
    linkList('spreads', spread.id, 'pageIds', ['spreads', spread.id, 'pageIds'], spread.pageIds, 'pages', pages);
    const ids = new Set(spread.pageIds);
    pageIdsBySpread.set(spread.id, ids);
    const declaredIndex = new Map(spread.pageIds.map((id, index) => [id, index]));
    const spreadPages = spread.pageIds.map((id) => pages.get(id)).filter((page): page is NonNullable<typeof page> => !!page);
    if (spread.pageCount !== spread.pageIds.length || (envelope.collections.pages.completeness === 'complete' && spreadPages.length !== spread.pageIds.length)) ctx.addIssue({ code: 'custom', path: ['spreads', spread.id, 'pageCount'], message: 'Spread pageCount must equal its declared page links.' });
    if (spreadPages.some((page) => page.index !== declaredIndex.get(page.id) || page.spreadId !== spread.id || page.type !== (spread.type === 'master-spread' ? 'master-page' : 'document-page'))) {
      ctx.addIssue({ code: 'custom', path: ['spreads', spread.id, 'pageIds'], message: 'Spread page links must match page ownership, kind, and stable zero-based order.' });
    }
  }
  envelope.pages.forEach((page, i) => {
    if (!spreads.has(page.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['pages', i, 'spreadId'], message: 'Page references an unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'pages', sourceId: page.id, field: 'spreadId', targetCollection: 'spreads', targetId: page.spreadId });
    } else if (!pageIdsBySpread.get(page.spreadId)?.has(page.id)) ctx.addIssue({ code: 'custom', path: ['pages', i, 'spreadId'], message: 'Page/spread links must agree.' });
  });
  const measuredStrings = (field: NativeFieldValue | undefined) => field?.status === 'measured' && Array.isArray(field.value) && field.value.every((value) => typeof value === 'string') ? field.value as string[] : undefined;
  const measuredString = (field: NativeFieldValue) => field.status === 'measured' && typeof field.value === 'string' ? field.value : undefined;
  const groupEdges = new Map<string, string[]>();
  envelope.objects.forEach((object, i) => {
    if (!spreads.has(object.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['objects', i, 'spreadId'], message: 'Unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'objects', sourceId: object.id, field: 'spreadId', targetCollection: 'spreads', targetId: object.spreadId });
    }
    const candidatePages = measuredStrings(object.pageIds);
    if (candidatePages) {
      linkList('objects', object.id, 'pageIds', ['objects', i, 'pageIds'], candidatePages, 'pages', pages);
      for (const id of candidatePages) if (pages.has(id) && pages.get(id)?.spreadId !== object.spreadId) ctx.addIssue({ code: 'custom', path: ['objects', i, 'pageIds'], message: `Mismatched candidate page: ${id}` });
    }
    if (object.transform.status === 'measured' && !NativeMatrixSchema.safeParse(object.transform.value).success) ctx.addIssue({ code: 'custom', path: ['objects', i, 'transform'], message: 'Measured object transform must be a finite affine matrix.' });
    if ((object.visible.status === 'measured' && typeof object.visible.value !== 'boolean') || (object.hidden.status === 'measured' && typeof object.hidden.value !== 'boolean')) ctx.addIssue({ code: 'custom', path: ['objects', i], message: 'Measured visibility values must be boolean.' });
    const groups = measuredStrings(object.groupIds);
    if (groups) {
      groupEdges.set(object.id, groups);
      linkList('objects', object.id, 'groupIds', ['objects', i, 'groupIds'], groups, 'objects', objects);
      for (const groupId of groups) {
        const group = objects.get(groupId);
        if (groupId === object.id || (group !== undefined && group.kind !== 'group')) ctx.addIssue({ code: 'custom', path: ['objects', i, 'groupIds'], message: 'Group references must point to a different group object.' });
        else if (group && group.spreadId !== object.spreadId) ctx.addIssue({ code: 'custom', path: ['objects', i, 'groupIds'], message: 'Containing groups must belong to the same spread.' });
      }
    }
  });
  const groupIndegree = new Map<string, number>(envelope.objects.map((object) => [object.id, 0]));
  for (const groupIds of groupEdges.values()) for (const groupId of groupIds) {
    if (groupIndegree.has(groupId)) groupIndegree.set(groupId, groupIndegree.get(groupId)! + 1);
  }
  const groupRoots = [...groupIndegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  let visitedGroupNodes = 0;
  while (groupRoots.length > 0) {
    const id = groupRoots.pop()!;
    visitedGroupNodes += 1;
    for (const groupId of groupEdges.get(id) ?? []) {
      const degree = groupIndegree.get(groupId);
      if (degree === undefined) continue;
      const nextDegree = degree - 1;
      groupIndegree.set(groupId, nextDegree);
      if (nextDegree === 0) groupRoots.push(groupId);
    }
  }
  if (visitedGroupNodes !== envelope.objects.length) ctx.addIssue({ code: 'custom', path: ['objects'], message: 'Group containment links must form an acyclic graph.' });
  const frameStory = new Map<string, string>();
  for (const [i, frame] of envelope.frames.entries()) {
    const storyId = measuredString(frame.storyId);
    if (storyId) {
      if (!stories.has(storyId)) {
        if (envelope.collections.stories.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'storyId'], message: 'Unknown story.' });
        else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'storyId', targetCollection: 'stories', targetId: storyId });
      }
      else frameStory.set(frame.id, storyId);
    }
  }
  envelope.frames.forEach((frame, i) => {
    const object = objects.get(frame.objectId);
    if (!object) {
      if (envelope.collections.objects.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'objectId'], message: 'Unknown object.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'objectId', targetCollection: 'objects', targetId: frame.objectId });
    } else if (object.kind !== 'text-frame' || object.spreadId !== frame.spreadId) ctx.addIssue({ code: 'custom', path: ['frames', i, 'objectId'], message: 'Frame owner must be a text-frame object on the same spread.' });
    if (!spreads.has(frame.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'spreadId'], message: 'Unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'spreadId', targetCollection: 'spreads', targetId: frame.spreadId });
    }
    const candidatePages = measuredStrings(frame.pageIds);
    if (candidatePages) {
      linkList('frames', frame.id, 'pageIds', ['frames', i, 'pageIds'], candidatePages, 'pages', pages);
      for (const id of candidatePages) if (pages.has(id) && pages.get(id)?.spreadId !== frame.spreadId) ctx.addIssue({ code: 'custom', path: ['frames', i, 'pageIds'], message: `Mismatched candidate page: ${id}` });
    }
    const objectPages = measuredStrings(object?.pageIds);
    if (candidatePages && objectPages && (candidatePages.length !== objectPages.length || candidatePages.some((id) => !objectPages.includes(id)))) {
      ctx.addIssue({ code: 'custom', path: ['frames', i, 'pageIds'], message: 'Measured frame and owner page candidates must agree.' });
    }
    const storyId = frameStory.get(frame.id);
    const ownerFrameIds = storyId ? measuredStrings(stories.get(storyId)?.frameIds) : undefined;
    if (storyId && ownerFrameIds && !ownerFrameIds.includes(frame.id)) ctx.addIssue({ code: 'custom', path: ['frames', i, 'storyId'], message: 'Measured story/frame membership must agree in both directions.' });
    const frameStyles = measuredStrings(frame.styleIds); if (frameStyles) linkList('frames', frame.id, 'styleIds', ['frames', i, 'styleIds'], frameStyles, 'styles', styles);
    for (const [field, linkedValue] of [['previousFrameId', frame.previousFrameId], ['nextFrameId', frame.nextFrameId]] as const) {
      const linkedId = measuredString(linkedValue);
      if (!linkedId) continue;
      const peer = frames.get(linkedId);
      const reciprocal = peer ? measuredString(field === 'nextFrameId' ? peer.previousFrameId : peer.nextFrameId) : undefined;
      if (!peer) {
        if (envelope.collections.frames.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, field], message: 'Thread reference must resolve.' });
        else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field, targetCollection: 'frames', targetId: linkedId });
      } else if (reciprocal !== frame.id) ctx.addIssue({ code: 'custom', path: ['frames', i, field], message: 'Thread reference must be reciprocal.' });
      if (peer && frameStory.get(peer.id) !== storyId) ctx.addIssue({ code: 'custom', path: ['frames', i, field], message: 'Threaded frames must belong to the same measured story.' });
    }
  });
  envelope.stories.forEach((story, i) => {
    const storyFrames = measuredStrings(story.frameIds);
    if (storyFrames) linkList('stories', story.id, 'frameIds', ['stories', i, 'frameIds'], storyFrames, 'frames', frames);
    const storyStyles = measuredStrings(story.styleIds); if (storyStyles) linkList('stories', story.id, 'styleIds', ['stories', i, 'styleIds'], storyStyles, 'styles', styles);
    if (storyFrames) for (const frameId of storyFrames) {
      const measuredStoryId = frameStory.get(frameId);
      if (measuredStoryId !== undefined && measuredStoryId !== story.id) ctx.addIssue({ code: 'custom', path: ['stories', i, 'frameIds'], message: 'Measured story/frame references must agree.' });
    }
    if (story.context === 'document-active') {
      const hasObservedActiveTextFrame = storyFrames?.some((frameId) => {
        const frame = frames.get(frameId);
        const object = frame ? objects.get(frame.objectId) : undefined;
        const spread = frame ? spreads.get(frame.spreadId) : undefined;
        return frame !== undefined && frameStory.get(frame.id) === story.id &&
          object?.kind === 'text-frame' && object.visible.status === 'measured' && object.visible.value === true &&
          object.hidden.status === 'measured' && object.hidden.value === false &&
          spread?.type === 'document-spread';
      }) ?? false;
      if (!hasObservedActiveTextFrame) ctx.addIssue({ code: 'custom', path: ['stories', i, 'context'], message: 'A document-active Story requires an observed, bidirectional visible text frame on a document spread.' });
    }
  });
  envelope.styles.forEach((style, i) => {
    const basedOn = measuredString(style.basedOn);
    if (basedOn && !styles.has(basedOn)) {
      if (envelope.collections.styles.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['styles', i, 'basedOn'], message: 'Measured based-on style reference must resolve.' });
      else unresolvedReferences.push({ sourceCollection: 'styles', sourceId: style.id, field: 'basedOn', targetCollection: 'styles', targetId: basedOn });
    }
  });
  const canonicalReferences = (refs: typeof unresolvedReferences) => refs.map((ref) => JSON.stringify(ref)).sort();
  if (canonicalReferences(envelope.unresolvedReferences).join('\n') !== canonicalReferences(unresolvedReferences).join('\n')) {
    ctx.addIssue({ code: 'custom', path: ['unresolvedReferences'], message: 'Unresolved references must exactly enumerate links omitted by partial target collections.' });
  }
  const threadState = new Map<string, 1 | 2>();
  for (const frame of envelope.frames) {
    if (threadState.get(frame.id) === 2) continue;
    const path: string[] = [];
    let current: NativeFrameRecord | undefined = frame;
    while (current && threadState.get(current.id) !== 2) {
      if (threadState.get(current.id) === 1) { ctx.addIssue({ code: 'custom', path: ['frames'], message: 'Thread links cannot contain cycles.' }); break; }
      threadState.set(current.id, 1); path.push(current.id);
      const nextId = measuredString(current.nextFrameId);
      current = nextId ? frames.get(nextId) : undefined;
    }
    for (const id of path) threadState.set(id, 2);
  }
  const coverageKeys = new Set<string>();
  const coverageStatuses = new Map<string, NativeFieldValue['status']>();
  const addCoverage = (fieldId: string, recordId: string | undefined, status: NativeFieldValue['status']) => coverageStatuses.set(`${fieldId}:${recordId ?? ''}`, status);
  for (const fieldId of ['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'] as const) addCoverage(`coordinates.${fieldId}`, undefined, envelope.coordinates[fieldId].status);
  for (const row of envelope.spreads) addCoverage('spread.bounds', row.id, row.bounds.status);
  for (const row of envelope.pages) {
    addCoverage('page.bounds', row.id, row.bounds.status);
    if (row.name !== undefined) addCoverage('page.name', row.id, row.name.status);
    if (row.appliedMasterId !== undefined) addCoverage('page.appliedMasterId', row.id, row.appliedMasterId.status);
    if (row.appliedMasterName !== undefined) addCoverage('page.appliedMasterName', row.id, row.appliedMasterName.status);
  }
  for (const row of envelope.objects) for (const fieldId of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'masterContext', 'groupIds'] as const) addCoverage(`object.${fieldId}`, row.id, row[fieldId].status);
  for (const row of envelope.frames) for (const fieldId of ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'] as const) addCoverage(`frame.${fieldId}`, row.id, row[fieldId].status);
  for (const row of envelope.stories) {
    for (const fieldId of ['name', 'overset', 'frameIds', 'styleIds'] as const) addCoverage(`story.${fieldId}`, row.id, row[fieldId].status);
    addCoverage('story.context', row.id, row.context === 'unknown' ? 'unknown' : 'measured');
  }
  for (const row of envelope.styles) for (const fieldId of ['name', 'basedOn'] as const) addCoverage(`style.${fieldId}`, row.id, row[fieldId].status);
  const mapsByPrefix: Record<string, Map<string, unknown>> = { spread: spreads, page: pages, object: objects, frame: frames, story: stories, style: styles };
  envelope.fieldAvailability.forEach((field, i) => {
    const key = `${field.fieldId}:${field.recordId ?? ''}`;
    if (coverageKeys.has(key)) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i], message: 'Duplicate field availability entry.' });
    coverageKeys.add(key);
    const prefix = field.fieldId.split('.')[0]!;
    const expectedMap = mapsByPrefix[prefix];
    if (expectedMap && (!field.recordId || !expectedMap.has(field.recordId))) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'recordId'], message: 'Missing or mismatched record ID for field availability.' });
    if (!expectedMap && field.recordId) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'recordId'], message: 'Global coordinate coverage cannot name a record ID.' });
    if (coverageStatuses.get(key) !== field.status) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'status'], message: 'Field availability status disagrees with the field record.' });
    if (field.status !== 'measured' && !field.reason) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'reason'], message: 'Unknown, unsupported, and not-measured coverage requires a reason.' });
    if (field.status === 'measured' && field.reason) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'reason'], message: 'Measured coverage cannot carry an uncertainty reason.' });
  });
  for (const key of coverageStatuses.keys()) if (!coverageKeys.has(key)) ctx.addIssue({ code: 'custom', path: ['fieldAvailability'], message: `Missing field availability coverage: ${key}` });
}

export const NativeInspectionEnvelopeSchema = NativeInspectionEnvelopeBaseSchema.superRefine(validateNativeInspectionEnvelope);
export type NativeInspectionEnvelope = z.infer<typeof NativeInspectionEnvelopeSchema>;

export function safeParseNativeInspectionEnvelope(
  input: unknown,
  options: { maxBytes?: number; rejectObject?: (value: object) => boolean } = {}
): ReturnType<typeof NativeInspectionEnvelopeSchema.safeParse> {
  const failure = (message: string) => ({
    success: false as const,
    error: new z.ZodError([{ code: 'custom' as const, path: [], message }]),
  }) as ReturnType<typeof NativeInspectionEnvelopeSchema.safeParse>;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 5 * 1024 * 1024) {
    return failure('Invalid envelope byte limit.');
  }
  const stringJsonBytes = (value: string): number => {
    if (value.length > maxBytes) return maxBytes + 1;
    let bytes = 2;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) bytes += 2;
      else if (code < 0x20) bytes += 6;
      else if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i += 1; }
      else if (code >= 0xd800 && code <= 0xdfff) bytes += 6;
      else bytes += 3;
      if (bytes > maxBytes) return maxBytes + 1;
    }
    return bytes;
  };
  const inspectJsonValue = (root: unknown): boolean => {
    const ancestors = new Set<object>();
    const stack: Array<{ value: unknown; depth: number; exit?: boolean; weight?: number }> = [{ value: root, depth: 0 }];
    let visited = 0;
    let serializedBytes = 0;
    while (stack.length > 0) {
      const entry = stack.pop()!;
      const value = entry.value;
      if (entry.exit) { ancestors.delete(value as object); continue; }
      if (entry.weight) serializedBytes += entry.weight;
      if (++visited > 250000 || entry.depth > 32 || serializedBytes > maxBytes) return false;
      if (value === null) { serializedBytes += 4; continue; }
      if (typeof value === 'string') { serializedBytes += stringJsonBytes(value); if (serializedBytes > maxBytes) return false; continue; }
      if (typeof value === 'boolean') { serializedBytes += value ? 4 : 5; continue; }
      if (typeof value === 'number') { if (!Number.isFinite(value)) return false; serializedBytes += String(value).length; continue; }
      if (typeof value !== 'object' || ancestors.has(value)) return false;
      if (options.rejectObject?.(value)) return false;
      if (Object.getOwnPropertySymbols(value).length > 0) return false;
      ancestors.add(value);
      stack.push({ value, depth: entry.depth, exit: true });
      let keys: string[];
      if (Array.isArray(value)) {
        if (value.length > 10000) return false;
        keys = boundedEnumerableKeys(value, 10000) ?? [];
        if (keys.length !== value.length) return false;
        if (keys.some((key, index) => key !== String(index))) return false;
        serializedBytes += 2 + Math.max(0, keys.length - 1);
        if (serializedBytes > maxBytes) return false;
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const key = keys[i]!;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !('value' in descriptor)) return false;
          stack.push({ value: descriptor.value, depth: entry.depth + 1 });
        }
      } else {
        if (Object.getPrototypeOf(value) !== Object.prototype) return false;
        const boundedKeys = boundedEnumerableKeys(value, 512);
        if (!boundedKeys) return false;
        keys = boundedKeys;
        if (keys.length > 512) return false;
        serializedBytes += 2 + Math.max(0, keys.length - 1);
        if (serializedBytes > maxBytes) return false;
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const key = keys[i]!;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !('value' in descriptor)) return false;
          serializedBytes += stringJsonBytes(key) + 1;
          if (serializedBytes > maxBytes) return false;
          stack.push({ value: descriptor.value, depth: entry.depth + 1 });
        }
      }
    }
    return true;
  };
  try {
    if (!inspectJsonValue(input)) return failure('Envelope must be acyclic JSON data.');
  } catch {
    return failure('Envelope must be acyclic JSON data.');
  }
  let serialized: string;
  try { serialized = JSON.stringify(input); }
  catch { return failure('Envelope is not serializable JSON.'); }
  if (new TextEncoder().encode(serialized).byteLength > maxBytes) return failure('Envelope exceeds the serialized UTF-8 byte limit.');
  try { return NativeInspectionEnvelopeSchema.safeParse(JSON.parse(serialized)); }
  catch { return failure('Envelope JSON normalization failed.'); }
}

