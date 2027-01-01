import { DEFAULT_TURKISH_TYPOGRAPHY_LOCK, type TypographyLockSpec } from '../../packages/story-flow/src/index.ts';
import type { IdmlInspectionReport, IdmlStyleRecord, IdmlTextFrameRecord, IssueCompositionRequest } from '../../packages/contracts/src/index.ts';

export interface ResolvedIdmlDerivedTypography {
  typography: TypographyLockSpec;
  bodyStyleId: string | null;
  bodyStyleName: string | null;
  fontSizeSource: 'idml-style' | 'default-fallback';
  leadingSource: 'idml-style' | 'default-fallback';
  frameColumnGuttersPt: number[];
  warnings: string[];
}

function positivePoints(value: unknown): number | null {
  const points = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof points === 'number' && Number.isFinite(points) && points > 0 ? points : null;
}

function resolveStyleChainNumericValues(
  stylesById: ReadonlyMap<string, IdmlStyleRecord>,
  startStyleId: string | null,
): { styleName: string | null; pointSize: number | null; leadingPt: number | null } {
  if (!startStyleId) return { styleName: null, pointSize: null, leadingPt: null };
  const visited = new Set<string>();
  let currentId: string | null = startStyleId;
  let styleName: string | null = null;
  let pointSize: number | null = null;
  let leadingPt: number | null = null;

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const style = stylesById.get(currentId);
    if (!style) break;
    styleName ??= style.name;
    pointSize ??= positivePoints(style.pointSize);
    leadingPt ??= positivePoints(style.leading);
    if (pointSize !== null && leadingPt !== null) break;
    currentId = style.basedOn;
  }
  return { styleName, pointSize, leadingPt };
}

export function resolveIdmlDerivedTypography(input: {
  report: IdmlInspectionReport;
  articleItem: IssueCompositionRequest['articles'][number];
  orderedFrames: readonly IdmlTextFrameRecord[];
  templatePageBounds: { top: number; left: number; bottom: number; right: number };
  templateFrameBounds: { top: number; left: number; bottom: number; right: number };
  fallbackColumnGutterPt?: number;
}): ResolvedIdmlDerivedTypography {
  const {
    report,
    articleItem,
    orderedFrames,
    templatePageBounds,
    templateFrameBounds,
    fallbackColumnGutterPt = 12,
  } = input;
  const warnings: string[] = [];
  const paragraphStylesById = new Map<string, IdmlStyleRecord>(
    report.styles.filter((style) => style.kind === 'paragraph').map((style) => [style.styleId, style]),
  );

  const bodyMapping =
    articleItem.roleStyleMappings.find((mapping) => mapping.role === 'body') ??
    articleItem.roleStyleMappings[0];
  const bodyStyleId = bodyMapping?.paragraphStyleId ?? null;
  const resolvedStyle = resolveStyleChainNumericValues(paragraphStylesById, bodyStyleId);

  let fontSizePt = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt;
  let fontSizeSource: 'idml-style' | 'default-fallback' = 'default-fallback';
  if (resolvedStyle.pointSize !== null) {
    fontSizePt = resolvedStyle.pointSize;
    fontSizeSource = 'idml-style';
  } else {
    warnings.push(
      `IDML paragraph style "${bodyStyleId ?? 'unknown'}" omits numeric pointSize; falling back to DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt (${DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt}pt).`,
    );
  }

  let leadingPt = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt;
  let leadingSource: 'idml-style' | 'default-fallback' = 'default-fallback';
  if (resolvedStyle.leadingPt !== null) {
    leadingPt = resolvedStyle.leadingPt;
    leadingSource = 'idml-style';
  } else {
    warnings.push(
      `IDML paragraph style "${bodyStyleId ?? 'unknown'}" omits numeric leading; falling back to DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt (${DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt}pt).`,
    );
  }

  const pageWidthPt = templatePageBounds.right - templatePageBounds.left;
  const pageHeightPt = templatePageBounds.bottom - templatePageBounds.top;
  const frameWidthPt = templateFrameBounds.right - templateFrameBounds.left;
  const frameHeightPt = templateFrameBounds.bottom - templateFrameBounds.top;
  const maxHorizontalMargin = Math.max(0, Number(((pageWidthPt - frameWidthPt) / 2).toFixed(4)));
  const maxVerticalMargin = Math.max(0, Number(((pageHeightPt - frameHeightPt) / 2).toFixed(4)));
  const defaultMargins = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt;
  const marginsPt = {
    top: Math.min(defaultMargins.top, maxVerticalMargin),
    right: Math.min(defaultMargins.right, maxHorizontalMargin),
    bottom: Math.min(defaultMargins.bottom, maxVerticalMargin),
    left: Math.min(defaultMargins.left, maxHorizontalMargin),
  };

  const frameColumnGuttersPt = orderedFrames.map((frame) => {
    const columns = frame.columnCount ?? 1;
    if (columns <= 1) return 0;
    if (typeof frame.columnGutterPt === 'number' && Number.isFinite(frame.columnGutterPt) && frame.columnGutterPt >= 0) {
      return frame.columnGutterPt;
    }
    warnings.push(
      `IDML TextFrame "${frame.frameId}" has ${columns} columns without TextColumnGutter; falling back to ${fallbackColumnGutterPt}pt gutter.`,
    );
    return fallbackColumnGutterPt;
  });

  const typography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    fontSizePt,
    leadingPt,
    marginsPt,
    insetPt: { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt },
  };

  return {
    typography,
    bodyStyleId,
    bodyStyleName: resolvedStyle.styleName,
    fontSizeSource,
    leadingSource,
    frameColumnGuttersPt,
    warnings,
  };
}
