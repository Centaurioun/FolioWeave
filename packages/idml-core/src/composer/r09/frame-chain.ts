import type { ValidatedArchiveSession } from '../../index.ts';
import type { IdmlStoryRecord } from '../../../../contracts/src/index.ts';
import { buildNativeFrameGeometry } from './geometry.ts';
import type {
  AllocateMultiFrameSlotsInput,
  MultiFrameSlotSpec,
  SpreadMutation,
} from './types.ts';
import {
  buildPageNode,
  buildTextFrameNode,
} from './xml-emission.ts';

const SAFE_ID_REGEX = /^[A-Za-z0-9._-]+$/;
const NEW_SPREAD_PATH_REGEX = /^Spreads\/Spread_[A-Za-z0-9._-]+\.xml$/;

export function assertSafeId(id: string, label: string): void {
  if (!id || !SAFE_ID_REGEX.test(id)) {
    throw new Error(`Invalid or unsafe ${label} Self ID: "${id}".`);
  }
}

export function validateFrameChainInputs(
  storyId: string,
  frames: MultiFrameSlotSpec[]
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

/**
 * Deterministically allocate collision-free `Spread`, `Page`, and `TextFrame`
 * IDs for a multi-frame / multi-page continuation layout.
 */
export function allocateMultiFrameSlots(input: AllocateMultiFrameSlotsInput): MultiFrameSlotSpec[] {
  if (!Number.isInteger(input.newFrameCount) || input.newFrameCount < 0) {
    throw new Error('newFrameCount must be a non-negative integer.');
  }
  const existingFrameIds = input.existingFrameIds ?? [];
  const usedSpreadIds = new Set(input.report.spreads.map((s) => s.spreadId));
  const usedPageIds = new Set(
    input.report.spreads.flatMap((s) => s.pages.map((p) => p.pageId))
  );
  const usedFrameIds = new Set(input.report.textFrames.map((f) => f.frameId));

  const allocateUnique = (used: Set<string>, prefix: string, start: number, padWidth = 0): string => {
    let idx = start;
    const formatId = (n: number) => `${prefix}_${padWidth > 0 ? String(n).padStart(padWidth, '0') : n}`;
    while (used.has(formatId(idx))) idx++;
    const id = formatId(idx);
    used.add(id);
    return id;
  };

  const slots: MultiFrameSlotSpec[] = [];
  for (const existingId of existingFrameIds) {
    const tf = input.report.textFrames.find((f) => f.frameId === existingId);
    if (!tf) {
      throw new Error(`Existing frame ID not found in IDML report: ${existingId}`);
    }
    if (!tf.pageId) {
      throw new Error(`Existing frame ID has no resolved pageId: ${existingId}`);
    }
    slots.push({
      frameId: tf.frameId,
      spreadId: tf.spreadId,
      pageId: tf.pageId,
      pageName: tf.pageName,
    });
  }

  const spreadPrefix = input.spreadIdPrefix ?? 'fw_spread';
  const pagePrefix = input.pageIdPrefix ?? 'fw_page';
  const framePrefix = input.frameIdPrefix ?? 'fw_frame';
  const onePerSpread = input.oneFramePerNewSpread ?? true;
  const columnCount = input.columnCount ?? 1;

  const existingNumericPages = input.report.spreads
    .flatMap((s) => s.pages.map((p) => Number.parseInt(p.name, 10)))
    .filter((n) => Number.isFinite(n));
  let nextPageNumber =
    input.startPageNumber ??
    (existingNumericPages.length > 0 ? Math.max(...existingNumericPages) + 1 : 1);

  let sharedSpreadId: string | null = null;
  let sharedPageId: string | null = null;
  let sharedPageName: string | null = null;

  for (let i = 0; i < input.newFrameCount; i++) {
    let spreadId: string;
    let pageId: string;
    let pageName: string;
    if (onePerSpread || !sharedSpreadId || !sharedPageId || !sharedPageName) {
      spreadId = allocateUnique(usedSpreadIds, spreadPrefix, i + 1, 4);
      pageId = allocateUnique(usedPageIds, pagePrefix, nextPageNumber);
      pageName = String(nextPageNumber++);
      if (!onePerSpread) {
        sharedSpreadId = spreadId;
        sharedPageId = pageId;
        sharedPageName = pageName;
      }
    } else {
      spreadId = sharedSpreadId;
      pageId = sharedPageId;
      pageName = sharedPageName;
    }

    const frameId = allocateUnique(usedFrameIds, framePrefix, i + 1);
    slots.push({
      frameId,
      spreadId,
      pageId,
      pageName,
      geometricBounds: input.templateFrameBounds,
      pageBounds: input.templatePageBounds,
      itemTransform: '1 0 0 1 0 0',
      name: `FW Continuation Frame ${i + 1}`,
      columnCount,
    });
  }

  return slots;
}

export function planSpreadMutations(
  sourceSession: ValidatedArchiveSession,
  targetStory: IdmlStoryRecord,
  storyId: string,
  frames: MultiFrameSlotSpec[],
  seenFrameIds: ReadonlySet<string>
): Map<string, SpreadMutation> {
  const existingFramesById = sourceSession.textFramesById;
  const existingSpreadsById = sourceSession.spreadsById;
  const existingPagesById = sourceSession.pagesById;
  if (sourceSession.duplicateSpreadPageIds.size > 0) {
    const duplicatePageId = sourceSession.duplicateSpreadPageIds.values().next().value!;
    throw new Error(`Duplicate Page ID in source IDML: ${duplicatePageId}`);
  }
  const pageTransformsById = sourceSession.spreadPageTransforms;

  // Every currently linked frame for targetStory must remain explicitly accounted for.
  for (const existingRefId of targetStory.referencedByFrameIds) {
    if (!seenFrameIds.has(existingRefId)) {
      throw new Error(
        `Existing frame "${existingRefId}" owned by Story "${storyId}" is missing from the requested frame chain.`
      );
    }
  }

  const spreadMutations = new Map<string, SpreadMutation>();
  const getOrCreateSpreadMutation = (spreadId: string): SpreadMutation => {
    let mut = spreadMutations.get(spreadId);
    if (!mut) {
      const existingSpread = existingSpreadsById.get(spreadId);
      if (existingSpread && existingSpread.spreadType !== 'document-spread') {
        throw new Error(`Cannot place document frames on non-document spread: ${spreadId}`);
      }
      mut = {
        spreadId,
        existingPath: existingSpread?.filePath ?? null,
        updates: [],
        newPages: new Map(),
        newFrames: [],
      };
      spreadMutations.set(spreadId, mut);
    }
    return mut;
  };

  const addedPageIds = new Set<string>();
  for (let i = 0; i < frames.length; i++) {
    const slot = frames[i]!;
    const prevFrameId = i === 0 ? 'n' : frames[i - 1]!.frameId;
    const nextFrameId = i === frames.length - 1 ? 'n' : frames[i + 1]!.frameId;
    const existingFrame = existingFramesById.get(slot.frameId);
    const mut = getOrCreateSpreadMutation(slot.spreadId);

    if (existingFrame) {
      if (existingFrame.parentStoryId !== storyId) {
        throw new Error(
          `TextFrame "${slot.frameId}" already exists and belongs to a different Story ("${existingFrame.parentStoryId ?? 'none'}").`
        );
      }
      if (existingFrame.spreadId !== slot.spreadId) {
        throw new Error(
          `Existing TextFrame "${slot.frameId}" belongs to spread "${existingFrame.spreadId}", not "${slot.spreadId}".`
        );
      }
      if (existingFrame.nestingDepth > 0) {
        throw new Error(`TextFrame "${slot.frameId}" is nested; page-local geometry rewrite is unsupported for grouped frames.`);
      }
      const pageTransform = pageTransformsById.get(slot.pageId);
      if (slot.geometricBounds && !pageTransform) {
        throw new Error(`Existing Page "${slot.pageId}" is missing a source ItemTransform.`);
      }
      mut.updates.push({
        frameId: slot.frameId,
        prevFrameId,
        nextFrameId,
        geometry: slot.geometricBounds ? buildNativeFrameGeometry(slot, pageTransform) : null,
      });
    } else {
      if (!slot.geometricBounds) {
        throw new Error(`New TextFrame "${slot.frameId}" requires geometricBounds.`);
      }
      const existingPage = existingPagesById.get(slot.pageId);
      if (existingPage) {
        if (existingPage.spreadId !== slot.spreadId) {
          throw new Error(
            `Page "${slot.pageId}" already exists on spread "${existingPage.spreadId}", not "${slot.spreadId}".`
          );
        }
      } else if (!addedPageIds.has(slot.pageId)) {
        if (!slot.pageBounds) {
          throw new Error(`New Page "${slot.pageId}" requires pageBounds.`);
        }
        mut.newPages.set(slot.pageId, buildPageNode(slot));
        addedPageIds.add(slot.pageId);
      } else if (!mut.newPages.has(slot.pageId)) {
        throw new Error(`New Page "${slot.pageId}" collided across multiple spreads.`);
      }
      const pageTransform = pageTransformsById.get(slot.pageId) ?? '1 0 0 1 0 0';
      mut.newFrames.push(buildTextFrameNode(slot, storyId, prevFrameId, nextFrameId, pageTransform));
    }
  }

  return spreadMutations;
}

export function collectTargetSpreadPaths(
  spreadMutations: ReadonlyMap<string, SpreadMutation>,
  sourceEntries: ReadonlyMap<string, unknown>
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
  existingTargetSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));
  return { addedSpreadPaths, existingTargetSpreadPaths };
}

export function verifyOutputFrameChain(
  outputSession: ValidatedArchiveSession,
  storyId: string,
  expectedOrderedIds: readonly string[]
): { pageIds: string[]; spreadIds: string[] } {
  const afterStoryMatches = outputSession.storiesById.get(storyId) ?? [];
  if (
    afterStoryMatches.length !== 1 ||
    !afterStoryMatches[0]!.isActive ||
    afterStoryMatches[0]!.storyContext !== 'document-active' ||
    afterStoryMatches[0]!.editSafety !== 'safe-editable'
  ) {
    throw new Error(`Output Story failed independent structural reinspection: ${storyId}`);
  }

  const outFrameById = outputSession.textFramesById;
  const pageIdSet = new Set<string>();
  const spreadIdSet = new Set<string>();

  for (let i = 0; i < expectedOrderedIds.length; i++) {
    const frameId = expectedOrderedIds[i]!;
    const expectedPrev = i === 0 ? null : expectedOrderedIds[i - 1]!;
    const expectedNext = i === expectedOrderedIds.length - 1 ? null : expectedOrderedIds[i + 1]!;
    const tf = outFrameById.get(frameId);
    if (!tf) {
      throw new Error(`Output frame missing from reinspection: ${frameId}`);
    }
    if (tf.parentStoryId !== storyId || !tf.isVisible) {
      throw new Error(`Output frame "${frameId}" failed ownership or visibility check.`);
    }
    if (tf.previousFrameId !== expectedPrev || tf.nextFrameId !== expectedNext) {
      throw new Error(
        `Output frame "${frameId}" link mismatch: expected (${expectedPrev}, ${expectedNext}), got (${tf.previousFrameId}, ${tf.nextFrameId}).`
      );
    }
    if (!tf.pageId || tf.geometry?.pageAssignment?.status === 'ambiguous') {
      throw new Error(`Output frame "${frameId}" failed unambiguous page resolution.`);
    }
    pageIdSet.add(tf.pageId);
    spreadIdSet.add(tf.spreadId);
  }

  return {
    pageIds: [...pageIdSet],
    spreadIds: [...spreadIdSet],
  };
}
