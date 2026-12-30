import type { ValidatedArchiveSession } from '../../index.ts';
import type { IdmlStoryRecord } from '../../../../contracts/src/index.ts';
import { buildNativeFrameGeometry } from './geometry.ts';
import type {
  AllocateMultiFrameSlotsInput,
  MultiFrameSlotSpec,
  NativeFrameGeometry,
  SpreadMutation,
} from './types.ts';
import {
  buildPageNode,
  buildTextFrameNode,
} from './xml-emission.ts';

const SAFE_ID_REGEX = /^[A-Za-z0-9._-]+$/;
const NEW_SPREAD_PATH_REGEX = /^Spreads\/Spread_[A-Za-z0-9._-]+\.xml$/;

type ExistingTextFrame = NonNullable<ReturnType<ValidatedArchiveSession['textFramesById']['get']>>;

interface AllocatedSlotTarget {
  spreadId: string;
  pageId: string;
  pageName: string;
}

interface SlotAllocationContext {
  usedSpreadIds: Set<string>;
  usedPageIds: Set<string>;
  usedFrameIds: Set<string>;
  spreadPrefix: string;
  pagePrefix: string;
  framePrefix: string;
  onePerSpread: boolean;
  columnCount: number;
  nextPageNumber: number;
  sharedTarget: AllocatedSlotTarget | null;
}

export function assertSafeId(id: string, label: string): void {
  if (!id || !SAFE_ID_REGEX.test(id)) {
    throw new Error(`Invalid or unsafe ${label} Self ID: "${id}".`);
  }
}

export function validateFrameChainInputs(
  storyId: string,
  frames: MultiFrameSlotSpec[],
): Set<string> {
  assertSafeId(storyId, 'Story');
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('At least one frame slot is required.');
  }

  const seenFrameIds = new Set<string>();
  for (const frame of frames) {
    assertSafeId(frame.frameId, 'TextFrame');
    assertSafeId(frame.spreadId, 'Spread');
    assertSafeId(frame.pageId, 'Page');
    if (seenFrameIds.has(frame.frameId)) {
      throw new Error(`Duplicate TextFrame ID in thread chain: ${frame.frameId}`);
    }
    seenFrameIds.add(frame.frameId);
  }
  return seenFrameIds;
}

function allocateUniqueId(used: Set<string>, prefix: string, start: number): string {
  let idx = start;
  while (used.has(`${prefix}_${idx}`)) {
    idx++;
  }
  const id = `${prefix}_${idx}`;
  used.add(id);
  return id;
}

function buildExistingFrameSlots(input: AllocateMultiFrameSlotsInput): MultiFrameSlotSpec[] {
  const slots: MultiFrameSlotSpec[] = [];
  for (const existingId of input.existingFrameIds ?? []) {
    const tf = input.report.textFrames.find((f) => f.frameId === existingId);
    if (!tf) throw new Error(`Existing frame ID not found in IDML report: ${existingId}`);
    if (!tf.pageId) throw new Error(`Existing frame ID has no resolved pageId: ${existingId}`);
    slots.push({
      frameId: tf.frameId,
      spreadId: tf.spreadId,
      pageId: tf.pageId,
      pageName: tf.pageName,
    });
  }
  return slots;
}

function resolveStartPageNumber(input: AllocateMultiFrameSlotsInput): number {
  if (input.startPageNumber !== undefined) return input.startPageNumber;
  const numericPages = input.report.spreads
    .flatMap((s) => s.pages.map((p) => Number.parseInt(p.name, 10)))
    .filter((n) => Number.isFinite(n));
  return numericPages.length > 0 ? Math.max(...numericPages) + 1 : 1;
}

function createSlotAllocationContext(input: AllocateMultiFrameSlotsInput): SlotAllocationContext {
  return {
    usedSpreadIds: new Set(input.report.spreads.map((s) => s.spreadId)),
    usedPageIds: new Set(input.report.spreads.flatMap((s) => s.pages.map((p) => p.pageId))),
    usedFrameIds: new Set(input.report.textFrames.map((f) => f.frameId)),
    spreadPrefix: input.spreadIdPrefix ?? 'fw_spread',
    pagePrefix: input.pageIdPrefix ?? 'fw_page',
    framePrefix: input.frameIdPrefix ?? 'fw_frame',
    onePerSpread: input.oneFramePerNewSpread ?? true,
    columnCount: input.columnCount ?? 1,
    nextPageNumber: resolveStartPageNumber(input),
    sharedTarget: null,
  };
}

function resolveSlotTarget(ctx: SlotAllocationContext, index: number): AllocatedSlotTarget {
  if (!ctx.onePerSpread && ctx.sharedTarget) {
    return ctx.sharedTarget;
  }
  const target: AllocatedSlotTarget = {
    spreadId: allocateUniqueId(ctx.usedSpreadIds, ctx.spreadPrefix, index + 1),
    pageId: allocateUniqueId(ctx.usedPageIds, ctx.pagePrefix, ctx.nextPageNumber),
    pageName: String(ctx.nextPageNumber++),
  };
  if (!ctx.onePerSpread) {
    ctx.sharedTarget = target;
  }
  return target;
}

/**
 * Deterministically allocate collision-free `Spread`, `Page`, and `TextFrame`
 * IDs for a multi-frame / multi-page continuation layout.
 */
export function allocateMultiFrameSlots(input: AllocateMultiFrameSlotsInput): MultiFrameSlotSpec[] {
  if (!Number.isInteger(input.newFrameCount) || input.newFrameCount < 0) {
    throw new Error('newFrameCount must be a non-negative integer.');
  }
  const ctx = createSlotAllocationContext(input);
  const slots = buildExistingFrameSlots(input);

  for (let i = 0; i < input.newFrameCount; i++) {
    const target = resolveSlotTarget(ctx, i);
    slots.push({
      frameId: allocateUniqueId(ctx.usedFrameIds, ctx.framePrefix, i + 1),
      spreadId: target.spreadId,
      pageId: target.pageId,
      pageName: target.pageName,
      geometricBounds: input.templateFrameBounds,
      pageBounds: input.templatePageBounds,
      itemTransform: '1 0 0 1 0 0',
      name: `FW Continuation Frame ${i + 1}`,
      columnCount: ctx.columnCount,
    });
  }
  return slots;
}

function getOrCreateSpreadMutation(
  spreadMutations: Map<string, SpreadMutation>,
  existingSpreadsById: ValidatedArchiveSession['spreadsById'],
  spreadId: string,
): SpreadMutation {
  const existingMut = spreadMutations.get(spreadId);
  if (existingMut) return existingMut;
  const existingSpread = existingSpreadsById.get(spreadId);
  if (existingSpread && existingSpread.spreadType !== 'document-spread') {
    throw new Error(`Cannot place document frames on non-document spread: ${spreadId}`);
  }
  const mut: SpreadMutation = {
    spreadId,
    existingPath: existingSpread?.filePath ?? null,
    updates: [],
    newPages: new Map(),
    newFrames: [],
  };
  spreadMutations.set(spreadId, mut);
  return mut;
}

function assertExistingFrameEditable(
  slot: MultiFrameSlotSpec,
  existingFrame: ExistingTextFrame,
  storyId: string,
  allowExistingFrameGeometryRewrite: boolean,
): void {
  if (existingFrame.parentStoryId !== storyId) {
    throw new Error(
      `TextFrame "${slot.frameId}" already exists and belongs to a different Story ("${existingFrame.parentStoryId ?? 'none'}").`,
    );
  }
  if (existingFrame.spreadId !== slot.spreadId) {
    throw new Error(
      `Existing TextFrame "${slot.frameId}" belongs to spread "${existingFrame.spreadId}", not "${slot.spreadId}".`,
    );
  }
  const wantsGeometryRewrite = slot.geometricBounds !== undefined;
  if (wantsGeometryRewrite && !allowExistingFrameGeometryRewrite) {
    throw new Error(
      `EXISTING_FRAME_GEOMETRY_REWRITE_FORBIDDEN: Refusing to rewrite geometry on existing TextFrame "${slot.frameId}" without allowExistingFrameGeometryRewrite: true.`,
    );
  }
  if (wantsGeometryRewrite && existingFrame.nestingDepth > 0) {
    throw new Error(`TextFrame "${slot.frameId}" is nested; page-local geometry rewrite is unsupported for grouped frames.`);
  }
}

function resolveExistingFrameGeometry(
  slot: MultiFrameSlotSpec,
  pageTransformsById: ValidatedArchiveSession['spreadPageTransforms'],
): NativeFrameGeometry | null {
  if (!slot.geometricBounds) return null;
  const pageTransform = pageTransformsById.get(slot.pageId);
  if (!pageTransform) {
    throw new Error(`Existing Page "${slot.pageId}" is missing a source ItemTransform.`);
  }
  return buildNativeFrameGeometry(slot, pageTransform);
}

function planExistingFrameUpdate(params: {
  slot: MultiFrameSlotSpec;
  existingFrame: ExistingTextFrame;
  storyId: string;
  prevFrameId: string;
  nextFrameId: string;
  pageTransformsById: ValidatedArchiveSession['spreadPageTransforms'];
  mut: SpreadMutation;
  allowExistingFrameGeometryRewrite: boolean;
}): void {
  const {
    slot,
    existingFrame,
    storyId,
    prevFrameId,
    nextFrameId,
    pageTransformsById,
    mut,
    allowExistingFrameGeometryRewrite,
  } = params;
  assertExistingFrameEditable(slot, existingFrame, storyId, allowExistingFrameGeometryRewrite);
  mut.updates.push({
    frameId: slot.frameId,
    prevFrameId,
    nextFrameId,
    geometry: slot.geometricBounds !== undefined ? resolveExistingFrameGeometry(slot, pageTransformsById) : null,
  });
}

function assertExistingPageSpread(slot: MultiFrameSlotSpec, existingSpreadId: string): void {
  if (existingSpreadId !== slot.spreadId) {
    throw new Error(
      `Page "${slot.pageId}" already exists on spread "${existingSpreadId}", not "${slot.spreadId}".`,
    );
  }
}

function addNewPageNode(
  slot: MultiFrameSlotSpec,
  addedPageIds: Set<string>,
  mut: SpreadMutation,
): void {
  if (!slot.pageBounds) {
    throw new Error(`New Page "${slot.pageId}" requires pageBounds.`);
  }
  mut.newPages.set(slot.pageId, buildPageNode(slot));
  addedPageIds.add(slot.pageId);
}

function ensurePageForNewFrame(params: {
  slot: MultiFrameSlotSpec;
  existingPagesById: ValidatedArchiveSession['pagesById'];
  addedPageIds: Set<string>;
  mut: SpreadMutation;
}): void {
  const { slot, existingPagesById, addedPageIds, mut } = params;
  const existingPage = existingPagesById.get(slot.pageId);
  if (existingPage) {
    assertExistingPageSpread(slot, existingPage.spreadId);
    return;
  }
  if (!addedPageIds.has(slot.pageId)) {
    addNewPageNode(slot, addedPageIds, mut);
    return;
  }
  if (!mut.newPages.has(slot.pageId)) {
    throw new Error(`New Page "${slot.pageId}" collided across multiple spreads.`);
  }
}

function assertSourceSessionAndStoryRefs(
  sourceSession: ValidatedArchiveSession,
  targetStory: IdmlStoryRecord,
  storyId: string,
  seenFrameIds: ReadonlySet<string>,
): void {
  if (sourceSession.duplicateSpreadPageIds.size > 0) {
    const duplicatePageId = sourceSession.duplicateSpreadPageIds.values().next().value!;
    throw new Error(`Duplicate Page ID in source IDML: ${duplicatePageId}`);
  }
  for (const existingRefId of targetStory.referencedByFrameIds) {
    if (!seenFrameIds.has(existingRefId)) {
      throw new Error(
        `Existing frame "${existingRefId}" owned by Story "${storyId}" is missing from the requested frame chain.`,
      );
    }
  }
}

function planSingleFrameSlot(params: {
  sourceSession: ValidatedArchiveSession;
  storyId: string;
  frames: MultiFrameSlotSpec[];
  index: number;
  spreadMutations: Map<string, SpreadMutation>;
  addedPageIds: Set<string>;
  allowExistingFrameGeometryRewrite: boolean;
}): void {
  const {
    sourceSession,
    storyId,
    frames,
    index,
    spreadMutations,
    addedPageIds,
    allowExistingFrameGeometryRewrite,
  } = params;
  const slot = frames[index]!;
  const prevFrameId = index === 0 ? 'n' : frames[index - 1]!.frameId;
  const nextFrameId = index === frames.length - 1 ? 'n' : frames[index + 1]!.frameId;
  const mut = getOrCreateSpreadMutation(spreadMutations, sourceSession.spreadsById, slot.spreadId);
  const existingFrame = sourceSession.textFramesById.get(slot.frameId);

  if (existingFrame) {
    planExistingFrameUpdate({
      slot,
      existingFrame,
      storyId,
      prevFrameId,
      nextFrameId,
      pageTransformsById: sourceSession.spreadPageTransforms,
      mut,
      allowExistingFrameGeometryRewrite,
    });
    return;
  }
  if (!slot.geometricBounds) {
    throw new Error(`New TextFrame "${slot.frameId}" requires geometricBounds.`);
  }
  ensurePageForNewFrame({ slot, existingPagesById: sourceSession.pagesById, addedPageIds, mut });
  const pageTransform = sourceSession.spreadPageTransforms.get(slot.pageId) ?? '1 0 0 1 0 0';
  mut.newFrames.push(buildTextFrameNode(slot, storyId, prevFrameId, nextFrameId, pageTransform));
}

export function planSpreadMutations(
  sourceSession: ValidatedArchiveSession,
  targetStory: IdmlStoryRecord,
  storyId: string,
  frames: MultiFrameSlotSpec[],
  seenFrameIds: ReadonlySet<string>,
  allowExistingFrameGeometryRewrite = false,
): Map<string, SpreadMutation> {
  assertSourceSessionAndStoryRefs(sourceSession, targetStory, storyId, seenFrameIds);
  const spreadMutations = new Map<string, SpreadMutation>();
  const addedPageIds = new Set<string>();
  for (let index = 0; index < frames.length; index++) {
    planSingleFrameSlot({
      sourceSession,
      storyId,
      frames,
      index,
      spreadMutations,
      addedPageIds,
      allowExistingFrameGeometryRewrite,
    });
  }
  return spreadMutations;
}

export function collectTargetSpreadPaths(
  spreadMutations: ReadonlyMap<string, SpreadMutation>,
  sourceEntries: ReadonlyMap<string, unknown>,
): { addedSpreadPaths: string[]; existingTargetSpreadPaths: string[] } {
  const addedSpreadPaths: string[] = [];
  const existingTargetSpreadPaths: string[] = [];
  for (const mut of spreadMutations.values()) {
    if (mut.existingPath === null) {
      const spreadPath = `Spreads/Spread_${mut.spreadId}.xml`;
      if (!NEW_SPREAD_PATH_REGEX.test(spreadPath)) {
        throw new Error(`Unsafe generated spread path: ${spreadPath}`);
      }
      if (sourceEntries.has(spreadPath)) {
        throw new Error(`Generated spread path collides with existing archive entry: ${spreadPath}`);
      }
      addedSpreadPaths.push(spreadPath);
    } else {
      existingTargetSpreadPaths.push(mut.existingPath);
    }
  }
  addedSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));
  existingTargetSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));
  return { addedSpreadPaths, existingTargetSpreadPaths };
}

function assertOutputFrameOwnership(tf: ExistingTextFrame, frameId: string, storyId: string): void {
  if (tf.parentStoryId !== storyId || !tf.isVisible) {
    throw new Error(`Output frame "${frameId}" failed ownership or visibility check.`);
  }
}

function assertOutputFrameLinks(
  tf: ExistingTextFrame,
  frameId: string,
  expectedPrev: string | null,
  expectedNext: string | null,
): void {
  if (tf.previousFrameId !== expectedPrev || tf.nextFrameId !== expectedNext) {
    throw new Error(
      `Output frame "${frameId}" link mismatch: expected (${expectedPrev}, ${expectedNext}), got (${tf.previousFrameId}, ${tf.nextFrameId}).`,
    );
  }
}

function resolveVerifiedOutputPageId(tf: ExistingTextFrame, frameId: string): string {
  const pageStatus = tf.geometry?.pageAssignment?.status;
  if (!tf.pageId || pageStatus === 'ambiguous') {
    throw new Error(`Output frame "${frameId}" failed unambiguous page resolution.`);
  }
  return tf.pageId;
}

function verifySingleOutputFrame(params: {
  outFrameById: ValidatedArchiveSession['textFramesById'];
  storyId: string;
  frameId: string;
  expectedPrev: string | null;
  expectedNext: string | null;
}): { pageId: string; spreadId: string } {
  const { outFrameById, storyId, frameId, expectedPrev, expectedNext } = params;
  const tf = outFrameById.get(frameId);
  if (!tf) throw new Error(`Output frame missing from reinspection: ${frameId}`);
  assertOutputFrameOwnership(tf, frameId, storyId);
  assertOutputFrameLinks(tf, frameId, expectedPrev, expectedNext);
  return { pageId: resolveVerifiedOutputPageId(tf, frameId), spreadId: tf.spreadId };
}

function isEditableActiveStory(story: IdmlStoryRecord | null): boolean {
  if (!story || !story.isActive) return false;
  return story.storyContext === 'document-active' && story.editSafety === 'safe-editable';
}

function assertOutputStoryValid(outputSession: ValidatedArchiveSession, storyId: string): void {
  const matches = outputSession.storiesById.get(storyId) ?? [];
  const story = matches.length === 1 ? matches[0]! : null;
  if (!isEditableActiveStory(story)) {
    throw new Error(`Output Story failed independent structural reinspection: ${storyId}`);
  }
}

export function verifyOutputFrameChain(
  outputSession: ValidatedArchiveSession,
  storyId: string,
  expectedOrderedIds: readonly string[],
): { pageIds: string[]; spreadIds: string[] } {
  assertOutputStoryValid(outputSession, storyId);

  const pageIdSet = new Set<string>();
  const spreadIdSet = new Set<string>();
  for (let i = 0; i < expectedOrderedIds.length; i++) {
    const resolved = verifySingleOutputFrame({
      outFrameById: outputSession.textFramesById,
      storyId,
      frameId: expectedOrderedIds[i]!,
      expectedPrev: i === 0 ? null : expectedOrderedIds[i - 1]!,
      expectedNext: i === expectedOrderedIds.length - 1 ? null : expectedOrderedIds[i + 1]!,
    });
    pageIdSet.add(resolved.pageId);
    spreadIdSet.add(resolved.spreadId);
  }
  return { pageIds: [...pageIdSet], spreadIds: [...spreadIdSet] };
}
