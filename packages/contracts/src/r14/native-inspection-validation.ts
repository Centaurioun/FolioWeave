import { z } from 'zod';
import {
  NativeInspectionEnvelopeBaseSchema,
  NativeMatrixSchema,
  type NativeFrameRecord,
  type NativeObjectRecord,
  type NativePageRecord,
  type NativeSpreadRecord,
  type NativeStoryRecord,
  type NativeTarget,
} from './native-inspection-schemas.ts';
import {
  addIssue,
  checkLinkList,
  indexById,
  measuredString,
  measuredStrings,
  recordMissingReference,
  validateCandidatePages,
  validateFieldAvailabilityCoverage,
  validateGroupContainmentAcyclicity,
  validateThreadCycles,
  type EnvelopeBase,
  type EnvelopeIndexes,
  type UnresolvedReference,
  type ValidationState,
} from './neon106/native-inspection-helpers.ts';

const IDENTITY_FIELDS: ReadonlyArray<keyof NativeTarget> = [
  'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId',
  'derivativeSha256', 'expectedIssuePlanId', 'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId', 'nativeDocumentId',
];

function validateRequestIdentity(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  if (IDENTITY_FIELDS.some((field) => envelope.target[field] !== envelope.request[field])) {
    addIssue(ctx, ['request'], 'IDENTITY_MISMATCH: request identity differs from the target.');
  }
  if (envelope.provenance.kind === 'mock' && envelope.target.nativeDocumentId !== undefined) {
    addIssue(ctx, ['target', 'nativeDocumentId'], 'Mock inspection cannot claim a native document identifier.');
  }
  if (envelope.request.capabilities.some((c) => !envelope.provenance.capabilities.includes(c))) {
    addIssue(ctx, ['request', 'capabilities'], 'UNSUPPORTED_CAPABILITY: response omits a requested capability.');
  }
}

function validateCollectionCounts(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  const records = [
    ['spreads', envelope.spreads, envelope.collections.spreads],
    ['pages', envelope.pages, envelope.collections.pages],
    ['objects', envelope.objects, envelope.collections.objects],
    ['frames', envelope.frames, envelope.collections.frames],
    ['stories', envelope.stories, envelope.collections.stories],
    ['styles', envelope.styles, envelope.collections.styles],
  ] as const;
  for (const [name, rows, collection] of records) {
    if (collection.observedCount !== rows.length) {
      addIssue(ctx, ['collections', name], 'Collection count conflicts with records and completeness.');
    }
  }
}

function validateCursorAndCompleteness(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  const allCollections = Object.values(envelope.collections);
  if (envelope.cursor !== null && allCollections.every((c) => c.completeness === 'complete')) {
    addIssue(ctx, ['cursor'], 'An envelope cursor cannot accompany only complete collections.');
  }
  const partialCollections = allCollections.filter((c) => c.completeness === 'partial');
  const hasPartial = partialCollections.length > 0;
  const hasCursor = envelope.cursor !== null;
  if (hasPartial !== hasCursor || partialCollections.some((c) => c.cursor !== envelope.cursor)) {
    addIssue(ctx, ['cursor'], 'Partial collection cursors must match the envelope cursor.');
  }
  if (envelope.inspectionCompleteness !== (hasPartial ? 'partial' : 'complete')) {
    addIssue(ctx, ['inspectionCompleteness'], 'Inspection completeness must summarize all collection completeness.');
  }
}

function validateIdentityAndCollectionSummary(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  validateRequestIdentity(envelope, ctx);
  validateCollectionCounts(envelope, ctx);
  validateCursorAndCompleteness(envelope, ctx);
}

function hasMismatchedSpreadPage(
  spread: NativeSpreadRecord,
  page: NativePageRecord,
  declaredIndex: ReadonlyMap<string, number>,
): boolean {
  const expectedType = spread.type === 'master-spread' ? 'master-page' : 'document-page';
  return page.index !== declaredIndex.get(page.id) || page.spreadId !== spread.id || page.type !== expectedType;
}

function validateSingleSpread(
  state: ValidationState,
  spread: NativeSpreadRecord,
  pageIdsBySpread: Map<string, Set<string>>,
): void {
  checkLinkList(state, {
    sourceCollection: 'spreads',
    sourceId: spread.id,
    field: 'pageIds',
    path: ['spreads', spread.id, 'pageIds'],
    values: spread.pageIds,
    targetCollection: 'pages',
    target: state.indexes.pages,
  });
  pageIdsBySpread.set(spread.id, new Set(spread.pageIds));
  const declaredIndex = new Map(spread.pageIds.map((id, index) => [id, index]));
  const spreadPages = spread.pageIds
    .map((id) => state.indexes.pages.get(id))
    .filter((page): page is NonNullable<typeof page> => Boolean(page));
  const completePageCountMismatch =
    state.envelope.collections.pages.completeness === 'complete' && spreadPages.length !== spread.pageIds.length;
  if (spread.pageCount !== spread.pageIds.length || completePageCountMismatch) {
    addIssue(state.ctx, ['spreads', spread.id, 'pageCount'], 'Spread pageCount must equal its declared page links.');
  }
  if (spreadPages.some((page) => hasMismatchedSpreadPage(spread, page, declaredIndex))) {
    addIssue(
      state.ctx,
      ['spreads', spread.id, 'pageIds'],
      'Spread page links must match page ownership, kind, and stable zero-based order.',
    );
  }
}

function validateSpreadsAndPages(state: ValidationState): void {
  const pageIdsBySpread = new Map<string, Set<string>>();
  for (const spread of state.envelope.spreads) {
    validateSingleSpread(state, spread, pageIdsBySpread);
  }
  state.envelope.pages.forEach((page, i) => {
    if (!state.indexes.spreads.has(page.spreadId)) {
      recordMissingReference(state, {
        sourceCollection: 'pages',
        sourceId: page.id,
        field: 'spreadId',
        path: ['pages', i, 'spreadId'],
        targetCollection: 'spreads',
        targetId: page.spreadId,
        message: 'Page references an unknown spread.',
      });
    } else if (!pageIdsBySpread.get(page.spreadId)?.has(page.id)) {
      addIssue(state.ctx, ['pages', i, 'spreadId'], 'Page/spread links must agree.');
    }
  });
}

function hasInvalidMeasuredVisibility(object: NativeObjectRecord): boolean {
  const badVisible = object.visible.status === 'measured' && typeof object.visible.value !== 'boolean';
  const badHidden = object.hidden.status === 'measured' && typeof object.hidden.value !== 'boolean';
  return badVisible || badHidden;
}

function validateObjectGroups(
  state: ValidationState,
  object: NativeObjectRecord,
  index: number,
  groups: readonly string[],
): void {
  const path: (string | number)[] = ['objects', index, 'groupIds'];
  checkLinkList(state, {
    sourceCollection: 'objects',
    sourceId: object.id,
    field: 'groupIds',
    path,
    values: groups,
    targetCollection: 'objects',
    target: state.indexes.objects,
  });
  for (const groupId of groups) {
    const group = state.indexes.objects.get(groupId);
    if (groupId === object.id || (group !== undefined && group.kind !== 'group')) {
      addIssue(state.ctx, path, 'Group references must point to a different group object.');
    } else if (group && group.spreadId !== object.spreadId) {
      addIssue(state.ctx, path, 'Containing groups must belong to the same spread.');
    }
  }
}

function validateSingleObject(
  state: ValidationState,
  object: NativeObjectRecord,
  index: number,
  groupEdges: Map<string, string[]>,
): void {
  if (!state.indexes.spreads.has(object.spreadId)) {
    recordMissingReference(state, {
      sourceCollection: 'objects',
      sourceId: object.id,
      field: 'spreadId',
      path: ['objects', index, 'spreadId'],
      targetCollection: 'spreads',
      targetId: object.spreadId,
      message: 'Unknown spread.',
    });
  }
  const candidatePages = measuredStrings(object.pageIds);
  if (candidatePages) {
    validateCandidatePages(state, {
      sourceCollection: 'objects',
      sourceId: object.id,
      index,
      spreadId: object.spreadId,
      candidatePages,
    });
  }
  if (object.transform.status === 'measured' && !NativeMatrixSchema.safeParse(object.transform.value).success) {
    addIssue(state.ctx, ['objects', index, 'transform'], 'Measured object transform must be a finite affine matrix.');
  }
  if (hasInvalidMeasuredVisibility(object)) {
    addIssue(state.ctx, ['objects', index], 'Measured visibility values must be boolean.');
  }
  const groups = measuredStrings(object.groupIds);
  if (groups) {
    groupEdges.set(object.id, groups);
    validateObjectGroups(state, object, index, groups);
  }
}

function validateObjectsAndGroupGraph(state: ValidationState): void {
  const groupEdges = new Map<string, string[]>();
  state.envelope.objects.forEach((object, index) => validateSingleObject(state, object, index, groupEdges));
  validateGroupContainmentAcyclicity(state.envelope.objects, groupEdges, state.ctx);
}

interface FrameThreadSpec {
  frame: NativeFrameRecord;
  index: number;
  storyId: string | undefined;
  frameStory: ReadonlyMap<string, string>;
}

function validateFrameThreading(state: ValidationState, spec: FrameThreadSpec): void {
  const links = [
    ['previousFrameId', spec.frame.previousFrameId],
    ['nextFrameId', spec.frame.nextFrameId],
  ] as const;
  for (const [field, linkedValue] of links) {
    const linkedId = measuredString(linkedValue);
    if (!linkedId) continue;
    const peer = state.indexes.frames.get(linkedId);
    if (!peer) {
      recordMissingReference(state, {
        sourceCollection: 'frames',
        sourceId: spec.frame.id,
        field,
        path: ['frames', spec.index, field],
        targetCollection: 'frames',
        targetId: linkedId,
        message: 'Thread reference must resolve.',
      });
      continue;
    }
    const reciprocalField = field === 'nextFrameId' ? peer.previousFrameId : peer.nextFrameId;
    if (measuredString(reciprocalField) !== spec.frame.id) {
      addIssue(state.ctx, ['frames', spec.index, field], 'Thread reference must be reciprocal.');
    }
    if (spec.frameStory.get(peer.id) !== spec.storyId) {
      addIssue(state.ctx, ['frames', spec.index, field], 'Threaded frames must belong to the same measured story.');
    }
  }
}

function resolveFrameStoryMap(state: ValidationState): Map<string, string> {
  const frameStory = new Map<string, string>();
  state.envelope.frames.forEach((frame, index) => {
    const storyId = measuredString(frame.storyId);
    if (!storyId) return;
    if (!state.indexes.stories.has(storyId)) {
      recordMissingReference(state, {
        sourceCollection: 'frames',
        sourceId: frame.id,
        field: 'storyId',
        path: ['frames', index, 'storyId'],
        targetCollection: 'stories',
        targetId: storyId,
        message: 'Unknown story.',
      });
      return;
    }
    frameStory.set(frame.id, storyId);
  });
  return frameStory;
}

function validateFrameOwnerObject(state: ValidationState, frame: NativeFrameRecord, index: number): NativeObjectRecord | undefined {
  const object = state.indexes.objects.get(frame.objectId);
  if (!object) {
    recordMissingReference(state, {
      sourceCollection: 'frames',
      sourceId: frame.id,
      field: 'objectId',
      path: ['frames', index, 'objectId'],
      targetCollection: 'objects',
      targetId: frame.objectId,
      message: 'Unknown object.',
    });
    return undefined;
  }
  if (object.kind !== 'text-frame' || object.spreadId !== frame.spreadId) {
    addIssue(state.ctx, ['frames', index, 'objectId'], 'Frame owner must be a text-frame object on the same spread.');
  }
  return object;
}

interface FrameMembershipInput {
  frame: NativeFrameRecord;
  index: number;
  object: NativeObjectRecord | undefined;
  storyId: string | undefined;
}

function validateFramePagesAndMembership(state: ValidationState, input: FrameMembershipInput): void {
  const { frame, index, object, storyId } = input;
  const candidatePages = measuredStrings(frame.pageIds);
  if (candidatePages) {
    validateCandidatePages(state, {
      sourceCollection: 'frames',
      sourceId: frame.id,
      index,
      spreadId: frame.spreadId,
      candidatePages,
    });
  }
  const objectPages = measuredStrings(object?.pageIds);
  const pageSetMismatch =
    candidatePages !== undefined &&
    objectPages !== undefined &&
    (candidatePages.length !== objectPages.length || candidatePages.some((id) => !objectPages.includes(id)));
  if (pageSetMismatch) {
    addIssue(state.ctx, ['frames', index, 'pageIds'], 'Measured frame and owner page candidates must agree.');
  }
  const ownerFrameIds = storyId ? measuredStrings(state.indexes.stories.get(storyId)?.frameIds) : undefined;
  if (storyId && ownerFrameIds && !ownerFrameIds.includes(frame.id)) {
    addIssue(state.ctx, ['frames', index, 'storyId'], 'Measured story/frame membership must agree in both directions.');
  }
}

function validateSingleFrame(
  state: ValidationState,
  frame: NativeFrameRecord,
  index: number,
  frameStory: ReadonlyMap<string, string>,
): void {
  const object = validateFrameOwnerObject(state, frame, index);
  if (!state.indexes.spreads.has(frame.spreadId)) {
    recordMissingReference(state, {
      sourceCollection: 'frames',
      sourceId: frame.id,
      field: 'spreadId',
      path: ['frames', index, 'spreadId'],
      targetCollection: 'spreads',
      targetId: frame.spreadId,
      message: 'Unknown spread.',
    });
  }
  const storyId = frameStory.get(frame.id);
  validateFramePagesAndMembership(state, { frame, index, object, storyId });
  const frameStyles = measuredStrings(frame.styleIds);
  if (frameStyles) {
    checkLinkList(state, {
      sourceCollection: 'frames',
      sourceId: frame.id,
      field: 'styleIds',
      path: ['frames', index, 'styleIds'],
      values: frameStyles,
      targetCollection: 'styles',
      target: state.indexes.styles,
    });
  }
  validateFrameThreading(state, { frame, index, storyId, frameStory });
}

function validateFramesAndResolveStoryMap(state: ValidationState): Map<string, string> {
  const frameStory = resolveFrameStoryMap(state);
  state.envelope.frames.forEach((frame, index) => validateSingleFrame(state, frame, index, frameStory));
  return frameStory;
}

function isObservedActiveTextFrame(
  state: ValidationState,
  storyId: string,
  frameId: string,
  frameStory: ReadonlyMap<string, string>,
): boolean {
  const frame = state.indexes.frames.get(frameId);
  if (!frame || frameStory.get(frame.id) !== storyId) return false;
  const object = state.indexes.objects.get(frame.objectId);
  const spread = state.indexes.spreads.get(frame.spreadId);
  if (object?.kind !== 'text-frame' || spread?.type !== 'document-spread') return false;
  const isVisible = object.visible.status === 'measured' && object.visible.value === true;
  const isNotHidden = object.hidden.status === 'measured' && object.hidden.value === false;
  return isVisible && isNotHidden;
}

function validateSingleStory(
  state: ValidationState,
  story: NativeStoryRecord,
  index: number,
  frameStory: ReadonlyMap<string, string>,
): void {
  const storyFrames = measuredStrings(story.frameIds);
  if (storyFrames) {
    checkLinkList(state, {
      sourceCollection: 'stories',
      sourceId: story.id,
      field: 'frameIds',
      path: ['stories', index, 'frameIds'],
      values: storyFrames,
      targetCollection: 'frames',
      target: state.indexes.frames,
    });
    for (const frameId of storyFrames) {
      const measuredStoryId = frameStory.get(frameId);
      if (measuredStoryId !== undefined && measuredStoryId !== story.id) {
        addIssue(state.ctx, ['stories', index, 'frameIds'], 'Measured story/frame references must agree.');
      }
    }
  }
  const storyStyles = measuredStrings(story.styleIds);
  if (storyStyles) {
    checkLinkList(state, {
      sourceCollection: 'stories',
      sourceId: story.id,
      field: 'styleIds',
      path: ['stories', index, 'styleIds'],
      values: storyStyles,
      targetCollection: 'styles',
      target: state.indexes.styles,
    });
  }
  if (story.context === 'document-active') {
    const hasActiveFrame = storyFrames?.some((frameId) => isObservedActiveTextFrame(state, story.id, frameId, frameStory)) ?? false;
    if (!hasActiveFrame) {
      addIssue(
        state.ctx,
        ['stories', index, 'context'],
        'A document-active Story requires an observed, bidirectional visible text frame on a document spread.',
      );
    }
  }
}

function validateStylesAndUnresolvedRefs(state: ValidationState): void {
  state.envelope.styles.forEach((style, index) => {
    const basedOn = measuredString(style.basedOn);
    if (basedOn && !state.indexes.styles.has(basedOn)) {
      recordMissingReference(state, {
        sourceCollection: 'styles',
        sourceId: style.id,
        field: 'basedOn',
        path: ['styles', index, 'basedOn'],
        targetCollection: 'styles',
        targetId: basedOn,
        message: 'Measured based-on style reference must resolve.',
      });
    }
  });
  const canonicalReferences = (refs: ReadonlyArray<UnresolvedReference>) => refs.map((ref) => JSON.stringify(ref)).sort();
  if (canonicalReferences(state.envelope.unresolvedReferences).join('\n') !== canonicalReferences(state.unresolvedReferences).join('\n')) {
    addIssue(
      state.ctx,
      ['unresolvedReferences'],
      'Unresolved references must exactly enumerate links omitted by partial target collections.',
    );
  }
}

function validateStoriesStylesAndThreadCycles(
  state: ValidationState,
  frameStory: ReadonlyMap<string, string>,
): void {
  state.envelope.stories.forEach((story, index) => validateSingleStory(state, story, index, frameStory));
  validateStylesAndUnresolvedRefs(state);
  validateThreadCycles(state.envelope.frames, state.indexes.frames, state.ctx);
}

function validateNativeInspectionEnvelope(envelope: EnvelopeBase, ctx: z.RefinementCtx): void {
  validateIdentityAndCollectionSummary(envelope, ctx);

  const indexes: EnvelopeIndexes = {
    spreads: indexById('spreads', envelope.spreads, ctx),
    pages: indexById('pages', envelope.pages, ctx),
    objects: indexById('objects', envelope.objects, ctx),
    frames: indexById('frames', envelope.frames, ctx),
    stories: indexById('stories', envelope.stories, ctx),
    styles: indexById('styles', envelope.styles, ctx),
  };

  const state: ValidationState = { envelope, indexes, unresolvedReferences: [], ctx };
  validateSpreadsAndPages(state);
  validateObjectsAndGroupGraph(state);
  const frameStory = validateFramesAndResolveStoryMap(state);
  validateStoriesStylesAndThreadCycles(state, frameStory);
  validateFieldAvailabilityCoverage(state);
}

export const NativeInspectionEnvelopeSchema = NativeInspectionEnvelopeBaseSchema.superRefine(validateNativeInspectionEnvelope);
export type NativeInspectionEnvelope = z.infer<typeof NativeInspectionEnvelopeSchema>;
