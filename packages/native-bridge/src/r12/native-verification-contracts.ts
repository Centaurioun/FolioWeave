import { z } from 'zod';
import { NativeFontReconciliationEntrySchema } from '../../../contracts/src/r14/native-composition-delivery.ts';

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
  lineCount: z.number().int().nonnegative().nullable().optional(),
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
  uniformTracking: z.number().finite().nullable().optional(),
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
  rangeUse: z.object({
    installed: z.number().int().nonnegative(),
    documentLocal: z.number().int().nonnegative(),
    unavailable: z.number().int().nonnegative(),
  }).strict().refine(r => r.documentLocal <= r.installed).optional(),
  name: z.string().nullable(),
  fontFamily: z.string().nullable(),
  postScriptName: z.string().nullable(),
  status: z.enum(['installed', 'missing-or-uninstalled']),
  rawStatus: z.string().nullable(),
});


const count = z.number().int().nonnegative();
export const LinkRoots = z.object({ inside: count, outside: count, unresolved: count }).strict();

export const NativeComposedInspectionReportSchema = z.object({
  ok: z.literal(true),
  operation: z.literal('inspect-composed-document'),
  recomposed: z.boolean().optional(),
  graphicMeasurements: z.array(z.object({
    mediaKind: z.enum(['raster','placed-artwork','unknown']).optional(),
    pageId: NullableNativeIdSchema,
    bounds: BoundsTupleSchema.nullable(),
    effectivePpi: z.tuple([z.number().finite().positive(), z.number().finite().positive()]).nullable(),
  }).strict()).nullable().optional(),
  linkSummary: z.object({
    roots: LinkRoots.optional(),
    total: z.number().int().nonnegative(),
    normal: z.number().int().nonnegative(),
    embedded: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    modified: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }).strict().optional(),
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
  fontReconciliation: z.array(NativeFontReconciliationEntrySchema).optional(),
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
