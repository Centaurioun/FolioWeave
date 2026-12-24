import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  IdmlInspectionReport,
  IdmlTextFrameRecord,
} from '../../contracts/src/index.ts';
import type { TypographyLockSpec } from '../../story-flow/src/index.ts';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
import { DocxPlacementError } from './story-placement-service.ts';

export type ComposedIdmlVerificationErrorCode =
  | 'NATIVE_COMPOSED_INSPECTION_FAILED'
  | 'NATIVE_STORY_IDENTITY_MISMATCH'
  | 'NATIVE_OVERSET_DETECTED'
  | 'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE'
  | 'NATIVE_MISSING_FONTS'
  | 'NATIVE_TYPOGRAPHY_MISMATCH';

export class ComposedIdmlVerificationError extends Error {
  readonly code: ComposedIdmlVerificationErrorCode;

  constructor(code: ComposedIdmlVerificationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ComposedIdmlVerificationError';
    this.code = code;
  }
}

const NativeIdSchema = z.union([
  z.string().min(1),
  z.number().int().nonnegative().transform((n) => String(n)),
]);
const NullableNativeIdSchema = NativeIdSchema.nullable();
const BoundsTupleSchema = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
]);

export const NativeComposedSpreadSchema = z.object({
  id: NullableNativeIdSchema,
  index: z.number().int().nonnegative(),
  pageIds: z.array(NativeIdSchema),
});

export const NativeComposedPageSchema = z.object({
  id: NativeIdSchema,
  index: z.number().int().nonnegative(),
  name: z.string().nullable(),
  spreadId: NullableNativeIdSchema,
  bounds: BoundsTupleSchema.nullable(),
});

export const NativeComposedTextFrameSchema = z.object({
  id: NativeIdSchema,
  name: z.string().nullable(),
  storyId: NullableNativeIdSchema,
  pageId: NullableNativeIdSchema,
  spreadId: NullableNativeIdSchema,
  bounds: BoundsTupleSchema.nullable(),
  visible: z.boolean().nullable(),
  previousFrameId: NullableNativeIdSchema,
  nextFrameId: NullableNativeIdSchema,
  overset: z.boolean().nullable(),
  columnCount: z.number().int().nonnegative().nullable(),
  characterCount: z.number().int().nonnegative().nullable(),
  contentsPreview: z.string().nullable(),
});

export const NativeComposedParagraphSchema = z.object({
  index: z.number().int().nonnegative(),
  styleName: z.string().nullable(),
  fontName: z.string().nullable(),
  pointSize: z.number().finite().nullable(),
  leading: z.number().finite().nullable(),
  textLength: z.number().int().nonnegative().nullable(),
});

export const NativeComposedStorySchema = z.object({
  id: NativeIdSchema,
  index: z.number().int().nonnegative(),
  name: z.string().nullable(),
  context: z.enum(['document-active', 'orphan-or-unplaced']),
  frameIds: z.array(NativeIdSchema),
  containerFrameIds: z.array(NativeIdSchema),
  overset: z.boolean().nullable(),
  characterCount: z.number().int().nonnegative().nullable(),
  paragraphCount: z.number().int().nonnegative(),
  paragraphs: z.array(NativeComposedParagraphSchema),
  contents: z.string().nullable(),
});

export const NativeComposedFontSchema = z.object({
  name: z.string().nullable(),
  fontFamily: z.string().nullable(),
  postScriptName: z.string().nullable(),
  status: z.enum(['installed', 'missing-or-uninstalled']),
  rawStatus: z.string().nullable(),
});

export const NativeComposedInspectionReportSchema = z.object({
  ok: z.literal(true),
  operation: z.literal('inspect-composed-document'),
  capturedAt: z.string().min(1),
  document: z.object({
    id: NativeIdSchema,
    name: z.string().nullable(),
    fullName: z.string().nullable(),
    filePath: z.string().nullable(),
    saved: z.boolean(),
    modified: z.boolean(),
    pageCount: z.number().int().nonnegative(),
    spreadCount: z.number().int().nonnegative(),
    storyCount: z.number().int().nonnegative(),
    textFrameCount: z.number().int().nonnegative(),
    horizontalUnits: z.string().nullable(),
    verticalUnits: z.string().nullable(),
  }),
  spreads: z.array(NativeComposedSpreadSchema),
  pages: z.array(NativeComposedPageSchema),
  textFrames: z.array(NativeComposedTextFrameSchema),
  stories: z.array(NativeComposedStorySchema),
  fonts: z.array(NativeComposedFontSchema),
  preflightSummary: z.object({
    hasOverset: z.boolean(),
    oversetStoryIds: z.array(NativeIdSchema),
    oversetFrameIds: z.array(NativeIdSchema),
    hasMissingFonts: z.boolean(),
    missingFonts: z.array(z.string()),
  }),
});

export type NativeComposedInspectionReport = z.infer<typeof NativeComposedInspectionReportSchema>;
export type NativeComposedTextFrame = z.infer<typeof NativeComposedTextFrameSchema>;
export type NativeComposedStory = z.infer<typeof NativeComposedStorySchema>;
export type NativeComposedPage = z.infer<typeof NativeComposedPageSchema>;

export interface InspectComposedNativeDocumentOptions {
  readonly runDir: string;
  readonly stepName: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number | string;
    readonly filePath?: string | null;
  };
  readonly allowUnsaved?: boolean;
  readonly includeStoryContents?: boolean;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
}

export async function inspectComposedNativeDocument(
  options: InspectComposedNativeDocumentOptions,
): Promise<NativeComposedInspectionReport> {
  const params: Record<string, unknown> = {
    operation: 'inspect-composed-document',
    expectedNativeDocumentId: options.targetDocument.nativeDocumentId,
    allowUnsaved: Boolean(options.allowUnsaved),
    includeStoryContents: options.includeStoryContents ?? true,
  };
  if (options.targetDocument.filePath !== undefined) {
    params.expectedPath = options.targetDocument.filePath;
  }

  const dispatch = await options.runner({
    runDir: options.runDir,
    stepName: options.stepName,
    params,
    timeoutMs: options.timeoutMs ?? 15_000,
  });

  const raw = dispatch.parsedResult;
  if (!raw || raw.ok !== true) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `inspect-composed-document failed for step "${options.stepName}": ${String(raw?.error ?? 'no response')}`,
    );
  }

  const parsed = NativeComposedInspectionReportSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `Invalid inspect-composed-document payload on step "${options.stepName}": ${parsed.error.message}`,
    );
  }

  return parsed.data;
}

export interface NormalizedBoundsPt {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

const PT_PER_INCH = 72;
const PT_PER_MM = PT_PER_INCH / 25.4;
const PT_PER_CM = (PT_PER_INCH * 10) / 25.4;
const PT_PER_PICA = 12;

/**
 * Resolves Adobe InDesign MeasurementUnits (canonical string or numeric enum value)
 * to a points multiplier.
 */
export function resolveMeasurementUnitToPointsFactor(unit: string | number | null | undefined): number {
  if (unit === null || unit === undefined) {
    return 1;
  }
  const normalized = String(unit).trim().replace(/^MeasurementUnits\./i, '').toUpperCase();
  switch (normalized) {
    case 'POINTS':
    case '2054188905': // 'zpoi' (InDesign MeasurementUnits.POINTS)
    case '2054190195': // 'zpts'
      return 1;
    case 'PICAS':
    case '2054187363': // 'zpic'
      return PT_PER_PICA;
    case 'INCHES':
    case '2053729891': // 'zinc'
    case 'INCHES_DECIMAL':
    case '2053729892': // 'zind'
      return PT_PER_INCH;
    case 'MILLIMETERS':
    case '2053991795': // 'zmms'
      return PT_PER_MM;
    case 'CENTIMETERS':
    case '2053336435': // 'zcms'
      return PT_PER_CM;
    case 'PIXELS':
    case '2054187384': // 'zpix'
      return 1;
    default:
      throw new ComposedIdmlVerificationError(
        'NATIVE_COMPOSED_INSPECTION_FAILED',
        `Unsupported native measurement unit: "${String(unit)}".`,
      );
  }
}

export function convertNativeBoundsToPoints(
  bounds: readonly [number, number, number, number],
  horizontalUnits: string | null | undefined,
  verticalUnits: string | null | undefined,
): NormalizedBoundsPt {
  const hFactor = resolveMeasurementUnitToPointsFactor(horizontalUnits);
  const vFactor = resolveMeasurementUnitToPointsFactor(verticalUnits);
  return {
    top: bounds[0] * vFactor,
    left: bounds[1] * hFactor,
    bottom: bounds[2] * vFactor,
    right: bounds[3] * hFactor,
  };
}

export function normalizeNativeFrameBoundsToPageLocalPt(
  frameBounds: readonly [number, number, number, number],
  pageBounds: readonly [number, number, number, number],
  horizontalUnits: string | null | undefined,
  verticalUnits: string | null | undefined,
): NormalizedBoundsPt {
  const framePt = convertNativeBoundsToPoints(frameBounds, horizontalUnits, verticalUnits);
  const pagePt = convertNativeBoundsToPoints(pageBounds, horizontalUnits, verticalUnits);
  return {
    top: framePt.top - pagePt.top,
    left: framePt.left - pagePt.left,
    bottom: framePt.bottom - pagePt.top,
    right: framePt.right - pagePt.left,
  };
}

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
  const nativeParagraphs = normalizeNativeStoryContentsToParagraphs(input.nativeStoryContents);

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

  if (expectedOrderedFrameIds.length === 0) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `expectedOrderedFrameIds cannot be empty for story "${expectedStoryId}".`,
    );
  }

  const idmlStory = idmlReport.stories.find((s) => s.storyId === expectedStoryId);
  if (!idmlStory || !idmlStory.isActive || idmlStory.storyContext !== 'document-active') {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `IDML story "${expectedStoryId}" is missing or not document-active.`,
    );
  }

  const idmlFrameById = new Map(idmlReport.textFrames.map((f) => [f.frameId, f]));
  for (const frameId of expectedOrderedFrameIds) {
    const idmlFrame = idmlFrameById.get(frameId);
    if (!idmlFrame || idmlFrame.parentStoryId !== expectedStoryId || idmlFrame.spreadType !== 'document-spread') {
      throw new ComposedIdmlVerificationError(
        'NATIVE_STORY_IDENTITY_MISMATCH',
        `IDML frame "${frameId}" is missing, belongs to a different story, or is not on a document spread.`,
      );
    }
  }

  const expectedCanonicalText = normalizeStoryTextParagraphs(expectedBlocks).join('\r');

  // Deterministic native story match: active story + matching frame count + exact normalized text
  const matchingNativeStories = nativeReport.stories.filter((story) => {
    if (story.context !== 'document-active') return false;
    const countMatches =
      story.containerFrameIds.length === expectedOrderedFrameIds.length ||
      story.frameIds.length === expectedOrderedFrameIds.length;
    if (!countMatches || story.contents === null) return false;
    const nativeCanonical = normalizeNativeStoryContentsToParagraphs(story.contents).join('\r');
    return nativeCanonical === expectedCanonicalText;
  });

  if (matchingNativeStories.length !== 1) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Expected exactly 1 native active story matching IDML story "${expectedStoryId}" (frameCount=${expectedOrderedFrameIds.length}), found ${matchingNativeStories.length}.`,
    );
  }

  const matchedStory = matchingNativeStories[0]!;
  const nativeFrameById = new Map(nativeReport.textFrames.map((f) => [f.id, f]));
  const storyFrames = nativeReport.textFrames.filter((f) => f.storyId === matchedStory.id);

  if (storyFrames.length !== expectedOrderedFrameIds.length) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Matched native story "${matchedStory.id}" has ${storyFrames.length} textFrame(s) in document, expected ${expectedOrderedFrameIds.length}.`,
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

    if (current.nextFrameId === null) {
      current = undefined;
    } else {
      const nextFrame = nativeFrameById.get(current.nextFrameId);
      if (!nextFrame) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_STORY_IDENTITY_MISMATCH',
          `Broken nextFrameId "${current.nextFrameId}" from native frame "${current.id}" in story "${matchedStory.id}".`,
        );
      }
      if (nextFrame.storyId !== matchedStory.id) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_STORY_IDENTITY_MISMATCH',
          `Cross-story frame link from "${current.id}" (story "${matchedStory.id}") to "${nextFrame.id}" (story "${String(nextFrame.storyId)}").`,
        );
      }
      current = nextFrame;
    }
  }

  if (nativeOrderedFrames.length !== expectedOrderedFrameIds.length) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Traversed native frame chain length (${nativeOrderedFrames.length}) does not match expected frame count (${expectedOrderedFrameIds.length}) for story "${matchedStory.id}".`,
    );
  }

  if (matchedStory.containerFrameIds.length > 0) {
    const orderedNativeIds = nativeOrderedFrames.map((f) => f.id);
    if (
      matchedStory.containerFrameIds.length !== orderedNativeIds.length ||
      matchedStory.containerFrameIds.some((id, idx) => id !== orderedNativeIds[idx])
    ) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_STORY_IDENTITY_MISMATCH',
        `Matched native story "${matchedStory.id}" containerFrameIds [${matchedStory.containerFrameIds.join(', ')}] do not match traversed frame chain [${orderedNativeIds.join(', ')}].`,
      );
    }
  }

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

  const nativePageById = new Map<string, NativeComposedPage>(
    nativeReport.pages.map((p) => [p.id, p]),
  );
  const { pageIndexById: idmlPageIndexById, pageOriginById: idmlPageOriginById } =
    buildIdmlPageIndexAndOriginLookup(idmlReport);

  const frameMappings: IdmlToNativeFrameMapping[] = [];

  for (let i = 0; i < expectedOrderedFrameIds.length; i += 1) {
    const idmlFrameId = expectedOrderedFrameIds[i]!;
    const idmlFrame = idmlFrameById.get(idmlFrameId)!;
    const nativeFrame = nativeOrderedFrames[i]!;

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

    frameMappings.push({
      chainIndex: i,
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
    });
  }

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

export interface ExpectedStyleMetric {
  readonly pointSize: number;
  readonly leading: number;
}

export interface VerifyComposedNativeTypographyOptions {
  readonly nativeReport: NativeComposedInspectionReport;
  readonly targetNativeStoryId: string;
  readonly mappedNativeFrameIds?: readonly string[];
  readonly expectedBlocks?: readonly { readonly text: string; readonly styleName?: string | null }[];
  readonly expectedFontFamilies?: readonly string[];
  readonly expectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly expectedTypography?: TypographyLockSpec;
  readonly metricTolerancePt?: number;
}

export interface ComposedNativeTypographyVerificationResult {
  readonly ok: true;
  readonly targetNativeStoryId: string;
  readonly paragraphCount: number;
  readonly installedFontCount: number;
  readonly verifiedFontFamilies: readonly string[];
  readonly zeroOversetVerified: true;
  readonly zeroMissingFontsVerified: true;
}

function stripParagraphStylePrefix(styleName: string): string {
  return styleName.startsWith('ParagraphStyle/')
    ? styleName.slice('ParagraphStyle/'.length)
    : styleName;
}

export function verifyComposedNativeTypographyAndFonts(
  options: VerifyComposedNativeTypographyOptions,
): ComposedNativeTypographyVerificationResult {
  const { nativeReport, targetNativeStoryId } = options;
  const metricTolerancePt = options.metricTolerancePt ?? 0.1;

  const targetStory = nativeReport.stories.find((s) => s.id === targetNativeStoryId);
  if (!targetStory) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_STORY_IDENTITY_MISMATCH',
      `Target native story "${targetNativeStoryId}" not found in native inspection report.`,
    );
  }

  // 1. Fail closed on any overset or unmeasurable overset
  if (nativeReport.preflightSummary.hasOverset) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_DETECTED',
      `Native preflight reported overset (stories=[${nativeReport.preflightSummary.oversetStoryIds.join(', ')}], frames=[${nativeReport.preflightSummary.oversetFrameIds.join(', ')}]).`,
    );
  }
  if (targetStory.overset === true) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_DETECTED',
      `Target native story "${targetNativeStoryId}" has overset === true.`,
    );
  }
  if (targetStory.overset !== false) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
      `Target native story "${targetNativeStoryId}" has unmeasured overset (${String(targetStory.overset)}).`,
    );
  }
  const mappedSet = options.mappedNativeFrameIds ? new Set(options.mappedNativeFrameIds) : null;
  for (const frame of nativeReport.textFrames) {
    if ((mappedSet && mappedSet.has(frame.id)) || frame.storyId === targetNativeStoryId) {
      if (frame.overset === true) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_OVERSET_DETECTED',
          `Native text frame "${frame.id}" in story "${targetNativeStoryId}" has overset === true.`,
        );
      }
      if (frame.overset !== false) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
          `Native text frame "${frame.id}" in story "${targetNativeStoryId}" has unmeasured overset (${String(frame.overset)}).`,
        );
      }
    }
  }

  // 2. Fail closed on missing or uninstalled fonts
  if (
    nativeReport.preflightSummary.hasMissingFonts ||
    nativeReport.preflightSummary.missingFonts.length > 0
  ) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_MISSING_FONTS',
      `Native preflight reported missing fonts: [${nativeReport.preflightSummary.missingFonts.join(', ')}].`,
    );
  }

  const installedFonts = nativeReport.fonts.filter((f) => f.status === 'installed');
  if (installedFonts.length !== nativeReport.fonts.length) {
    const uninstalled = nativeReport.fonts
      .filter((f) => f.status !== 'installed')
      .map((f) => f.name ?? f.fontFamily ?? f.postScriptName ?? 'unknown');
    throw new ComposedIdmlVerificationError(
      'NATIVE_MISSING_FONTS',
      `Native document contains non-installed fonts: [${uninstalled.join(', ')}].`,
    );
  }

  const verifiedFontFamilies: string[] = [];
  if (options.expectedFontFamilies && options.expectedFontFamilies.length > 0) {
    for (const family of options.expectedFontFamilies) {
      const targetLower = family.toLowerCase();
      const matched = installedFonts.some((font) => {
        const ff = font.fontFamily?.toLowerCase();
        const nm = font.name?.toLowerCase();
        const ps = font.postScriptName?.toLowerCase();
        return (
          ff === targetLower ||
          nm === targetLower ||
          (nm !== undefined && nm.startsWith(`${targetLower}\t`)) ||
          (ps !== undefined && (ps === targetLower || ps.startsWith(targetLower)))
        );
      });
      if (!matched) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_MISSING_FONTS',
          `Expected font family "${family}" is not installed in native document fonts.`,
        );
      }
      verifiedFontFamilies.push(family);
    }
  }

  // 3. Per-style typography & expectedTypography validation (fail closed)
  const normalizedMetrics = new Map<string, ExpectedStyleMetric>();
  if (options.expectedStyleMetrics) {
    for (const [key, metric] of Object.entries(options.expectedStyleMetrics)) {
      normalizedMetrics.set(key, metric);
      normalizedMetrics.set(stripParagraphStylePrefix(key), metric);
    }
  }

  const hasExpectedStyleMetrics =
    options.expectedStyleMetrics !== undefined && Object.keys(options.expectedStyleMetrics).length > 0;
  if (options.expectedBlocks !== undefined) {
    if (!hasExpectedStyleMetrics && !options.expectedTypography) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Expected expectedStyleMetrics or expectedTypography when expectedBlocks are provided for story "${targetNativeStoryId}".`,
      );
    }
    if (targetStory.paragraphs.length !== options.expectedBlocks.length) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Native story "${targetNativeStoryId}" paragraph count (${targetStory.paragraphs.length}) does not match expected blocks (${options.expectedBlocks.length}).`,
      );
    }
  }

  for (let i = 0; i < targetStory.paragraphs.length; i += 1) {
    const para = targetStory.paragraphs[i]!;
    if (typeof para.styleName !== 'string' || para.styleName.trim().length === 0) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Paragraph ${i} in story "${targetNativeStoryId}" is missing a non-empty native styleName (got ${String(para.styleName)}).`,
      );
    }

    const expectedBlockStyle = options.expectedBlocks?.[i]?.styleName ?? null;
    if (expectedBlockStyle !== null) {
      if (stripParagraphStylePrefix(para.styleName) !== stripParagraphStylePrefix(expectedBlockStyle)) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_TYPOGRAPHY_MISMATCH',
          `Paragraph ${i} style mismatch: expected "${expectedBlockStyle}", got "${para.styleName}".`,
        );
      }
    }

    if (typeof para.pointSize !== 'number' || !Number.isFinite(para.pointSize) || para.pointSize <= 0) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Paragraph ${i} (${para.styleName}) has invalid or missing pointSize (${String(para.pointSize)}).`,
      );
    }
    if (typeof para.leading !== 'number' || !Number.isFinite(para.leading) || para.leading <= 0) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Paragraph ${i} (${para.styleName}) has invalid or missing leading (${String(para.leading)}).`,
      );
    }

    const matchedMetric =
      normalizedMetrics.get(para.styleName) ??
      normalizedMetrics.get(stripParagraphStylePrefix(para.styleName));

    if (options.expectedStyleMetrics !== undefined && !matchedMetric) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Paragraph ${i} style "${para.styleName}" has no entry in expectedStyleMetrics.`,
      );
    }

    const targetMetric: ExpectedStyleMetric | undefined =
      matchedMetric ??
      (options.expectedStyleMetrics === undefined && options.expectedTypography
        ? { pointSize: options.expectedTypography.fontSizePt, leading: options.expectedTypography.leadingPt }
        : undefined);

    if (targetMetric) {
      if (Math.abs(para.pointSize - targetMetric.pointSize) > metricTolerancePt) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_TYPOGRAPHY_MISMATCH',
          `Paragraph ${i} (${para.styleName}) pointSize mismatch: expected ${targetMetric.pointSize} pt, got ${para.pointSize} pt.`,
        );
      }
      if (Math.abs(para.leading - targetMetric.leading) > metricTolerancePt) {
        throw new ComposedIdmlVerificationError(
          'NATIVE_TYPOGRAPHY_MISMATCH',
          `Paragraph ${i} (${para.styleName}) leading mismatch: expected ${targetMetric.leading} pt, got ${para.leading} pt.`,
        );
      }
    }
  }

  return {
    ok: true,
    targetNativeStoryId,
    paragraphCount: targetStory.paragraphs.length,
    installedFontCount: installedFonts.length,
    verifiedFontFamilies,
    zeroOversetVerified: true,
    zeroMissingFontsVerified: true,
  };
}
