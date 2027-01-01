import { createHash } from 'node:crypto';
import type { IdmlInspectionReport, IdmlTextFrameRecord } from '../../../contracts/src/r14/idml-inspection.ts';
import { DocxPlacementError } from '../story-placement-service.ts';
import {
  ComposedIdmlVerificationError,
  normalizeNativeFrameBoundsToPageLocalPt,
  type NativeComposedInspectionReport,
  type NativeComposedPage,
  type NativeComposedStory,
  type NativeComposedTextFrame,
  type NormalizedBoundsPt,
} from './native-verification-contracts.ts';

export function normalizeStoryTextParagraphs(
  blocks: readonly { readonly text: string }[],
): string[] {
  return blocks.map((b) => b.text.replace(/\r\n?|\n/g, '\u2028'));
}

export function normalizeNativeStoryContentsToParagraphs(nativeStoryContents: string): string[] {
  return nativeStoryContents
    .replace(/\r$/, '')
    .split('\r')
    .map((p) => p.replace(/\r\n?|\n/g, '\u2028'));
}

function normalizeForExpectedParagraphs(contents: string, expected: readonly string[]): string[] {
  const actual = contents.split('\r').map(paragraph => paragraph.replace(/\n/g, '\u2028'));
  // InDesign may emit one terminal delimiter. An authored final blank is
  // also a delimiter, so only discard one when the paragraph count is larger.
  if (actual.length === expected.length + 1 && actual[actual.length - 1] === '') actual.pop();
  return actual;
}

export interface NativeStoryTextFidelityResult {
  readonly ok: true;
  readonly paragraphCount: number;
  readonly characterCount: number;
  readonly expectedSha256: string;
  readonly nativeSha256: string;
}

export function verifyNativeStoryTextFidelity(input: {
  readonly expectedBlocks: readonly { readonly text: string }[];
  readonly nativeStoryContents: string | null;
}): NativeStoryTextFidelityResult {
  if (input.nativeStoryContents === null) {
    throw new DocxPlacementError(
      'METIN_UYUSMAZLIGI',
      'Native story contents were null (omitted or unreadable).',
    );
  }

  const expectedParagraphs = normalizeStoryTextParagraphs(input.expectedBlocks);
  const nativeParagraphs = normalizeForExpectedParagraphs(input.nativeStoryContents, expectedParagraphs);

  if (nativeParagraphs.length !== expectedParagraphs.length) {
    throw new DocxPlacementError(
      'METIN_UYUSMAZLIGI',
      `Native story paragraph count mismatch: expected ${expectedParagraphs.length}, got ${nativeParagraphs.length}.`,
    );
  }

  for (let i = 0; i < expectedParagraphs.length; i += 1) {
    if (nativeParagraphs[i] !== expectedParagraphs[i]) {
      throw new DocxPlacementError(
        'METIN_UYUSMAZLIGI',
        `Native story text mismatch at paragraph ${i} (expected length=${expectedParagraphs[i]!.length}, got length=${nativeParagraphs[i]!.length}).`,
      );
    }
  }

  const expectedJoined = expectedParagraphs.join('\r');
  const nativeJoined = nativeParagraphs.join('\r');
  const expectedSha256 = createHash('sha256').update(expectedJoined, 'utf8').digest('hex');
  const nativeSha256 = createHash('sha256').update(nativeJoined, 'utf8').digest('hex');

  if (nativeSha256 !== expectedSha256) {
    throw new DocxPlacementError(
      'METIN_UYUSMAZLIGI',
      `Native story SHA-256 mismatch: expected ${expectedSha256}, got ${nativeSha256}.`,
    );
  }

  return {
    ok: true,
    paragraphCount: nativeParagraphs.length,
    characterCount: nativeJoined.length,
    expectedSha256,
    nativeSha256,
  };
}

export interface IdmlToNativeFrameMapping {
  readonly chainIndex: number;
  readonly idmlFrameId: string;
  readonly idmlPageId: string;
  readonly idmlPageIndex: number;
  readonly idmlSpreadId: string;
  readonly idmlBoundsPt: NormalizedBoundsPt;
  readonly nativeFrameId: string;
  readonly nativePageId: string;
  readonly nativePageIndex: number;
  readonly nativeSpreadId: string | null;
  readonly nativeBoundsPt: NormalizedBoundsPt;
  readonly maxBoundsDeltaPt: number;
  readonly visible: true;
  readonly overset: false;
}

export interface IdmlToNativeIdentityMapping {
  readonly stage: 'pre-save' | 'post-reopen';
  readonly idmlStoryId: string;
  readonly nativeStoryId: string;
  readonly nativePageCount: number;
  readonly frameMappings: readonly IdmlToNativeFrameMapping[];
  readonly allFramesNonOverset: true;
  readonly boundsVerified: true;
}

function buildIdmlPageIndexAndOriginLookup(idmlReport: IdmlInspectionReport): {
  readonly pageIndexById: Map<string, number>;
  readonly pageOriginById: Map<string, { readonly top: number; readonly left: number }>;
} {
  const docSpreads = idmlReport.spreads.filter((s) => s.spreadType === 'document-spread');
  const docPages = docSpreads.flatMap((s) => s.pages);

  const pageOriginById = new Map<string, { readonly top: number; readonly left: number }>();
  for (const page of docPages) {
    const origin = page.worldBounds ?? page.geometricBounds;
    pageOriginById.set(page.pageId, {
      top: origin ? origin.top : 0,
      left: origin ? origin.left : 0,
    });
  }

  // idmlReport.spreads follows ZIP archive order (alphabetical by entry path),
  // whereas InDesign doc.pages follows designmap.xml page order. When document
  // pages carry unique positive integer page names ("1", "2", "3", ...),
  // ordering by numeric page label aligns IDML pageIndex with native doc.pages.
  const pageNumbers = docPages.map((p) => (/^[1-9]\d*$/.test(p.name) ? Number(p.name) : NaN));
  const allUniquePositiveIntegers =
    docPages.length > 0 &&
    pageNumbers.every((n) => Number.isSafeInteger(n) && n >= 1) &&
    new Set(pageNumbers).size === pageNumbers.length;

  const orderedPages = allUniquePositiveIntegers
    ? [...docPages].sort((a, b) => Number(a.name) - Number(b.name))
    : docPages;

  const pageIndexById = new Map<string, number>();
  for (let idx = 0; idx < orderedPages.length; idx += 1) {
    pageIndexById.set(orderedPages[idx]!.pageId, idx);
  }

  return { pageIndexById, pageOriginById };
}

function computeIdmlFramePageLocalBoundsPt(
  idmlFrame: IdmlTextFrameRecord,
  pageOrigin: { readonly top: number; readonly left: number },
): NormalizedBoundsPt | null {
  const polygon = idmlFrame.geometry?.polygon;
  if (polygon && polygon.length >= 3) {
    const xs = polygon.map((pt) => pt.x);
    const ys = polygon.map((pt) => pt.y);
    return {
      top: Math.min(...ys) - pageOrigin.top,
      left: Math.min(...xs) - pageOrigin.left,
      bottom: Math.max(...ys) - pageOrigin.top,
      right: Math.max(...xs) - pageOrigin.left,
    };
  }
  if (idmlFrame.worldBounds) {
    return {
      top: idmlFrame.worldBounds.top - pageOrigin.top,
      left: idmlFrame.worldBounds.left - pageOrigin.left,
      bottom: idmlFrame.worldBounds.bottom - pageOrigin.top,
      right: idmlFrame.worldBounds.right - pageOrigin.left,
    };
  }
  if (idmlFrame.bounds) {
    return {
      top: idmlFrame.bounds.top,
      left: idmlFrame.bounds.left,
      bottom: idmlFrame.bounds.bottom,
      right: idmlFrame.bounds.right,
    };
  }
  return null;
}

function isDocumentActiveIdmlStory(
  story: IdmlInspectionReport['stories'][number] | undefined,
): boolean {
  return Boolean(story && story.isActive && story.storyContext === 'document-active');
}

function isValidIdmlStoryFrame(
  idmlFrame: IdmlTextFrameRecord | undefined,
  expectedStoryId: string,
): boolean {
  return Boolean(
    idmlFrame &&
      idmlFrame.parentStoryId === expectedStoryId &&
      idmlFrame.spreadType === 'document-spread',
  );
}

function validateIdmlStoryAndFrames(
  idmlReport: IdmlInspectionReport,
  expectedStoryId: string,
  expectedOrderedFrameIds: readonly string[],
): Map<string, IdmlTextFrameRecord> {
  if (expectedOrderedFrameIds.length === 0) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `expectedOrderedFrameIds cannot be empty for story "${expectedStoryId}".`,
    );
  }

  const idmlStory = idmlReport.stories.find((s) => s.storyId === expectedStoryId);
  if (!isDocumentActiveIdmlStory(idmlStory)) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `IDML story "${expectedStoryId}" is missing or not document-active.`,
    );
  }

  const idmlFrameById = new Map(idmlReport.textFrames.map((f) => [f.frameId, f]));
  for (const frameId of expectedOrderedFrameIds) {
    if (!isValidIdmlStoryFrame(idmlFrameById.get(frameId), expectedStoryId)) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_STORY_IDENTITY_MISMATCH',
        `IDML frame "${frameId}" is missing, belongs to a different story, or is not on a document spread.`,
      );
    }
  }

  return idmlFrameById;
}

function findUniqueMatchingNativeStory(
  nativeReport: NativeComposedInspectionReport,
  expectedStoryId: string,
  expectedFrameCount: number,
  expectedBlocks: readonly { readonly text: string }[],
): NativeComposedStory {
  const expectedParagraphs = normalizeStoryTextParagraphs(expectedBlocks);
  const expectedCanonicalText = expectedParagraphs.join('\r');

  // Deterministic native story match: active story + matching frame count + exact normalized text
  const matchingNativeStories = nativeReport.stories.filter((story) => {
    if (story.context !== 'document-active') return false;
    const countMatches =
      story.containerFrameIds.length === expectedFrameCount ||
      story.frameIds.length === expectedFrameCount;
    if (!countMatches || story.contents === null) return false;
    const nativeCanonical = normalizeForExpectedParagraphs(story.contents, expectedParagraphs).join('\r');
    return nativeCanonical === expectedCanonicalText;
  });

  if (matchingNativeStories.length !== 1) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Expected exactly 1 native active story matching IDML story "${expectedStoryId}" (frameCount=${expectedFrameCount}), found ${matchingNativeStories.length}.`,
    );
  }

  return matchingNativeStories[0]!;
}

function resolveNextLinkedNativeFrame(
  current: NativeComposedTextFrame,
  nativeFrameById: ReadonlyMap<string, NativeComposedTextFrame>,
  matchedStoryId: string,
): NativeComposedTextFrame | undefined {
  if (current.nextFrameId === null) {
    return undefined;
  }
  const nextFrame = nativeFrameById.get(current.nextFrameId);
  if (!nextFrame) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Broken nextFrameId "${current.nextFrameId}" from native frame "${current.id}" in story "${matchedStoryId}".`,
    );
  }
  if (nextFrame.storyId !== matchedStoryId) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Cross-story frame link from "${current.id}" (story "${matchedStoryId}") to "${nextFrame.id}" (story "${String(nextFrame.storyId)}").`,
    );
  }
  return nextFrame;
}

function assertContainerFrameIdsMatch(
  matchedStory: NativeComposedStory,
  nativeOrderedFrames: readonly NativeComposedTextFrame[],
): void {
  if (matchedStory.containerFrameIds.length === 0) {
    return;
  }
  const orderedNativeIds = nativeOrderedFrames.map((f) => f.id);
  const lengthMismatch = matchedStory.containerFrameIds.length !== orderedNativeIds.length;
  const orderMismatch =
    !lengthMismatch && matchedStory.containerFrameIds.some((id, idx) => id !== orderedNativeIds[idx]);
  if (lengthMismatch || orderMismatch) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Matched native story "${matchedStory.id}" containerFrameIds [${matchedStory.containerFrameIds.join(', ')}] do not match traversed frame chain [${orderedNativeIds.join(', ')}].`,
    );
  }
}

function traverseLinkedNativeFrameChain(
  nativeReport: NativeComposedInspectionReport,
  matchedStory: NativeComposedStory,
  expectedFrameCount: number,
): NativeComposedTextFrame[] {
  const nativeFrameById = new Map(nativeReport.textFrames.map((f) => [f.id, f]));
  const storyFrames = nativeReport.textFrames.filter((f) => f.storyId === matchedStory.id);

  if (storyFrames.length !== expectedFrameCount) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Matched native story "${matchedStory.id}" has ${storyFrames.length} textFrame(s) in document, expected ${expectedFrameCount}.`,
    );
  }

  // Head-to-tail linked frame chain traversal with cycle guard & reciprocal checks
  const headFrames = storyFrames.filter((f) => f.previousFrameId === null);
  if (headFrames.length !== 1) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Matched native story "${matchedStory.id}" must have exactly 1 head frame (previousFrameId === null), found ${headFrames.length}.`,
    );
  }

  const nativeOrderedFrames: NativeComposedTextFrame[] = [];
  const visited = new Set<string>();
  let current: NativeComposedTextFrame | undefined = headFrames[0]!;
  let expectedPrevId: string | null = null;

  while (current) {
    if (visited.has(current.id)) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_STORY_IDENTITY_MISMATCH',
        `Cycle detected in native linked frame chain at frame "${current.id}" (story "${matchedStory.id}").`,
      );
    }
    if (current.previousFrameId !== expectedPrevId) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_STORY_IDENTITY_MISMATCH',
        `Non-reciprocal previousFrameId on native frame "${current.id}": expected "${String(expectedPrevId)}", got "${String(current.previousFrameId)}".`,
      );
    }
    visited.add(current.id);
    nativeOrderedFrames.push(current);
    expectedPrevId = current.id;
    current = resolveNextLinkedNativeFrame(current, nativeFrameById, matchedStory.id);
  }

  if (nativeOrderedFrames.length !== expectedFrameCount) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Traversed native frame chain length (${nativeOrderedFrames.length}) does not match expected frame count (${expectedFrameCount}) for story "${matchedStory.id}".`,
    );
  }

  assertContainerFrameIdsMatch(matchedStory, nativeOrderedFrames);
  return nativeOrderedFrames;
}

function verifySingleFrameMapping(input: {
  readonly chainIndex: number;
  readonly idmlFrameId: string;
  readonly idmlFrame: IdmlTextFrameRecord;
  readonly nativeFrame: NativeComposedTextFrame;
  readonly nativeReport: NativeComposedInspectionReport;
  readonly nativePageById: Map<string, NativeComposedPage>;
  readonly idmlPageIndexById: Map<string, number>;
  readonly idmlPageOriginById: Map<string, { readonly top: number; readonly left: number }>;
  readonly tolerancePt: number;
}): IdmlToNativeFrameMapping {
  const {
    chainIndex,
    idmlFrameId,
    idmlFrame,
    nativeFrame,
    nativeReport,
    nativePageById,
    idmlPageIndexById,
    idmlPageOriginById,
    tolerancePt,
  } = input;

  if (!idmlFrame.pageId) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `IDML frame "${idmlFrameId}" has no resolved pageId.`,
    );
  }
  const idmlPageIndex = idmlPageIndexById.get(idmlFrame.pageId);
  const idmlPageOrigin = idmlPageOriginById.get(idmlFrame.pageId);
  if (idmlPageIndex === undefined || !idmlPageOrigin) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `IDML frame "${idmlFrameId}" references unknown document page "${idmlFrame.pageId}".`,
    );
  }

  if (nativeFrame.pageId === null) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Native frame "${nativeFrame.id}" (mapped to IDML frame "${idmlFrameId}") has pageId === null.`,
    );
  }
  const nativePage = nativePageById.get(nativeFrame.pageId);
  if (!nativePage) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Native frame "${nativeFrame.id}" references unknown native page "${nativeFrame.pageId}".`,
    );
  }

  if (nativePage.index !== idmlPageIndex) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Page index mismatch for frame "${idmlFrameId}" -> "${nativeFrame.id}": expected IDML pageIndex ${idmlPageIndex}, got nativePageIndex ${nativePage.index}.`,
    );
  }

  if (nativeFrame.visible !== true) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Native frame "${nativeFrame.id}" (mapped to "${idmlFrameId}") is not visible (visible=${String(nativeFrame.visible)}).`,
    );
  }

  if (nativeFrame.overset === true) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_DETECTED',
      `Native frame "${nativeFrame.id}" (mapped to "${idmlFrameId}") reported overset === true.`,
    );
  }
  if (nativeFrame.overset !== false) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
      `Native frame "${nativeFrame.id}" (mapped to "${idmlFrameId}") has unmeasured overset (${String(nativeFrame.overset)}).`,
    );
  }

  const idmlBoundsPt = computeIdmlFramePageLocalBoundsPt(idmlFrame, idmlPageOrigin);
  if (!idmlBoundsPt) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `IDML frame "${idmlFrameId}" lacks resolvable geometry bounds.`,
    );
  }

  if (!nativeFrame.bounds || !nativePage.bounds) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Native frame "${nativeFrame.id}" or page "${nativePage.id}" lacks geometry bounds.`,
    );
  }

  const nativeBoundsPt = normalizeNativeFrameBoundsToPageLocalPt(
    nativeFrame.bounds,
    nativePage.bounds,
    nativeReport.document.horizontalUnits,
    nativeReport.document.verticalUnits,
  );

  const maxBoundsDeltaPt = Math.max(
    Math.abs(nativeBoundsPt.top - idmlBoundsPt.top),
    Math.abs(nativeBoundsPt.left - idmlBoundsPt.left),
    Math.abs(nativeBoundsPt.bottom - idmlBoundsPt.bottom),
    Math.abs(nativeBoundsPt.right - idmlBoundsPt.right),
  );

  if (maxBoundsDeltaPt > tolerancePt) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Page-local bounds mismatch for frame "${idmlFrameId}" -> "${nativeFrame.id}": max delta ${maxBoundsDeltaPt.toFixed(3)} pt exceeds tolerance ${tolerancePt} pt.`,
    );
  }

  return {
    chainIndex,
    idmlFrameId,
    idmlPageId: idmlFrame.pageId,
    idmlPageIndex,
    idmlSpreadId: idmlFrame.spreadId,
    idmlBoundsPt,
    nativeFrameId: nativeFrame.id,
    nativePageId: nativePage.id,
    nativePageIndex: nativePage.index,
    nativeSpreadId: nativeFrame.spreadId,
    nativeBoundsPt,
    maxBoundsDeltaPt,
    visible: true,
    overset: false,
  };
}

function verifyNativeFrameMappings(input: {
  readonly idmlReport: IdmlInspectionReport;
  readonly nativeReport: NativeComposedInspectionReport;
  readonly idmlFrameById: Map<string, IdmlTextFrameRecord>;
  readonly expectedOrderedFrameIds: readonly string[];
  readonly nativeOrderedFrames: readonly NativeComposedTextFrame[];
  readonly tolerancePt: number;
}): IdmlToNativeFrameMapping[] {
  const {
    idmlReport,
    nativeReport,
    idmlFrameById,
    expectedOrderedFrameIds,
    nativeOrderedFrames,
    tolerancePt,
  } = input;

  const nativePageById = new Map<string, NativeComposedPage>(
    nativeReport.pages.map((p) => [p.id, p]),
  );
  const { pageIndexById: idmlPageIndexById, pageOriginById: idmlPageOriginById } =
    buildIdmlPageIndexAndOriginLookup(idmlReport);

  const frameMappings: IdmlToNativeFrameMapping[] = [];
  for (let i = 0; i < expectedOrderedFrameIds.length; i += 1) {
    const idmlFrameId = expectedOrderedFrameIds[i]!;
    frameMappings.push(
      verifySingleFrameMapping({
        chainIndex: i,
        idmlFrameId,
        idmlFrame: idmlFrameById.get(idmlFrameId)!,
        nativeFrame: nativeOrderedFrames[i]!,
        nativeReport,
        nativePageById,
        idmlPageIndexById,
        idmlPageOriginById,
        tolerancePt,
      }),
    );
  }
  return frameMappings;
}

export interface BuildIdmlToNativeIdentityMappingOptions {
  readonly idmlReport: IdmlInspectionReport;
  readonly nativeReport: NativeComposedInspectionReport;
  readonly expectedStoryId: string;
  readonly expectedOrderedFrameIds: readonly string[];
  readonly expectedBlocks: readonly { readonly text: string; readonly styleName?: string | null }[];
  readonly stage?: 'pre-save' | 'post-reopen';
  readonly tolerancePt?: number;
}

export function buildAndVerifyIdmlToNativeIdentityMapping(
  options: BuildIdmlToNativeIdentityMappingOptions,
): IdmlToNativeIdentityMapping {
  const stage = options.stage ?? 'pre-save';
  const tolerancePt = options.tolerancePt ?? 1.0;
  const { idmlReport, nativeReport, expectedStoryId, expectedOrderedFrameIds, expectedBlocks } = options;

  const idmlFrameById = validateIdmlStoryAndFrames(idmlReport, expectedStoryId, expectedOrderedFrameIds);
  const matchedStory = findUniqueMatchingNativeStory(
    nativeReport,
    expectedStoryId,
    expectedOrderedFrameIds.length,
    expectedBlocks,
  );
  const nativeOrderedFrames = traverseLinkedNativeFrameChain(
    nativeReport,
    matchedStory,
    expectedOrderedFrameIds.length,
  );

  if (matchedStory.overset === true) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_DETECTED',
      `Matched native story "${matchedStory.id}" reported overset === true.`,
    );
  }
  if (matchedStory.overset !== false) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
      `Matched native story "${matchedStory.id}" has unmeasured overset (${String(matchedStory.overset)}).`,
    );
  }

  const frameMappings = verifyNativeFrameMappings({
    idmlReport,
    nativeReport,
    idmlFrameById,
    expectedOrderedFrameIds,
    nativeOrderedFrames,
    tolerancePt,
  });

  return {
    stage,
    idmlStoryId: expectedStoryId,
    nativeStoryId: matchedStory.id,
    nativePageCount: nativeReport.document.pageCount,
    frameMappings,
    allFramesNonOverset: true,
    boundsVerified: true,
  };
}
