import type { TypographyLockSpec } from '../../../story-flow/src/index.ts';
import {
  ComposedIdmlVerificationError,
  type NativeComposedInspectionReport,
  type NativeComposedStory,
  type NativeComposedTextFrame,
} from './native-verification-contracts.ts';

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

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function assertFrameNotOverset(
  frame: NativeComposedTextFrame,
  targetNativeStoryId: string,
): void {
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

function assertZeroOversetForStoryAndFrames(
  nativeReport: NativeComposedInspectionReport,
  targetStory: NativeComposedStory,
  targetNativeStoryId: string,
  mappedNativeFrameIds?: readonly string[],
): void {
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
  const mappedSet = mappedNativeFrameIds ? new Set(mappedNativeFrameIds) : null;
  for (const frame of nativeReport.textFrames) {
    const isTargetFrame = (mappedSet && mappedSet.has(frame.id)) || frame.storyId === targetNativeStoryId;
    if (isTargetFrame) {
      assertFrameNotOverset(frame, targetNativeStoryId);
    }
  }
}

function isFontFamilyInstalled(
  installedFonts: NativeComposedInspectionReport['fonts'],
  family: string,
): boolean {
  if (!family.trim()) return false;
  const targetLower = family.toLowerCase();
  return installedFonts.some((font) => {
    const ff = font.fontFamily?.toLowerCase();
    const nm = font.name?.toLowerCase();
    const ps = font.postScriptName?.toLowerCase();
    return (
      ff === targetLower ||
      nm === targetLower ||
      (nm !== undefined && nm.startsWith(`${targetLower}\t`)) ||
      (ps !== undefined && (ps === targetLower || ps.startsWith(targetLower + '-')))
    );
  });
}

function collectInstalledFontsOrThrow(
  nativeReport: NativeComposedInspectionReport,
): NativeComposedInspectionReport['fonts'] {
  if (
    nativeReport.fonts.some(f => (f.rangeUse?.unavailable ?? 0) > 0) ||
    nativeReport.preflightSummary.hasMissingFonts ||
    nativeReport.preflightSummary.missingFonts.length > 0
  ) {
    const usage = nativeReport.fonts.filter(f => f.rangeUse).map(f =>
      [f.postScriptName, f.rangeUse?.installed, f.rangeUse?.documentLocal, f.rangeUse?.unavailable]);
    throw new ComposedIdmlVerificationError(
      'NATIVE_MISSING_FONTS',
      `Native preflight reported missing fonts: [${nativeReport.preflightSummary.missingFonts.join(', ')}].` +
        (usage.length ? ' Ranges [PostScript,installed,local,unavailable] ' + JSON.stringify(usage.slice(0, 10)) : ''),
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

  return installedFonts;
}

function verifyInstalledFontsAndExpectedFamilies(
  nativeReport: NativeComposedInspectionReport,
  expectedFontFamilies?: readonly string[],
): { readonly installedFontCount: number; readonly verifiedFontFamilies: readonly string[] } {
  const installedFonts = collectInstalledFontsOrThrow(nativeReport);
  const verifiedFontFamilies: string[] = [];

  for (const family of expectedFontFamilies ?? []) {
    if (!isFontFamilyInstalled(installedFonts, family)) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_MISSING_FONTS',
        `Expected font family "${family}" is not installed in native document fonts.`,
      );
    }
    verifiedFontFamilies.push(family);
  }

  return {
    installedFontCount: installedFonts.length,
    verifiedFontFamilies,
  };
}

function buildNormalizedStyleMetricLookup(
  expectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>,
): Map<string, ExpectedStyleMetric> {
  const normalizedMetrics = new Map<string, ExpectedStyleMetric>();
  if (expectedStyleMetrics) {
    for (const [key, metric] of Object.entries(expectedStyleMetrics)) {
      normalizedMetrics.set(key, metric);
      normalizedMetrics.set(stripParagraphStylePrefix(key), metric);
    }
  }
  return normalizedMetrics;
}

function assertParagraphStyleAndMetrics(
  index: number,
  para: NativeComposedStory['paragraphs'][number],
  targetNativeStoryId: string,
  expectedBlockStyle: string | null,
): { readonly styleName: string; readonly pointSize: number; readonly leading: number } {
  if (typeof para.styleName !== 'string' || para.styleName.trim().length === 0) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} in story "${targetNativeStoryId}" is missing a non-empty native styleName (got ${String(para.styleName)}).`,
    );
  }

  if (
    expectedBlockStyle !== null &&
    stripParagraphStylePrefix(para.styleName) !== stripParagraphStylePrefix(expectedBlockStyle)
  ) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} style mismatch: expected "${expectedBlockStyle}", got "${para.styleName}".`,
    );
  }

  if (!isPositiveFiniteNumber(para.pointSize)) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} (${para.styleName}) has invalid or missing pointSize (${String(para.pointSize)}).`,
    );
  }
  if (!isPositiveFiniteNumber(para.leading)) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} (${para.styleName}) has invalid or missing leading (${String(para.leading)}).`,
    );
  }

  return { styleName: para.styleName, pointSize: para.pointSize, leading: para.leading };
}

function assertExpectedMetricWithinTolerance(
  index: number,
  actual: { readonly styleName: string; readonly pointSize: number; readonly leading: number },
  targetMetric: ExpectedStyleMetric,
  metricTolerancePt: number,
): void {
  if (Math.abs(actual.pointSize - targetMetric.pointSize) > metricTolerancePt) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} (${actual.styleName}) pointSize mismatch: expected ${targetMetric.pointSize} pt, got ${actual.pointSize} pt.`,
    );
  }
  if (Math.abs(actual.leading - targetMetric.leading) > metricTolerancePt) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} (${actual.styleName}) leading mismatch: expected ${targetMetric.leading} pt, got ${actual.leading} pt.`,
    );
  }
}

function verifySingleParagraphTypography(input: {
  readonly index: number;
  readonly para: NativeComposedStory['paragraphs'][number];
  readonly targetNativeStoryId: string;
  readonly expectedBlockStyle: string | null;
  readonly expectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly normalizedMetrics: Map<string, ExpectedStyleMetric>;
  readonly expectedTypography?: TypographyLockSpec;
  readonly metricTolerancePt: number;
}): void {
  const {
    index,
    para,
    targetNativeStoryId,
    expectedBlockStyle,
    expectedStyleMetrics,
    normalizedMetrics,
    expectedTypography,
    metricTolerancePt,
  } = input;

  const actual = assertParagraphStyleAndMetrics(
    index,
    para,
    targetNativeStoryId,
    expectedBlockStyle,
  );

  const matchedMetric =
    normalizedMetrics.get(actual.styleName) ??
    normalizedMetrics.get(stripParagraphStylePrefix(actual.styleName));

  if (expectedStyleMetrics !== undefined && !matchedMetric) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_TYPOGRAPHY_MISMATCH',
      `Paragraph ${index} style "${actual.styleName}" has no entry in expectedStyleMetrics.`,
    );
  }

  const targetMetric: ExpectedStyleMetric | undefined =
    matchedMetric ??
    (expectedStyleMetrics === undefined && expectedTypography
      ? { pointSize: expectedTypography.fontSizePt, leading: expectedTypography.leadingPt }
      : undefined);

  if (targetMetric) {
    assertExpectedMetricWithinTolerance(index, actual, targetMetric, metricTolerancePt);
  }
}

function verifyParagraphTypographyMetrics(input: {
  readonly targetStory: NativeComposedStory;
  readonly targetNativeStoryId: string;
  readonly expectedBlocks?: readonly { readonly text: string; readonly styleName?: string | null }[];
  readonly expectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly expectedTypography?: TypographyLockSpec;
  readonly metricTolerancePt: number;
}): void {
  const {
    targetStory,
    targetNativeStoryId,
    expectedBlocks,
    expectedStyleMetrics,
    expectedTypography,
    metricTolerancePt,
  } = input;

  const normalizedMetrics = buildNormalizedStyleMetricLookup(expectedStyleMetrics);
  const hasExpectedStyleMetrics =
    expectedStyleMetrics !== undefined && Object.keys(expectedStyleMetrics).length > 0;

  if (expectedBlocks !== undefined) {
    if (!hasExpectedStyleMetrics && !expectedTypography) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Expected expectedStyleMetrics or expectedTypography when expectedBlocks are provided for story "${targetNativeStoryId}".`,
      );
    }
    if (targetStory.paragraphs.length !== expectedBlocks.length) {
      throw new ComposedIdmlVerificationError(
        'NATIVE_TYPOGRAPHY_MISMATCH',
        `Native story "${targetNativeStoryId}" paragraph count (${targetStory.paragraphs.length}) does not match expected blocks (${expectedBlocks.length}).`,
      );
    }
  }

  for (let i = 0; i < targetStory.paragraphs.length; i += 1) {
    verifySingleParagraphTypography({
      index: i,
      para: targetStory.paragraphs[i]!,
      targetNativeStoryId,
      expectedBlockStyle: expectedBlocks?.[i]?.styleName ?? null,
      expectedStyleMetrics,
      normalizedMetrics,
      expectedTypography,
      metricTolerancePt,
    });
  }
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
  assertZeroOversetForStoryAndFrames(
    nativeReport,
    targetStory,
    targetNativeStoryId,
    options.mappedNativeFrameIds,
  );

  // 2. Fail closed on missing or uninstalled fonts
  const { installedFontCount, verifiedFontFamilies } = verifyInstalledFontsAndExpectedFamilies(
    nativeReport,
    options.expectedFontFamilies,
  );

  // 3. Per-style typography & expectedTypography validation (fail closed)
  verifyParagraphTypographyMetrics({
    targetStory,
    targetNativeStoryId,
    expectedBlocks: options.expectedBlocks,
    expectedStyleMetrics: options.expectedStyleMetrics,
    expectedTypography: options.expectedTypography,
    metricTolerancePt,
  });

  return {
    ok: true,
    targetNativeStoryId,
    paragraphCount: targetStory.paragraphs.length,
    installedFontCount,
    verifiedFontFamilies,
    zeroOversetVerified: true,
    zeroMissingFontsVerified: true,
  };
}
