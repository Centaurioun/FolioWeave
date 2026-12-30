import { z } from 'zod';
import {
  NativeInspectionEnvelopeBaseSchema,
  type NativeFieldValue,
  type NativeFrameRecord,
  type NativeObjectRecord,
  type NativePageRecord,
  type NativeSpreadRecord,
  type NativeStoryRecord,
  type NativeStyleRecord,
} from '../native-inspection-schemas.ts';

export type EnvelopeBase = z.infer<typeof NativeInspectionEnvelopeBaseSchema>;
export type CollectionName = 'spreads' | 'pages' | 'objects' | 'frames' | 'stories' | 'styles';
export type UnresolvedReference = EnvelopeBase['unresolvedReferences'][number];

export interface EnvelopeIndexes {
  spreads: Map<string, NativeSpreadRecord>;
  pages: Map<string, NativePageRecord>;
  objects: Map<string, NativeObjectRecord>;
  frames: Map<string, NativeFrameRecord>;
  stories: Map<string, NativeStoryRecord>;
  styles: Map<string, NativeStyleRecord>;
}

export interface ValidationState {
  envelope: EnvelopeBase;
  indexes: EnvelopeIndexes;
  unresolvedReferences: UnresolvedReference[];
  ctx: z.RefinementCtx;
}

export interface LinkListSpec {
  sourceCollection: CollectionName;
  sourceId: string;
  field: string;
  path: (string | number)[];
  values: readonly string[];
  targetCollection: CollectionName;
  target: Map<string, unknown>;
}

export interface MissingReferenceSpec {
  sourceCollection: CollectionName;
  sourceId: string;
  field: string;
  path: (string | number)[];
  targetCollection: CollectionName;
  targetId: string;
  message: string;
}

export interface CandidatePagesSpec {
  sourceCollection: CollectionName;
  sourceId: string;
  index: number;
  spreadId: string;
  candidatePages: readonly string[];
}

export function addIssue(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: 'custom', path, message });
}

export function measuredStrings(field: NativeFieldValue | undefined): string[] | undefined {
  if (field?.status !== 'measured' || !Array.isArray(field.value)) return undefined;
  return field.value.every((value) => typeof value === 'string') ? (field.value as string[]) : undefined;
}

export function measuredString(field: NativeFieldValue): string | undefined {
  return field.status === 'measured' && typeof field.value === 'string' ? field.value : undefined;
}

export function indexById<T extends { id: string }>(
  name: string,
  rows: ReadonlyArray<T>,
  ctx: z.RefinementCtx,
): Map<string, T> {
  const result = new Map<string, T>();
  rows.forEach((row, i) => {
    if (result.has(row.id)) addIssue(ctx, [name, i, 'id'], `Duplicate ${name} ID.`);
    else result.set(row.id, row);
  });
  return result;
}

export function recordMissingReference(state: ValidationState, spec: MissingReferenceSpec): void {
  if (state.envelope.collections[spec.targetCollection].completeness === 'complete') {
    addIssue(state.ctx, spec.path, spec.message);
    return;
  }
  state.unresolvedReferences.push({
    sourceCollection: spec.sourceCollection,
    sourceId: spec.sourceId,
    field: spec.field,
    targetCollection: spec.targetCollection,
    targetId: spec.targetId,
  });
}

export function checkLinkList(state: ValidationState, spec: LinkListSpec): void {
  const seen = new Set<string>();
  spec.values.forEach((id, i) => {
    if (!spec.target.has(id)) {
      recordMissingReference(state, {
        sourceCollection: spec.sourceCollection,
        sourceId: spec.sourceId,
        field: spec.field,
        path: [...spec.path, i],
        targetCollection: spec.targetCollection,
        targetId: id,
        message: `Dangling reference: ${id}`,
      });
    }
    if (seen.has(id)) addIssue(state.ctx, [...spec.path, i], `Duplicate reference: ${id}`);
    seen.add(id);
  });
}

export function validateCandidatePages(state: ValidationState, spec: CandidatePagesSpec): void {
  const path: (string | number)[] = [spec.sourceCollection, spec.index, 'pageIds'];
  checkLinkList(state, {
    sourceCollection: spec.sourceCollection,
    sourceId: spec.sourceId,
    field: 'pageIds',
    path,
    values: spec.candidatePages,
    targetCollection: 'pages',
    target: state.indexes.pages,
  });
  for (const id of spec.candidatePages) {
    const page = state.indexes.pages.get(id);
    if (page !== undefined && page.spreadId !== spec.spreadId) {
      addIssue(state.ctx, path, `Mismatched candidate page: ${id}`);
    }
  }
}

function buildGroupIndegrees(
  objects: ReadonlyArray<NativeObjectRecord>,
  groupEdges: ReadonlyMap<string, string[]>,
): Map<string, number> {
  const indegree = new Map<string, number>(objects.map((object) => [object.id, 0]));
  for (const groupIds of groupEdges.values()) {
    for (const groupId of groupIds) {
      const current = indegree.get(groupId);
      if (current !== undefined) indegree.set(groupId, current + 1);
    }
  }
  return indegree;
}

function releaseGroupNeighbors(
  groupIds: readonly string[],
  indegree: Map<string, number>,
  roots: string[],
): void {
  for (const groupId of groupIds) {
    const degree = indegree.get(groupId);
    if (degree === undefined) continue;
    const nextDegree = degree - 1;
    indegree.set(groupId, nextDegree);
    if (nextDegree === 0) roots.push(groupId);
  }
}

export function validateGroupContainmentAcyclicity(
  objects: ReadonlyArray<NativeObjectRecord>,
  groupEdges: ReadonlyMap<string, string[]>,
  ctx: z.RefinementCtx,
): void {
  const indegree = buildGroupIndegrees(objects, groupEdges);
  const roots = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  let visited = 0;
  while (roots.length > 0) {
    const id = roots.pop()!;
    visited += 1;
    releaseGroupNeighbors(groupEdges.get(id) ?? [], indegree, roots);
  }
  if (visited !== objects.length) {
    addIssue(ctx, ['objects'], 'Group containment links must form an acyclic graph.');
  }
}

function traceFrameThread(
  startFrame: NativeFrameRecord,
  frameIndex: ReadonlyMap<string, NativeFrameRecord>,
  threadState: Map<string, 1 | 2>,
): boolean {
  const path: string[] = [];
  let current: NativeFrameRecord | undefined = startFrame;
  let hasCycle = false;
  while (current && threadState.get(current.id) !== 2) {
    if (threadState.get(current.id) === 1) {
      hasCycle = true;
      break;
    }
    threadState.set(current.id, 1);
    path.push(current.id);
    const nextId = measuredString(current.nextFrameId);
    current = nextId ? frameIndex.get(nextId) : undefined;
  }
  for (const id of path) threadState.set(id, 2);
  return hasCycle;
}

export function validateThreadCycles(
  frames: ReadonlyArray<NativeFrameRecord>,
  frameIndex: ReadonlyMap<string, NativeFrameRecord>,
  ctx: z.RefinementCtx,
): void {
  const threadState = new Map<string, 1 | 2>();
  for (const frame of frames) {
    if (threadState.get(frame.id) === 2) continue;
    if (traceFrameThread(frame, frameIndex, threadState)) {
      addIssue(ctx, ['frames'], 'Thread links cannot contain cycles.');
    }
  }
}

type CoverageMap = Map<string, NativeFieldValue['status']>;

const COORDINATE_FIELDS = ['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'] as const;
const OBJECT_FIELDS = ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'masterContext', 'groupIds'] as const;
const FRAME_FIELDS = ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'] as const;
const STORY_FIELDS = ['name', 'overset', 'frameIds', 'styleIds'] as const;
const STYLE_FIELDS = ['name', 'basedOn'] as const;

function setCoverage(map: CoverageMap, fieldId: string, recordId: string | undefined, status: NativeFieldValue['status']): void {
  map.set(`${fieldId}:${recordId ?? ''}`, status);
}

function addRecordFieldsCoverage<T extends { id: string }>(
  map: CoverageMap,
  prefix: string,
  rows: ReadonlyArray<T>,
  fields: ReadonlyArray<keyof T & string>,
): void {
  for (const row of rows) {
    for (const fieldId of fields) {
      const value = row[fieldId] as unknown as NativeFieldValue;
      setCoverage(map, `${prefix}.${fieldId}`, row.id, value.status);
    }
  }
}

function addPageCoverage(map: CoverageMap, pages: ReadonlyArray<NativePageRecord>): void {
  for (const row of pages) {
    setCoverage(map, 'page.bounds', row.id, row.bounds.status);
    if (row.name !== undefined) setCoverage(map, 'page.name', row.id, row.name.status);
    if (row.appliedMasterId !== undefined) setCoverage(map, 'page.appliedMasterId', row.id, row.appliedMasterId.status);
    if (row.appliedMasterName !== undefined) setCoverage(map, 'page.appliedMasterName', row.id, row.appliedMasterName.status);
  }
}

export function collectExpectedFieldCoverage(envelope: EnvelopeBase): CoverageMap {
  const coverageStatuses: CoverageMap = new Map();
  for (const fieldId of COORDINATE_FIELDS) {
    setCoverage(coverageStatuses, `coordinates.${fieldId}`, undefined, envelope.coordinates[fieldId].status);
  }
  for (const row of envelope.spreads) setCoverage(coverageStatuses, 'spread.bounds', row.id, row.bounds.status);
  addPageCoverage(coverageStatuses, envelope.pages);
  addRecordFieldsCoverage(coverageStatuses, 'object', envelope.objects, OBJECT_FIELDS);
  addRecordFieldsCoverage(coverageStatuses, 'frame', envelope.frames, FRAME_FIELDS);
  addRecordFieldsCoverage(coverageStatuses, 'story', envelope.stories, STORY_FIELDS);
  for (const row of envelope.stories) {
    setCoverage(coverageStatuses, 'story.context', row.id, row.context === 'unknown' ? 'unknown' : 'measured');
  }
  addRecordFieldsCoverage(coverageStatuses, 'style', envelope.styles, STYLE_FIELDS);
  return coverageStatuses;
}

interface FieldAvailabilityContext {
  mapsByPrefix: Readonly<Record<string, Map<string, unknown>>>;
  coverageStatuses: ReadonlyMap<string, NativeFieldValue['status']>;
  coverageKeys: Set<string>;
  ctx: z.RefinementCtx;
}

function validateFieldAvailabilityEntry(
  field: EnvelopeBase['fieldAvailability'][number],
  index: number,
  availCtx: FieldAvailabilityContext,
): void {
  const { mapsByPrefix, coverageStatuses, coverageKeys, ctx } = availCtx;
  const key = `${field.fieldId}:${field.recordId ?? ''}`;
  if (coverageKeys.has(key)) addIssue(ctx, ['fieldAvailability', index], 'Duplicate field availability entry.');
  coverageKeys.add(key);

  const prefix = field.fieldId.split('.')[0]!;
  const expectedMap = mapsByPrefix[prefix];
  if (expectedMap && (!field.recordId || !expectedMap.has(field.recordId))) {
    addIssue(ctx, ['fieldAvailability', index, 'recordId'], 'Missing or mismatched record ID for field availability.');
  }
  if (!expectedMap && field.recordId) {
    addIssue(ctx, ['fieldAvailability', index, 'recordId'], 'Global coordinate coverage cannot name a record ID.');
  }
  if (coverageStatuses.get(key) !== field.status) {
    addIssue(ctx, ['fieldAvailability', index, 'status'], 'Field availability status disagrees with the field record.');
  }
  if (field.status !== 'measured' && !field.reason) {
    addIssue(ctx, ['fieldAvailability', index, 'reason'], 'Unknown, unsupported, and not-measured coverage requires a reason.');
  }
  if (field.status === 'measured' && field.reason) {
    addIssue(ctx, ['fieldAvailability', index, 'reason'], 'Measured coverage cannot carry an uncertainty reason.');
  }
}

export function validateFieldAvailabilityCoverage(state: ValidationState): void {
  const coverageKeys = new Set<string>();
  const coverageStatuses = collectExpectedFieldCoverage(state.envelope);
  const availCtx: FieldAvailabilityContext = {
    mapsByPrefix: {
      spread: state.indexes.spreads,
      page: state.indexes.pages,
      object: state.indexes.objects,
      frame: state.indexes.frames,
      story: state.indexes.stories,
      style: state.indexes.styles,
    },
    coverageStatuses,
    coverageKeys,
    ctx: state.ctx,
  };
  state.envelope.fieldAvailability.forEach((field, index) => {
    validateFieldAvailabilityEntry(field, index, availCtx);
  });
  for (const key of coverageStatuses.keys()) {
    if (!coverageKeys.has(key)) {
      addIssue(state.ctx, ['fieldAvailability'], `Missing field availability coverage: ${key}`);
    }
  }
}
