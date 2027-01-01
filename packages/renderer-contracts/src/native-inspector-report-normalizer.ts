import { z } from 'zod';
import {
  A4NativeInspectionRequestSchema,
  safeParseNativeInspectionExtension,
  type NativeInspectionExtension,
  type NativeInspectionExtensionRequest,
} from './native-inspection.ts';
import { SCHEMA_VERSION } from '../../contracts/src/common.ts';

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_RAW_RECORDS = 5_000;
const CORE_CAPABILITIES = ['inspect-geometry', 'inspect-stories', 'inspect-styles'] as const;
const NullableNameSchema = z.string().min(1).max(256).nullable();
const NativeIdSchema = z.string().min(1).max(256);
const PanelTargetSchema = z.object({
  projectId: z.string().min(1).max(512),
  sourceArtifactId: z.string().min(1).max(512),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  derivativeArtifactId: z.string().min(1).max(512),
  derivativeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  issuePlanId: z.string().min(1).max(512),
  issuePlanVersion: z.number().int().nonnegative(),
  requestId: z.string().min(1).max(256),
  expectedPath: z.string().min(1).max(2048),
  expectedNativeDocumentId: NativeIdSchema,
}).strict();
const BoundsArraySchema = z.array(z.number().finite()).length(4).nullable();
const PanelReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  classification: z.literal('native-host-reported-untrusted'),
  capturedAt: z.string().datetime(),
  host: z.object({ name: NullableNameSchema, version: NullableNameSchema, uxpVersion: NullableNameSchema }).strict(),
  target: PanelTargetSchema,
  document: z.object({
    id: NativeIdSchema,
    fullName: z.string().min(1).max(2048),
    filePath: z.string().min(1).max(2048),
    saved: z.boolean(),
    modified: z.boolean(),
    pageCount: z.number().int().nonnegative().max(MAX_RAW_RECORDS),
    spreadCount: z.number().int().nonnegative().max(MAX_RAW_RECORDS),
    storyCount: z.number().int().nonnegative().max(MAX_RAW_RECORDS),
  }).strict(),
  spreads: z.array(z.object({ id: NativeIdSchema, index: z.number().int().nonnegative().max(MAX_RAW_RECORDS), pageIds: z.array(NativeIdSchema).max(MAX_RAW_RECORDS) }).strict()).max(MAX_RAW_RECORDS),
  pages: z.array(z.object({ id: NativeIdSchema, index: z.number().int().nonnegative().max(MAX_RAW_RECORDS), name: z.null(), bounds: BoundsArraySchema, appliedMasterId: NativeIdSchema.nullable() }).strict()).max(MAX_RAW_RECORDS),
  textFrames: z.array(z.object({
    id: NativeIdSchema,
    name: z.null(),
    storyId: NativeIdSchema.nullable(),
    bounds: BoundsArraySchema,
    visible: z.boolean().nullable(),
    previousFrameId: NativeIdSchema.nullable(),
    nextFrameId: NativeIdSchema.nullable(),
    overset: z.boolean().nullable(),
    overridden: z.boolean().nullable(),
    objectStyleId: NativeIdSchema.nullable(),
  }).strict()).max(MAX_RAW_RECORDS),
  stories: z.array(z.object({
    id: NativeIdSchema,
    index: z.number().int().nonnegative().max(MAX_RAW_RECORDS).nullable(),
    context: z.enum(['document-active', 'orphan-or-unplaced']),
    frameIds: z.array(NativeIdSchema).max(MAX_RAW_RECORDS),
    overset: z.boolean().nullable(),
    paragraphStyleIds: z.array(NativeIdSchema).max(256),
    characterStyleIds: z.array(NativeIdSchema).max(256),
  }).strict()).max(MAX_RAW_RECORDS),
  styles: z.array(z.object({ id: NativeIdSchema, kind: z.enum(['paragraph', 'character', 'object']), name: z.null() }).strict()).max(MAX_RAW_RECORDS),
  links: z.array(z.object({ id: NativeIdSchema.nullable(), state: z.string().min(1).max(256), resourceKind: z.string().min(1).max(64) }).strict()).max(MAX_RAW_RECORDS),
  limitations: z.array(z.string().min(1).max(256)).max(32),
}).strict();

type PanelReport = z.infer<typeof PanelReportSchema>;
type A4InspectionRequest = z.infer<typeof A4NativeInspectionRequestSchema>;
type FieldStatus = 'measured' | 'unknown' | 'unsupported' | 'not-measured';

export type NativeInspectorReportNormalization =
  | { readonly ok: true; readonly envelope: NativeInspectionExtension; readonly recordCount: number }
  | { readonly ok: false; readonly reason: 'invalid-request' | 'payload-limit-exceeded' | 'invalid-response' | 'request-identity-mismatch' | 'record-limit-exceeded' | 'deadline-exceeded' };

function parseJson(text: string, maxBytes: number): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: 'too-large' | 'malformed' } {
  if (typeof text !== 'string') return { ok: false, reason: 'malformed' };
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, reason: 'too-large' };
  try { return { ok: true, value: JSON.parse(text) as unknown }; }
  catch { return { ok: false, reason: 'malformed' }; }
}

function measured<T>(value: T): { status: 'measured'; value: T } {
  return { status: 'measured', value };
}

function unavailable(status: Exclude<FieldStatus, 'measured'> = 'unknown') {
  return { status };
}

function geometry(bounds: readonly number[] | null): { x: number; y: number; width: number; height: number } | null {
  if (!bounds || bounds.length !== 4 || bounds.some((value) => !Number.isFinite(value))) return null;
  const [top, left, bottom, right] = bounds as [number, number, number, number];
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function targetMatchesRequest(
  target: PanelReport['target'],
  expected: NativeInspectionExtensionRequest,
  expectedPath: string,
): boolean {
  const artifactsMatch =
    target.projectId === expected.projectId &&
    target.sourceArtifactId === expected.sourceArtifactId &&
    target.sourceSha256 === expected.sourceSha256 &&
    target.derivativeArtifactId === expected.derivativeArtifactId &&
    target.derivativeSha256 === expected.derivativeSha256;
  if (!artifactsMatch) return false;
  const planMatches = target.issuePlanId === expected.expectedIssuePlanId && target.issuePlanVersion === expected.expectedIssuePlanVersion;
  return planMatches && target.requestId === expected.requestId && target.expectedPath === expectedPath && target.expectedNativeDocumentId === expected.nativeDocumentId;
}

function legacyTargetMatches(report: PanelReport, request: NativeInspectionExtensionRequest, expectedPath: string): boolean {
  if (!targetMatchesRequest(report.target, request, expectedPath)) return false;
  const doc = report.document;
  return doc.id === request.nativeDocumentId && doc.fullName === expectedPath && doc.filePath === expectedPath && doc.saved && !doc.modified;
}

function indexFramesByStory(report: PanelReport, storyIds: ReadonlySet<string>): Map<string, string[]> | null {
  const frameIdsByStory = new Map<string, string[]>();
  for (const frame of report.textFrames) {
    if (frame.storyId === null) continue;
    if (!storyIds.has(frame.storyId)) return null;
    frameIdsByStory.set(frame.storyId, [...(frameIdsByStory.get(frame.storyId) ?? []), frame.id]);
  }
  return frameIdsByStory;
}

function isStoryFrameListConsistent(
  story: PanelReport['stories'][number],
  frameIds: ReadonlySet<string>,
  frameIdsByStory: ReadonlyMap<string, string[]>,
): boolean {
  const observed = frameIdsByStory.get(story.id) ?? [];
  if (new Set(story.frameIds).size !== story.frameIds.length || story.frameIds.some((id) => !frameIds.has(id))) return false;
  return observed.length === story.frameIds.length && observed.every((id) => story.frameIds.includes(id));
}

function hasConsistentPagesAndFrames(report: PanelReport): boolean {
  const spread = report.spreads[0]!;
  const pageIds = new Set(report.pages.map((page) => page.id));
  const uniqueSpreadPages = new Set(spread.pageIds).size === spread.pageIds.length && spread.pageIds.length === report.pages.length;
  if (!uniqueSpreadPages || spread.pageIds.some((id) => !pageIds.has(id))) return false;
  const spreadIndex = new Map(spread.pageIds.map((id, index) => [id, index]));
  if (report.pages.some((page) => spreadIndex.get(page.id) !== page.index)) return false;

  const frameIds = new Set(report.textFrames.map((frame) => frame.id));
  const storyIds = new Set(report.stories.map((story) => story.id));
  if (frameIds.size !== report.textFrames.length || storyIds.size !== report.stories.length) return false;
  const frameIdsByStory = indexFramesByStory(report, storyIds);
  if (!frameIdsByStory) return false;
  return report.stories.every((story) => isStoryFrameListConsistent(story, frameIds, frameIdsByStory));
}

function isStoryStyleSetValid(
  story: PanelReport['stories'][number],
  styleKindsById: ReadonlyMap<string, PanelReport['styles'][number]['kind']>,
): boolean {
  const uniquePara = new Set(story.paragraphStyleIds).size === story.paragraphStyleIds.length;
  const uniqueChar = new Set(story.characterStyleIds).size === story.characterStyleIds.length;
  if (!uniquePara || !uniqueChar) return false;
  return story.paragraphStyleIds.every((id) => styleKindsById.get(id) === 'paragraph') &&
    story.characterStyleIds.every((id) => styleKindsById.get(id) === 'character');
}

function hasValidStyleReferences(report: PanelReport): boolean {
  const styleKindsById = new Map<string, PanelReport['styles'][number]['kind']>();
  for (const style of report.styles) {
    if (styleKindsById.has(style.id)) return false;
    styleKindsById.set(style.id, style.kind);
  }
  const frameStylesOk = report.textFrames.every(
    (frame) => frame.objectStyleId === null || styleKindsById.get(frame.objectStyleId) === 'object',
  );
  return frameStylesOk && report.stories.every((story) => isStoryStyleSetValid(story, styleKindsById));
}

function buildFieldAvailabilityEntries(ctx: {
  coordinates: Record<'units' | 'origin' | 'referenceFrame' | 'xAxisDirection' | 'yAxisDirection' | 'transform', { status: FieldStatus }>;
  spreads: ReadonlyArray<{ id: string; bounds: { status: FieldStatus } }>;
  pages: ReadonlyArray<{ id: string; bounds: { status: FieldStatus }; name: { status: FieldStatus }; appliedMasterId: { status: FieldStatus }; appliedMasterName: { status: FieldStatus } }>;
  objects: ReadonlyArray<Record<'pageIds' | 'rawBounds' | 'transform' | 'visible' | 'hidden' | 'masterContext' | 'groupIds', { status: FieldStatus }> & { id: string }>;
  frames: ReadonlyArray<Record<'pageIds' | 'storyId' | 'styleIds' | 'previousFrameId' | 'nextFrameId', { status: FieldStatus }> & { id: string }>;
  stories: ReadonlyArray<Record<'name' | 'overset' | 'frameIds' | 'styleIds', { status: FieldStatus }> & { id: string }>;
  styles: ReadonlyArray<Record<'name' | 'basedOn', { status: FieldStatus }> & { id: string }>;
}): Array<Record<string, unknown>> {
  const fieldAvailability: Array<Record<string, unknown>> = [];
  const addField = (fieldId: string, status: FieldStatus, recordId?: string) => {
    const row: Record<string, unknown> = { fieldId, status };
    if (recordId !== undefined) row.recordId = recordId;
    if (status !== 'measured') row.reason = 'Field was not measured by the bounded UXP panel report.';
    fieldAvailability.push(row);
  };
  for (const key of ['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'] as const) addField(`coordinates.${key}`, ctx.coordinates[key].status);
  for (const row of ctx.spreads) addField('spread.bounds', row.bounds.status, row.id);
  for (const row of ctx.pages) {
    for (const key of ['bounds', 'name', 'appliedMasterId', 'appliedMasterName'] as const) addField(`page.${key}`, row[key].status, row.id);
  }
  for (const row of ctx.objects) for (const key of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'masterContext', 'groupIds'] as const) addField(`object.${key}`, row[key].status, row.id);
  for (const row of ctx.frames) for (const key of ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'] as const) addField(`frame.${key}`, row[key].status, row.id);
  for (const row of ctx.stories) {
    for (const key of ['name', 'overset', 'frameIds', 'styleIds'] as const) addField(`story.${key}`, row[key].status, row.id);
    addField('story.context', 'unknown', row.id);
  }
  for (const row of ctx.styles) for (const key of ['name', 'basedOn'] as const) addField(`style.${key}`, row[key].status, row.id);
  return fieldAvailability;
}

function buildCapabilityCoverage(requestedCapabilities: readonly string[]) {
  const requestedExtensionCapabilities = requestedCapabilities.filter(
    (c) => !CORE_CAPABILITIES.includes(c as (typeof CORE_CAPABILITIES)[number]),
  );
  return (['inspect-fonts', 'inspect-links', 'inspect-master-overrides'] as const).map((capability) => {
    const requested = requestedExtensionCapabilities.includes(capability);
    return {
      capability,
      status: requested ? ('unsupported' as const) : ('not-measured' as const),
      observedCount: 0,
      totalCount: null,
      reason: requested
        ? 'The inspector report does not provide a safely attributable record for this capability.'
        : 'This capability was not requested.',
    };
  });
}

function hasValidExtensionTopology(report: PanelReport, request: NativeInspectionExtensionRequest, expectedPath: string): boolean {
  const hasHostAndTarget = Boolean(request.nativeDocumentId) && report.host.name !== null && legacyTargetMatches(report, request, expectedPath);
  const hasSingleSpread = report.spreads.length === 1 && Boolean(report.spreads[0]) && report.pages.length > 0;
  if (!hasHostAndTarget || !hasSingleSpread) return false;
  const countsMatch =
    report.document.pageCount === report.pages.length &&
    report.document.spreadCount === report.spreads.length &&
    report.document.storyCount === report.stories.length;
  return countsMatch && hasConsistentPagesAndFrames(report) && hasValidStyleReferences(report);
}

function buildExtension(report: PanelReport, request: NativeInspectionExtensionRequest, expectedPath: string): unknown | undefined {
  if (!hasValidExtensionTopology(report, request, expectedPath)) return undefined;

  const spread = report.spreads[0]!;
  const styles = report.styles.map((style) => ({
    id: style.id, kind: style.kind, name: unavailable('not-measured'), basedOn: unavailable(),
  }));
  const spreads = [{ id: spread.id, type: 'document-spread' as const, pageCount: spread.pageIds.length, bounds: unavailable(), pageIds: spread.pageIds }];
  const pages = report.pages.map((page) => {
    const bounds = geometry(page.bounds);
    return {
      id: page.id, spreadId: spread.id, index: page.index, type: 'document-page' as const,
      bounds: bounds === null ? unavailable() : measured(bounds),
      name: unavailable('not-measured'),
      appliedMasterId: page.appliedMasterId === null ? unavailable() : measured(page.appliedMasterId),
      appliedMasterName: unavailable('not-measured'),
    };
  });
  const objects = report.textFrames.map((frame) => {
    const bounds = geometry(frame.bounds);
    return {
      id: frame.id, spreadId: spread.id, pageIds: unavailable(), kind: 'text-frame' as const,
      rawBounds: bounds === null ? unavailable() : measured(bounds),
      transform: unavailable(), geometryInterpretation: 'unknown' as const,
      visible: frame.visible === null ? unavailable() : measured(frame.visible),
      hidden: unavailable(), masterContext: unavailable(), groupIds: unavailable(),
    };
  });
  const frames = report.textFrames.map((frame) => ({
    id: frame.id, objectId: frame.id, spreadId: spread.id, pageIds: unavailable(),
    storyId: frame.storyId === null ? unavailable() : measured(frame.storyId),
    styleIds: frame.objectStyleId === null ? unavailable() : measured([frame.objectStyleId]),
    previousFrameId: measured(frame.previousFrameId), nextFrameId: measured(frame.nextFrameId),
  }));
  const stories = report.stories.map((story) => ({
    id: story.id, context: 'unknown' as const, name: unavailable(),
    overset: story.overset === null ? unavailable() : measured(story.overset),
    frameIds: measured(story.frameIds),
    styleIds: measured([...new Set([...story.paragraphStyleIds, ...story.characterStyleIds])].sort()),
  }));
  const collection = (count: number) => ({ observedCount: count, totalCount: count, completeness: 'complete' as const });
  const coordinates = {
    units: unavailable(), origin: unavailable(), referenceFrame: unavailable(),
    xAxisDirection: unavailable(), yAxisDirection: unavailable(), transform: unavailable(),
  };
  const fieldAvailability = buildFieldAvailabilityEntries({ coordinates, spreads, pages, objects, frames, stories, styles });
  const capabilityCoverage = buildCapabilityCoverage(request.capabilities);
  const baseTarget = {
    schemaVersion: request.schemaVersion, projectId: request.projectId,
    sourceArtifactId: request.sourceArtifactId, sourceSha256: request.sourceSha256,
    derivativeArtifactId: request.derivativeArtifactId, derivativeSha256: request.derivativeSha256,
    expectedIssuePlanId: request.expectedIssuePlanId, expectedIssuePlanVersion: request.expectedIssuePlanVersion,
    requestId: request.requestId, opaqueTargetId: request.opaqueTargetId, nativeDocumentId: request.nativeDocumentId,
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    provenance: 'host-reported-untrusted',
    requestedCapabilities: request.capabilities,
    baseInspection: {
      schemaVersion: SCHEMA_VERSION,
      target: baseTarget,
      request: { ...baseTarget, mode: 'inspect' as const, capabilities: [...CORE_CAPABILITIES] },
      provenance: {
        kind: 'host-observed',
        host: measured(report.host.name!),
        version: report.host.version === null ? unavailable('unknown') : measured(report.host.version),
        capabilities: ['inspect-read-only', ...CORE_CAPABILITIES],
      },
      coordinates,
      inspectionCompleteness: 'complete',
      unresolvedReferences: [],
      collections: {
        spreads: collection(spreads.length), pages: collection(pages.length), objects: collection(objects.length),
        frames: collection(frames.length), stories: collection(stories.length), styles: collection(styles.length),
      },
      spreads, pages, objects, frames, stories, styles, fieldAvailability,
      capturedAt: report.capturedAt,
      cursor: null,
    },
    capabilityCoverage,
    fieldAvailability: [],
    fonts: [],
    links: [],
    masterOverrides: [],
  };
}

function validateNormalizeEnvelopeParams(
  serializedRequest: string,
  observedDurationMs: number | undefined,
  maxBytes: number | undefined,
): { ok: true; request: A4InspectionRequest; byteLimit: number } | { ok: false; result: NativeInspectorReportNormalization } {
  const requestInput = parseJson(serializedRequest, MAX_REQUEST_BYTES);
  const parsedRequest = requestInput.ok ? A4NativeInspectionRequestSchema.safeParse(requestInput.value) : null;
  if (!parsedRequest?.success || parsedRequest.data.nativeDocumentId === undefined) {
    return { ok: false, result: { ok: false, reason: 'invalid-request' } };
  }
  const request = parsedRequest.data;
  const validDuration = typeof observedDurationMs === 'number' && Number.isFinite(observedDurationMs) && observedDurationMs >= 0;
  if (!validDuration) return { ok: false, result: { ok: false, reason: 'invalid-request' } };
  if (observedDurationMs >= request.limits.deadlineMs) return { ok: false, result: { ok: false, reason: 'deadline-exceeded' } };
  const byteLimit = maxBytes ?? request.limits.maxPayloadBytes;
  if (!Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > request.limits.maxPayloadBytes) {
    return { ok: false, result: { ok: false, reason: 'invalid-request' } };
  }
  return { ok: true, request, byteLimit };
}

function countNormalizedRecords(base: NativeInspectionExtension['baseInspection'], ext: NativeInspectionExtension): number {
  return [
    base.spreads.length, base.pages.length, base.objects.length, base.frames.length, base.stories.length, base.styles.length,
    base.unresolvedReferences.length, base.fieldAvailability.length, ext.capabilityCoverage.length,
    ext.fieldAvailability.length, ext.fonts.length, ext.links.length, ext.masterOverrides.length,
  ].reduce((total, count) => total + count, 0);
}

function validateSerializedPanelReport(
  serializedReport: string,
  request: A4InspectionRequest,
  byteLimit: number,
  expectedPath: string,
): { ok: true; report: PanelReport } | { ok: false; result: NativeInspectorReportNormalization } {
  const rawInput = parseJson(serializedReport, byteLimit);
  if (!rawInput.ok) {
    return { ok: false, result: { ok: false, reason: rawInput.reason === 'too-large' ? 'payload-limit-exceeded' : 'invalid-response' } };
  }
  const parsedReport = PanelReportSchema.safeParse(rawInput.value);
  if (!parsedReport.success) return { ok: false, result: { ok: false, reason: 'invalid-response' } };

  const validPath = typeof expectedPath === 'string' && expectedPath.length > 0 && expectedPath.length <= 2048;
  if (!validPath || !legacyTargetMatches(parsedReport.data, request, expectedPath)) {
    return { ok: false, result: { ok: false, reason: 'request-identity-mismatch' } };
  }
  const report = parsedReport.data;
  const rawCount = report.spreads.length + report.pages.length + report.textFrames.length + report.stories.length + report.styles.length + report.links.length;
  if (rawCount > Math.min(MAX_RAW_RECORDS, request.limits.maxRecords)) {
    return { ok: false, result: { ok: false, reason: 'record-limit-exceeded' } };
  }
  return { ok: true, report };
}

/**
 * Convert a serialized A4 panel claim into the existing strict native envelope.
 * The result remains explicitly untrusted; this function is not host attestation.
 * `observedDurationMs` is the caller-measured time from inspection dispatch until
 * the report was captured. It rejects late results; it cannot interrupt a
 * synchronous UXP host call that has not returned.
 */
export function normalizeNativeInspectorReport(
  serializedReport: string,
  serializedRequest: string,
  expectedPath: string,
  observedDurationMs: number | undefined,
  maxBytes?: number,
): NativeInspectorReportNormalization {
  const checked = validateNormalizeEnvelopeParams(serializedRequest, observedDurationMs, maxBytes);
  if (!checked.ok) return checked.result;
  const { request, byteLimit } = checked;

  const validatedReport = validateSerializedPanelReport(serializedReport, request, byteLimit, expectedPath);
  if (!validatedReport.ok) return validatedReport.result;

  const extension = buildExtension(validatedReport.report, request, expectedPath);
  if (extension === undefined) return { ok: false, reason: 'invalid-response' };
  const parsedExtension = safeParseNativeInspectionExtension(extension, request.limits.maxPayloadBytes);
  if (!parsedExtension.success) return { ok: false, reason: 'invalid-response' };
  const recordCount = countNormalizedRecords(parsedExtension.data.baseInspection, parsedExtension.data);
  if (recordCount > request.limits.maxRecords) return { ok: false, reason: 'record-limit-exceeded' };
  return { ok: true, envelope: parsedExtension.data, recordCount };
}
