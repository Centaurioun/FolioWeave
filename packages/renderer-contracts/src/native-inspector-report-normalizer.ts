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
  const [top, left, bottom, right] = bounds;
  if (top === undefined || left === undefined || bottom === undefined || right === undefined || right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function legacyTargetMatches(report: PanelReport, request: NativeInspectionExtensionRequest, expectedPath: string): boolean {
  const target = report.target;
  const expected = request;
  return target.projectId === expected.projectId &&
    target.sourceArtifactId === expected.sourceArtifactId && target.sourceSha256 === expected.sourceSha256 &&
    target.derivativeArtifactId === expected.derivativeArtifactId && target.derivativeSha256 === expected.derivativeSha256 &&
    target.issuePlanId === expected.expectedIssuePlanId && target.issuePlanVersion === expected.expectedIssuePlanVersion &&
    target.requestId === expected.requestId && target.expectedPath === expectedPath &&
    target.expectedNativeDocumentId === expected.nativeDocumentId &&
    report.document.id === expected.nativeDocumentId && report.document.fullName === expectedPath &&
    report.document.filePath === expectedPath && report.document.saved === true && report.document.modified === false;
}

function buildExtension(report: PanelReport, request: NativeInspectionExtensionRequest, expectedPath: string): unknown | undefined {
  if (!request.nativeDocumentId || report.host.name === null || !legacyTargetMatches(report, request, expectedPath) || report.spreads.length !== 1 || report.spreads[0] === undefined || report.pages.length === 0) return undefined;
  if (report.document.pageCount !== report.pages.length || report.document.spreadCount !== report.spreads.length || report.document.storyCount !== report.stories.length) return undefined;

  const spread = report.spreads[0];
  const pageIds = new Set(report.pages.map((page) => page.id));
  if (new Set(spread.pageIds).size !== spread.pageIds.length || spread.pageIds.length !== report.pages.length || spread.pageIds.some((id) => !pageIds.has(id))) return undefined;
  const spreadIndex = new Map(spread.pageIds.map((id, index) => [id, index]));
  if (report.pages.some((page) => spreadIndex.get(page.id) !== page.index)) return undefined;

  const frameIds = new Set(report.textFrames.map((frame) => frame.id));
  const storyIds = new Set(report.stories.map((story) => story.id));
  if (frameIds.size !== report.textFrames.length || storyIds.size !== report.stories.length) return undefined;
  const frameIdsByStory = new Map<string, string[]>();
  for (const frame of report.textFrames) {
    if (frame.storyId !== null) {
      if (!storyIds.has(frame.storyId)) return undefined;
      frameIdsByStory.set(frame.storyId, [...(frameIdsByStory.get(frame.storyId) ?? []), frame.id]);
    }
  }
  for (const story of report.stories) {
    const observedFrameIds = frameIdsByStory.get(story.id) ?? [];
    if (new Set(story.frameIds).size !== story.frameIds.length || story.frameIds.some((id) => !frameIds.has(id)) ||
        observedFrameIds.length !== story.frameIds.length || observedFrameIds.some((id) => !story.frameIds.includes(id))) return undefined;
  }

  const styles = report.styles.map((style) => ({
    id: style.id,
    kind: style.kind,
    name: unavailable('not-measured'),
    basedOn: unavailable(),
  }));
  const styleKindsById = new Map<string, PanelReport['styles'][number]['kind']>();
  for (const style of report.styles) {
    if (styleKindsById.has(style.id)) return undefined;
    styleKindsById.set(style.id, style.kind);
  }
  const storyStyleReferencesValid = (story: PanelReport['stories'][number]): boolean =>
    new Set(story.paragraphStyleIds).size === story.paragraphStyleIds.length &&
    new Set(story.characterStyleIds).size === story.characterStyleIds.length &&
    story.paragraphStyleIds.every((id) => styleKindsById.get(id) === 'paragraph') &&
    story.characterStyleIds.every((id) => styleKindsById.get(id) === 'character');
  if (report.textFrames.some((frame) => frame.objectStyleId !== null && styleKindsById.get(frame.objectStyleId) !== 'object') ||
      report.stories.some((story) => !storyStyleReferencesValid(story))) return undefined;
  const storyStyles = (story: PanelReport['stories'][number]) => {
    return measured([...new Set([...story.paragraphStyleIds, ...story.characterStyleIds])].sort());
  };

  const spreads = [{
    id: spread.id,
    type: 'document-spread' as const,
    pageCount: spread.pageIds.length,
    bounds: unavailable(),
    pageIds: spread.pageIds,
  }];
  const pages = report.pages.map((page) => {
    const bounds = geometry(page.bounds);
    return {
      id: page.id,
      spreadId: spread.id,
      index: page.index,
      type: 'document-page' as const,
      bounds: bounds === null ? unavailable() : measured(bounds),
      name: unavailable('not-measured'),
      appliedMasterId: page.appliedMasterId === null ? unavailable() : measured(page.appliedMasterId),
      appliedMasterName: unavailable('not-measured'),
    };
  });
  const objects = report.textFrames.map((frame) => {
    const bounds = geometry(frame.bounds);
    return {
      id: frame.id,
      spreadId: spread.id,
      pageIds: unavailable(),
      kind: 'text-frame' as const,
      rawBounds: bounds === null ? unavailable() : measured(bounds),
      transform: unavailable(),
      geometryInterpretation: 'unknown' as const,
      visible: frame.visible === null ? unavailable() : measured(frame.visible),
      hidden: unavailable(),
      masterContext: unavailable(),
      groupIds: unavailable(),
    };
  });
  const frames = report.textFrames.map((frame) => {
    return {
      id: frame.id,
      objectId: frame.id,
      spreadId: spread.id,
      pageIds: unavailable(),
      storyId: frame.storyId === null ? unavailable() : measured(frame.storyId),
      styleIds: frame.objectStyleId === null ? unavailable() : measured([frame.objectStyleId]),
      previousFrameId: measured(frame.previousFrameId),
      nextFrameId: measured(frame.nextFrameId),
    };
  });
  const stories = report.stories.map((story) => ({
    id: story.id,
    context: 'unknown' as const,
    name: unavailable(),
    overset: story.overset === null ? unavailable() : measured(story.overset),
    frameIds: measured(story.frameIds),
    styleIds: storyStyles(story),
  }));
  const collection = (count: number) => ({ observedCount: count, totalCount: count, completeness: 'complete' as const });
  const coordinates = {
    units: unavailable(), origin: unavailable(), referenceFrame: unavailable(),
    xAxisDirection: unavailable(), yAxisDirection: unavailable(), transform: unavailable(),
  };
  const fieldAvailability: Array<Record<string, unknown>> = [];
  const addField = (fieldId: string, status: FieldStatus, recordId?: string) => {
    const row: Record<string, unknown> = { fieldId, status };
    if (recordId !== undefined) row.recordId = recordId;
    if (status !== 'measured') row.reason = 'Field was not measured by the bounded UXP panel report.';
    fieldAvailability.push(row);
  };
  for (const key of ['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'] as const) addField(`coordinates.${key}`, coordinates[key].status);
  for (const row of spreads) addField('spread.bounds', row.bounds.status, row.id);
  for (const row of pages) {
    addField('page.bounds', row.bounds.status, row.id);
    addField('page.name', row.name.status, row.id);
    addField('page.appliedMasterId', row.appliedMasterId.status, row.id);
    addField('page.appliedMasterName', row.appliedMasterName.status, row.id);
  }
  for (const row of objects) for (const key of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'masterContext', 'groupIds'] as const) addField(`object.${key}`, row[key].status, row.id);
  for (const row of frames) for (const key of ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'] as const) addField(`frame.${key}`, row[key].status, row.id);
  for (const row of stories) {
    for (const key of ['name', 'overset', 'frameIds', 'styleIds'] as const) addField(`story.${key}`, row[key].status, row.id);
    addField('story.context', 'unknown', row.id);
  }
  for (const row of styles) for (const key of ['name', 'basedOn'] as const) addField(`style.${key}`, row[key].status, row.id);

  const requestedExtensionCapabilities = request.capabilities.filter((capability) => !CORE_CAPABILITIES.includes(capability as (typeof CORE_CAPABILITIES)[number]));
  const capabilityCoverage = (['inspect-fonts', 'inspect-links', 'inspect-master-overrides'] as const).map((capability) => {
    const requested = requestedExtensionCapabilities.includes(capability);
    return {
      capability,
      status: requested ? 'unsupported' as const : 'not-measured' as const,
      observedCount: 0,
      totalCount: null,
      reason: requested
        ? 'The inspector report does not provide a safely attributable record for this capability.'
        : 'This capability was not requested.',
    };
  });
  const baseTarget = {
    schemaVersion: request.schemaVersion,
    projectId: request.projectId,
    sourceArtifactId: request.sourceArtifactId,
    sourceSha256: request.sourceSha256,
    derivativeArtifactId: request.derivativeArtifactId,
    derivativeSha256: request.derivativeSha256,
    expectedIssuePlanId: request.expectedIssuePlanId,
    expectedIssuePlanVersion: request.expectedIssuePlanVersion,
    requestId: request.requestId,
    opaqueTargetId: request.opaqueTargetId,
    nativeDocumentId: request.nativeDocumentId,
  };
  const baseRequest = { ...baseTarget, mode: 'inspect' as const, capabilities: [...CORE_CAPABILITIES] };
  const version = report.host.version === null ? unavailable('unknown') : measured(report.host.version);
  return {
    schemaVersion: SCHEMA_VERSION,
    provenance: 'host-reported-untrusted',
    requestedCapabilities: request.capabilities,
    baseInspection: {
      schemaVersion: SCHEMA_VERSION,
      target: baseTarget,
      request: baseRequest,
      provenance: {
        kind: 'host-observed',
        host: measured(report.host.name!),
        version,
        capabilities: ['inspect-read-only', ...CORE_CAPABILITIES],
      },
      coordinates,
      inspectionCompleteness: 'complete',
      unresolvedReferences: [],
      collections: {
        spreads: collection(spreads.length), pages: collection(pages.length), objects: collection(objects.length),
        frames: collection(frames.length), stories: collection(stories.length), styles: collection(styles.length),
      },
      spreads,
      pages,
      objects,
      frames,
      stories,
      styles,
      fieldAvailability,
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
  const requestInput = parseJson(serializedRequest, MAX_REQUEST_BYTES);
  if (!requestInput.ok) return { ok: false, reason: 'invalid-request' };
  const parsedRequest = A4NativeInspectionRequestSchema.safeParse(requestInput.value);
  if (!parsedRequest.success || parsedRequest.data.nativeDocumentId === undefined) return { ok: false, reason: 'invalid-request' };
  const request = parsedRequest.data;
  if (typeof observedDurationMs !== 'number' || !Number.isFinite(observedDurationMs) || observedDurationMs < 0) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (observedDurationMs >= request.limits.deadlineMs) return { ok: false, reason: 'deadline-exceeded' };
  const byteLimit = maxBytes ?? request.limits.maxPayloadBytes;
  if (!Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > request.limits.maxPayloadBytes) return { ok: false, reason: 'invalid-request' };
  const rawInput = parseJson(serializedReport, byteLimit);
  if (!rawInput.ok) return { ok: false, reason: rawInput.reason === 'too-large' ? 'payload-limit-exceeded' : 'invalid-response' };
  const parsedReport = PanelReportSchema.safeParse(rawInput.value);
  if (!parsedReport.success) return { ok: false, reason: 'invalid-response' };
  if (typeof expectedPath !== 'string' || expectedPath.length === 0 || expectedPath.length > 2048 || !legacyTargetMatches(parsedReport.data, request, expectedPath)) {
    return { ok: false, reason: 'request-identity-mismatch' };
  }
  const rawRecordCount = parsedReport.data.spreads.length + parsedReport.data.pages.length + parsedReport.data.textFrames.length +
    parsedReport.data.stories.length + parsedReport.data.styles.length + parsedReport.data.links.length;
  if (rawRecordCount > Math.min(MAX_RAW_RECORDS, request.limits.maxRecords)) return { ok: false, reason: 'record-limit-exceeded' };
  const extension = buildExtension(parsedReport.data, request, expectedPath);
  if (extension === undefined) return { ok: false, reason: 'invalid-response' };
  const parsedExtension = safeParseNativeInspectionExtension(extension, request.limits.maxPayloadBytes);
  if (!parsedExtension.success) return { ok: false, reason: 'invalid-response' };
  const base = parsedExtension.data.baseInspection;
  const recordCount = [
    base.spreads.length, base.pages.length, base.objects.length, base.frames.length, base.stories.length, base.styles.length,
    base.unresolvedReferences.length, base.fieldAvailability.length, parsedExtension.data.capabilityCoverage.length,
    parsedExtension.data.fieldAvailability.length, parsedExtension.data.fonts.length, parsedExtension.data.links.length,
    parsedExtension.data.masterOverrides.length,
  ].reduce((total, count) => total + count, 0);
  if (recordCount > request.limits.maxRecords) return { ok: false, reason: 'record-limit-exceeded' };
  return { ok: true, envelope: parsedExtension.data, recordCount };
}
