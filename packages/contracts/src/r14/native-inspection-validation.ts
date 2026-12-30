import { z } from 'zod';
import {
  NativeInspectionEnvelopeBaseSchema,
  NativeMatrixSchema,
  type NativeFieldValue,
  type NativeFrameRecord,
  type NativeObjectRecord,
  type NativePageRecord,
  type NativeSpreadRecord,
  type NativeStoryRecord,
  type NativeStyleRecord,
  type NativeTarget,
} from './native-inspection-schemas.ts';

type EnvelopeBase = z.infer<typeof NativeInspectionEnvelopeBaseSchema>;
type CollectionName = 'spreads' | 'pages' | 'objects' | 'frames' | 'stories' | 'styles';
type UnresolvedReference = EnvelopeBase['unresolvedReferences'][number];

interface EnvelopeIndexes {
  spreads: Map<string, NativeSpreadRecord>;
  pages: Map<string, NativePageRecord>;
  objects: Map<string, NativeObjectRecord>;
  frames: Map<string, NativeFrameRecord>;
  stories: Map<string, NativeStoryRecord>;
  styles: Map<string, NativeStyleRecord>;
}

const IDENTITY_FIELDS: ReadonlyArray<keyof NativeTarget> = [
  'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId',
  'derivativeSha256', 'expectedIssuePlanId', 'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId', 'nativeDocumentId',
];

function measuredStrings(field: NativeFieldValue | undefined): string[] | undefined {
  return field?.status === 'measured' && Array.isArray(field.value) && field.value.every((value) => typeof value === 'string')
    ? field.value as string[]
    : undefined;
}

function measuredString(field: NativeFieldValue): string | undefined {
  return field.status === 'measured' && typeof field.value === 'string' ? field.value : undefined;
}

function indexById<T extends { id: string }>(
  name: string,
  rows: ReadonlyArray<T>,
  ctx: z.RefinementCtx,
): Map<string, T> {
  const result = new Map<string, T>();
  rows.forEach((row, i) => {
    if (result.has(row.id)) ctx.addIssue({ code: 'custom', path: [name, i, 'id'], message: `Duplicate ${name} ID.` });
    else result.set(row.id, row);
  });
  return result;
}

function checkLinkList(
  envelope: EnvelopeBase,
  unresolvedReferences: UnresolvedReference[],
  ctx: z.RefinementCtx,
  sourceCollection: CollectionName,
  sourceId: string,
  field: string,
  path: (string | number)[],
  values: readonly string[],
  targetCollection: CollectionName,
  target: Map<string, unknown>,
): void {
  const seen = new Set<string>();
  values.forEach((id, i) => {
    if (!target.has(id)) {
      if (envelope.collections[targetCollection].completeness === 'complete') {
        ctx.addIssue({ code: 'custom', path: [...path, i], message: `Dangling reference: ${id}` });
      } else {
        unresolvedReferences.push({ sourceCollection, sourceId, field, targetCollection, targetId: id });
      }
    }
    if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [...path, i], message: `Duplicate reference: ${id}` });
    seen.add(id);
  });
}

function validateIdentityAndCollectionSummary(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  if (IDENTITY_FIELDS.some((field) => envelope.target[field] !== envelope.request[field])) {
    ctx.addIssue({ code: 'custom', path: ['request'], message: 'IDENTITY_MISMATCH: request identity differs from the target.' });
  }
  if (envelope.provenance.kind === 'mock' && envelope.target.nativeDocumentId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['target', 'nativeDocumentId'], message: 'Mock inspection cannot claim a native document identifier.' });
  }
  if (envelope.request.capabilities.some((c) => !envelope.provenance.capabilities.includes(c))) {
    ctx.addIssue({ code: 'custom', path: ['request', 'capabilities'], message: 'UNSUPPORTED_CAPABILITY: response omits a requested capability.' });
  }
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
}

function validateSpreadsAndPages(
  envelope: EnvelopeBase,
  indexes: EnvelopeIndexes,
  unresolvedReferences: UnresolvedReference[],
  ctx: z.RefinementCtx,
): void {
  const pageIdsBySpread = new Map<string, Set<string>>();
  for (const spread of envelope.spreads) {
    checkLinkList(envelope, unresolvedReferences, ctx, 'spreads', spread.id, 'pageIds', ['spreads', spread.id, 'pageIds'], spread.pageIds, 'pages', indexes.pages);
    pageIdsBySpread.set(spread.id, new Set(spread.pageIds));
    const declaredIndex = new Map(spread.pageIds.map((id, index) => [id, index]));
    const spreadPages = spread.pageIds.map((id) => indexes.pages.get(id)).filter((page): page is NonNullable<typeof page> => !!page);
    if (spread.pageCount !== spread.pageIds.length || (envelope.collections.pages.completeness === 'complete' && spreadPages.length !== spread.pageIds.length)) {
      ctx.addIssue({ code: 'custom', path: ['spreads', spread.id, 'pageCount'], message: 'Spread pageCount must equal its declared page links.' });
    }
    if (spreadPages.some((page) => page.index !== declaredIndex.get(page.id) || page.spreadId !== spread.id || page.type !== (spread.type === 'master-spread' ? 'master-page' : 'document-page'))) {
      ctx.addIssue({ code: 'custom', path: ['spreads', spread.id, 'pageIds'], message: 'Spread page links must match page ownership, kind, and stable zero-based order.' });
    }
  }
  envelope.pages.forEach((page, i) => {
    if (!indexes.spreads.has(page.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['pages', i, 'spreadId'], message: 'Page references an unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'pages', sourceId: page.id, field: 'spreadId', targetCollection: 'spreads', targetId: page.spreadId });
    } else if (!pageIdsBySpread.get(page.spreadId)?.has(page.id)) {
      ctx.addIssue({ code: 'custom', path: ['pages', i, 'spreadId'], message: 'Page/spread links must agree.' });
    }
  });
}

function validateGroupContainmentAcyclicity(
  objects: ReadonlyArray<NativeObjectRecord>,
  groupEdges: ReadonlyMap<string, string[]>,
  ctx: z.RefinementCtx,
): void {
  const groupIndegree = new Map<string, number>(objects.map((object) => [object.id, 0]));
  for (const groupIds of groupEdges.values()) {
    for (const groupId of groupIds) {
      if (groupIndegree.has(groupId)) groupIndegree.set(groupId, groupIndegree.get(groupId)! + 1);
    }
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
  if (visitedGroupNodes !== objects.length) {
    ctx.addIssue({ code: 'custom', path: ['objects'], message: 'Group containment links must form an acyclic graph.' });
  }
}

function validateObjectsAndGroupGraph(
  envelope: EnvelopeBase,
  indexes: EnvelopeIndexes,
  unresolvedReferences: UnresolvedReference[],
  ctx: z.RefinementCtx,
): void {
  const groupEdges = new Map<string, string[]>();
  envelope.objects.forEach((object, i) => {
    if (!indexes.spreads.has(object.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['objects', i, 'spreadId'], message: 'Unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'objects', sourceId: object.id, field: 'spreadId', targetCollection: 'spreads', targetId: object.spreadId });
    }
    const candidatePages = measuredStrings(object.pageIds);
    if (candidatePages) {
      checkLinkList(envelope, unresolvedReferences, ctx, 'objects', object.id, 'pageIds', ['objects', i, 'pageIds'], candidatePages, 'pages', indexes.pages);
      for (const id of candidatePages) {
        if (indexes.pages.has(id) && indexes.pages.get(id)?.spreadId !== object.spreadId) {
          ctx.addIssue({ code: 'custom', path: ['objects', i, 'pageIds'], message: `Mismatched candidate page: ${id}` });
        }
      }
    }
    if (object.transform.status === 'measured' && !NativeMatrixSchema.safeParse(object.transform.value).success) {
      ctx.addIssue({ code: 'custom', path: ['objects', i, 'transform'], message: 'Measured object transform must be a finite affine matrix.' });
    }
    if ((object.visible.status === 'measured' && typeof object.visible.value !== 'boolean') || (object.hidden.status === 'measured' && typeof object.hidden.value !== 'boolean')) {
      ctx.addIssue({ code: 'custom', path: ['objects', i], message: 'Measured visibility values must be boolean.' });
    }
    const groups = measuredStrings(object.groupIds);
    if (groups) {
      groupEdges.set(object.id, groups);
      checkLinkList(envelope, unresolvedReferences, ctx, 'objects', object.id, 'groupIds', ['objects', i, 'groupIds'], groups, 'objects', indexes.objects);
      for (const groupId of groups) {
        const group = indexes.objects.get(groupId);
        if (groupId === object.id || (group !== undefined && group.kind !== 'group')) {
          ctx.addIssue({ code: 'custom', path: ['objects', i, 'groupIds'], message: 'Group references must point to a different group object.' });
        } else if (group && group.spreadId !== object.spreadId) {
          ctx.addIssue({ code: 'custom', path: ['objects', i, 'groupIds'], message: 'Containing groups must belong to the same spread.' });
        }
      }
    }
  });
  validateGroupContainmentAcyclicity(envelope.objects, groupEdges, ctx);
}

function validateFrameThreading(
  envelope: EnvelopeBase,
  indexes: EnvelopeIndexes,
  frameStory: ReadonlyMap<string, string>,
  unresolvedReferences: UnresolvedReference[],
  frame: NativeFrameRecord,
  index: number,
  storyId: string | undefined,
  ctx: z.RefinementCtx,
): void {
  for (const [field, linkedValue] of [['previousFrameId', frame.previousFrameId], ['nextFrameId', frame.nextFrameId]] as const) {
    const linkedId = measuredString(linkedValue);
    if (!linkedId) continue;
    const peer = indexes.frames.get(linkedId);
    const reciprocal = peer ? measuredString(field === 'nextFrameId' ? peer.previousFrameId : peer.nextFrameId) : undefined;
    if (!peer) {
      if (envelope.collections.frames.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', index, field], message: 'Thread reference must resolve.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field, targetCollection: 'frames', targetId: linkedId });
    } else if (reciprocal !== frame.id) {
      ctx.addIssue({ code: 'custom', path: ['frames', index, field], message: 'Thread reference must be reciprocal.' });
    }
    if (peer && frameStory.get(peer.id) !== storyId) {
      ctx.addIssue({ code: 'custom', path: ['frames', index, field], message: 'Threaded frames must belong to the same measured story.' });
    }
  }
}

function validateFramesAndResolveStoryMap(
  envelope: EnvelopeBase,
  indexes: EnvelopeIndexes,
  unresolvedReferences: UnresolvedReference[],
  ctx: z.RefinementCtx,
): Map<string, string> {
  const frameStory = new Map<string, string>();
  for (const [i, frame] of envelope.frames.entries()) {
    const storyId = measuredString(frame.storyId);
    if (storyId) {
      if (!indexes.stories.has(storyId)) {
        if (envelope.collections.stories.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'storyId'], message: 'Unknown story.' });
        else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'storyId', targetCollection: 'stories', targetId: storyId });
      } else {
        frameStory.set(frame.id, storyId);
      }
    }
  }
  envelope.frames.forEach((frame, i) => {
    const object = indexes.objects.get(frame.objectId);
    if (!object) {
      if (envelope.collections.objects.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'objectId'], message: 'Unknown object.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'objectId', targetCollection: 'objects', targetId: frame.objectId });
    } else if (object.kind !== 'text-frame' || object.spreadId !== frame.spreadId) {
      ctx.addIssue({ code: 'custom', path: ['frames', i, 'objectId'], message: 'Frame owner must be a text-frame object on the same spread.' });
    }
    if (!indexes.spreads.has(frame.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'spreadId'], message: 'Unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'spreadId', targetCollection: 'spreads', targetId: frame.spreadId });
    }
    const candidatePages = measuredStrings(frame.pageIds);
    if (candidatePages) {
      checkLinkList(envelope, unresolvedReferences, ctx, 'frames', frame.id, 'pageIds', ['frames', i, 'pageIds'], candidatePages, 'pages', indexes.pages);
      for (const id of candidatePages) {
        if (indexes.pages.has(id) && indexes.pages.get(id)?.spreadId !== frame.spreadId) {
          ctx.addIssue({ code: 'custom', path: ['frames', i, 'pageIds'], message: `Mismatched candidate page: ${id}` });
        }
      }
    }
    const objectPages = measuredStrings(object?.pageIds);
    if (candidatePages && objectPages && (candidatePages.length !== objectPages.length || candidatePages.some((id) => !objectPages.includes(id)))) {
      ctx.addIssue({ code: 'custom', path: ['frames', i, 'pageIds'], message: 'Measured frame and owner page candidates must agree.' });
    }
    const storyId = frameStory.get(frame.id);
    const ownerFrameIds = storyId ? measuredStrings(indexes.stories.get(storyId)?.frameIds) : undefined;
    if (storyId && ownerFrameIds && !ownerFrameIds.includes(frame.id)) {
      ctx.addIssue({ code: 'custom', path: ['frames', i, 'storyId'], message: 'Measured story/frame membership must agree in both directions.' });
    }
    const frameStyles = measuredStrings(frame.styleIds);
    if (frameStyles) checkLinkList(envelope, unresolvedReferences, ctx, 'frames', frame.id, 'styleIds', ['frames', i, 'styleIds'], frameStyles, 'styles', indexes.styles);
    validateFrameThreading(envelope, indexes, frameStory, unresolvedReferences, frame, i, storyId, ctx);
  });
  return frameStory;
}

function validateThreadCycles(
  frames: ReadonlyArray<NativeFrameRecord>,
  frameIndex: ReadonlyMap<string, NativeFrameRecord>,
  ctx: z.RefinementCtx,
): void {
  const threadState = new Map<string, 1 | 2>();
  for (const frame of frames) {
    if (threadState.get(frame.id) === 2) continue;
    const path: string[] = [];
    let current: NativeFrameRecord | undefined = frame;
    while (current && threadState.get(current.id) !== 2) {
      if (threadState.get(current.id) === 1) { ctx.addIssue({ code: 'custom', path: ['frames'], message: 'Thread links cannot contain cycles.' }); break; }
      threadState.set(current.id, 1);
      path.push(current.id);
      const nextId = measuredString(current.nextFrameId);
      current = nextId ? frameIndex.get(nextId) : undefined;
    }
    for (const id of path) threadState.set(id, 2);
  }
}

function validateStoriesStylesAndThreadCycles(
  envelope: EnvelopeBase,
  indexes: EnvelopeIndexes,
  frameStory: ReadonlyMap<string, string>,
  unresolvedReferences: UnresolvedReference[],
  ctx: z.RefinementCtx,
): void {
  envelope.stories.forEach((story, i) => {
    const storyFrames = measuredStrings(story.frameIds);
    if (storyFrames) checkLinkList(envelope, unresolvedReferences, ctx, 'stories', story.id, 'frameIds', ['stories', i, 'frameIds'], storyFrames, 'frames', indexes.frames);
    const storyStyles = measuredStrings(story.styleIds);
    if (storyStyles) checkLinkList(envelope, unresolvedReferences, ctx, 'stories', story.id, 'styleIds', ['stories', i, 'styleIds'], storyStyles, 'styles', indexes.styles);
    if (storyFrames) {
      for (const frameId of storyFrames) {
        const measuredStoryId = frameStory.get(frameId);
        if (measuredStoryId !== undefined && measuredStoryId !== story.id) {
          ctx.addIssue({ code: 'custom', path: ['stories', i, 'frameIds'], message: 'Measured story/frame references must agree.' });
        }
      }
    }
    if (story.context === 'document-active') {
      const hasObservedActiveTextFrame = storyFrames?.some((frameId) => {
        const frame = indexes.frames.get(frameId);
        const object = frame ? indexes.objects.get(frame.objectId) : undefined;
        const spread = frame ? indexes.spreads.get(frame.spreadId) : undefined;
        return frame !== undefined && frameStory.get(frame.id) === story.id &&
          object?.kind === 'text-frame' && object.visible.status === 'measured' && object.visible.value === true &&
          object.hidden.status === 'measured' && object.hidden.value === false &&
          spread?.type === 'document-spread';
      }) ?? false;
      if (!hasObservedActiveTextFrame) {
        ctx.addIssue({ code: 'custom', path: ['stories', i, 'context'], message: 'A document-active Story requires an observed, bidirectional visible text frame on a document spread.' });
      }
    }
  });
  envelope.styles.forEach((style, i) => {
    const basedOn = measuredString(style.basedOn);
    if (basedOn && !indexes.styles.has(basedOn)) {
      if (envelope.collections.styles.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['styles', i, 'basedOn'], message: 'Measured based-on style reference must resolve.' });
      else unresolvedReferences.push({ sourceCollection: 'styles', sourceId: style.id, field: 'basedOn', targetCollection: 'styles', targetId: basedOn });
    }
  });
  const canonicalReferences = (refs: typeof unresolvedReferences) => refs.map((ref) => JSON.stringify(ref)).sort();
  if (canonicalReferences(envelope.unresolvedReferences).join('\n') !== canonicalReferences(unresolvedReferences).join('\n')) {
    ctx.addIssue({ code: 'custom', path: ['unresolvedReferences'], message: 'Unresolved references must exactly enumerate links omitted by partial target collections.' });
  }
  validateThreadCycles(envelope.frames, indexes.frames, ctx);
}

function collectExpectedFieldCoverage(envelope: EnvelopeBase): Map<string, NativeFieldValue['status']> {
  const coverageStatuses = new Map<string, NativeFieldValue['status']>();
  const addCoverage = (fieldId: string, recordId: string | undefined, status: NativeFieldValue['status']) =>
    coverageStatuses.set(`${fieldId}:${recordId ?? ''}`, status);

  for (const fieldId of ['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'] as const) {
    addCoverage(`coordinates.${fieldId}`, undefined, envelope.coordinates[fieldId].status);
  }
  for (const row of envelope.spreads) addCoverage('spread.bounds', row.id, row.bounds.status);
  for (const row of envelope.pages) {
    addCoverage('page.bounds', row.id, row.bounds.status);
    if (row.name !== undefined) addCoverage('page.name', row.id, row.name.status);
    if (row.appliedMasterId !== undefined) addCoverage('page.appliedMasterId', row.id, row.appliedMasterId.status);
    if (row.appliedMasterName !== undefined) addCoverage('page.appliedMasterName', row.id, row.appliedMasterName.status);
  }
  for (const row of envelope.objects) {
    for (const fieldId of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'masterContext', 'groupIds'] as const) {
      addCoverage(`object.${fieldId}`, row.id, row[fieldId].status);
    }
  }
  for (const row of envelope.frames) {
    for (const fieldId of ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'] as const) {
      addCoverage(`frame.${fieldId}`, row.id, row[fieldId].status);
    }
  }
  for (const row of envelope.stories) {
    for (const fieldId of ['name', 'overset', 'frameIds', 'styleIds'] as const) {
      addCoverage(`story.${fieldId}`, row.id, row[fieldId].status);
    }
    addCoverage('story.context', row.id, row.context === 'unknown' ? 'unknown' : 'measured');
  }
  for (const row of envelope.styles) {
    for (const fieldId of ['name', 'basedOn'] as const) {
      addCoverage(`style.${fieldId}`, row.id, row[fieldId].status);
    }
  }
  return coverageStatuses;
}

function validateFieldAvailabilityCoverage(
  envelope: EnvelopeBase,
  indexes: EnvelopeIndexes,
  ctx: z.RefinementCtx,
): void {
  const coverageKeys = new Set<string>();
  const coverageStatuses = collectExpectedFieldCoverage(envelope);
  const mapsByPrefix: Record<string, Map<string, unknown>> = {
    spread: indexes.spreads,
    page: indexes.pages,
    object: indexes.objects,
    frame: indexes.frames,
    story: indexes.stories,
    style: indexes.styles,
  };
  envelope.fieldAvailability.forEach((field, i) => {
    const key = `${field.fieldId}:${field.recordId ?? ''}`;
    if (coverageKeys.has(key)) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i], message: 'Duplicate field availability entry.' });
    coverageKeys.add(key);
    const prefix = field.fieldId.split('.')[0]!;
    const expectedMap = mapsByPrefix[prefix];
    if (expectedMap && (!field.recordId || !expectedMap.has(field.recordId))) {
      ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'recordId'], message: 'Missing or mismatched record ID for field availability.' });
    }
    if (!expectedMap && field.recordId) {
      ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'recordId'], message: 'Global coordinate coverage cannot name a record ID.' });
    }
    if (coverageStatuses.get(key) !== field.status) {
      ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'status'], message: 'Field availability status disagrees with the field record.' });
    }
    if (field.status !== 'measured' && !field.reason) {
      ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'reason'], message: 'Unknown, unsupported, and not-measured coverage requires a reason.' });
    }
    if (field.status === 'measured' && field.reason) {
      ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'reason'], message: 'Measured coverage cannot carry an uncertainty reason.' });
    }
  });
  for (const key of coverageStatuses.keys()) {
    if (!coverageKeys.has(key)) ctx.addIssue({ code: 'custom', path: ['fieldAvailability'], message: `Missing field availability coverage: ${key}` });
  }
}

function validateNativeInspectionEnvelope(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  const unresolvedReferences: UnresolvedReference[] = [];
  validateIdentityAndCollectionSummary(envelope, ctx);

  const indexes: EnvelopeIndexes = {
    spreads: indexById('spreads', envelope.spreads, ctx),
    pages: indexById('pages', envelope.pages, ctx),
    objects: indexById('objects', envelope.objects, ctx),
    frames: indexById('frames', envelope.frames, ctx),
    stories: indexById('stories', envelope.stories, ctx),
    styles: indexById('styles', envelope.styles, ctx),
  };

  validateSpreadsAndPages(envelope, indexes, unresolvedReferences, ctx);
  validateObjectsAndGroupGraph(envelope, indexes, unresolvedReferences, ctx);
  const frameStory = validateFramesAndResolveStoryMap(envelope, indexes, unresolvedReferences, ctx);
  validateStoriesStylesAndThreadCycles(envelope, indexes, frameStory, unresolvedReferences, ctx);
  validateFieldAvailabilityCoverage(envelope, indexes, ctx);
}

export const NativeInspectionEnvelopeSchema = NativeInspectionEnvelopeBaseSchema.superRefine(validateNativeInspectionEnvelope);
export type NativeInspectionEnvelope = z.infer<typeof NativeInspectionEnvelopeSchema>;
