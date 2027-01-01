import { invertTransform, parseAffineTransform, polygonBounds, transformBounds, transformPolygon } from '../../packages/idml-core/src/geometry.ts';
import { parseSafeXml } from '../../packages/idml-core/src/xml-security-gate.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  type LayoutFrameGeometry,
  type TypographyLockSpec,
} from '../../packages/story-flow/src/index.ts';
import type {
  IdmlInspectionReport,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  IssueCompositionRequest,
} from '../../packages/contracts/src/index.ts';
import { CompositionRefusalError } from './compiled-manuscript-composition.ts';

export interface ResolvedIdmlDerivedTypography {
  typography: TypographyLockSpec;
  bodyStyleId: string | null;
  bodyStyleName: string | null;
  fontSizeSource: 'idml-style' | 'default-fallback';
  leadingSource: 'idml-style' | 'default-fallback';
  frameColumnGuttersPt: number[];
  warnings: string[];
}

export interface ResolvedInitialFrameEntry {
  frame: IdmlTextFrameRecord;
  pageIndex: number;
  pageId: string;
  spreadId: string;
  widthPt: number;
  heightPt: number;
  topPt: number;
  leftPt: number;
  marginsPt?: TypographyLockSpec["marginsPt"] | null;
  pageBoundsPt: { top: number; left: number; bottom: number; right: number };
  frameBoundsPt: { top: number; left: number; bottom: number; right: number };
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
    if (styleName === null) styleName = style.name;
    if (pointSize === null && typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0) {
      pointSize = style.pointSize;
    }
    if (leadingPt === null && typeof style.leading === 'string') {
      const trimmed = style.leading.trim();
      if (trimmed.length > 0 && trimmed.toLowerCase() !== 'auto') {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) {
          leadingPt = parsed;
        }
      }
    }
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

const roundPt = (value: number): number => {
  const rounded = Number(value.toFixed(4));
  return rounded === 0 ? 0 : rounded;
};

export function resolveOrderedInitialFrames(input: {
  report: IdmlInspectionReport;
  designmapBuffer: Buffer | undefined;
  orderedFrameIds: readonly string[];
  activeFrames: readonly IdmlTextFrameRecord[];
}): ResolvedInitialFrameEntry[] {
  const { report, designmapBuffer, orderedFrameIds, activeFrames } = input;
  if (!designmapBuffer) throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
  const doc = parseSafeXml<Array<{ Document?: Array<{ 'idPkg:Spread'?: unknown; ':@'?: Record<string, string> }> }>>(
    designmapBuffer,
    'designmap.xml',
    { preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_' },
  );
  const registered = doc
    .flatMap((root) => root.Document ?? [])
    .filter((node) => node['idPkg:Spread'] !== undefined)
    .map((node) => node[':@']?.['@_src']);
  const spreads = report.spreads.filter((spread) => spread.spreadType === 'document-spread');
  if (!registered.length || registered.length !== spreads.length || new Set(registered).size !== registered.length) {
    throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
  }
  const pages = registered.flatMap((spreadPath) => {
    const spread = spreads.find((candidate) => candidate.filePath === spreadPath);
    if (!spread) throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
    return spread.pages.map((page) => ({ page, spreadId: spread.spreadId }));
  });
  if (pages.length !== report.counts.pages || new Set(pages.map((entry) => entry.page.pageId)).size !== pages.length) {
    throw new CompositionRefusalError('OVERFLOW_PAGE_ORDER_UNAVAILABLE');
  }

  let previousPage = -1;
  return orderedFrameIds.map((frameId) => {
    const frame = activeFrames.find((candidate) => candidate.frameId === frameId);
    const pageIndex = pages.findIndex((entry) => entry.page.pageId === frame?.pageId && entry.spreadId === frame?.spreadId);
    const page = pages[pageIndex]?.page;
    const box = frame?.worldBounds;
    const origin = page?.worldBounds;
    if (
      !frame?.pageId ||
      !frame.parentStoryResolved ||
      frame.nestingDepth ||
      frame.resolutionConfidence !== 'exact' ||
      pageIndex < previousPage ||
      !page ||
      !box ||
      !origin ||
      box.bottom <= box.top ||
      box.right <= box.left ||
      origin.bottom <= origin.top ||
      origin.right <= origin.left
    ) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    previousPage = pageIndex;
  if (!page?.rawBounds || !page.itemTransform) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
    }
    const pageTransformResolution = parseAffineTransform(page.itemTransform);
    if (pageTransformResolution.status !== 'resolved') {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
    }
    const inversePageTransform = invertTransform(pageTransformResolution.transform);
    if (inversePageTransform.status !== 'resolved') {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
    }
    const pageLocalFrameBounds =
      frame.geometry?.polygon && frame.geometry.polygon.length >= 3
        ? polygonBounds(transformPolygon(inversePageTransform.transform, frame.geometry.polygon))
        : transformBounds(inversePageTransform.transform, box);
    const frameTopPt = roundPt(pageLocalFrameBounds.top);
    const frameLeftPt = roundPt(pageLocalFrameBounds.left);
    const frameWidthPt = roundPt(pageLocalFrameBounds.right - pageLocalFrameBounds.left);
    const frameHeightPt = roundPt(pageLocalFrameBounds.bottom - pageLocalFrameBounds.top);
    const currentPageWidthPt = roundPt(page.rawBounds.right - page.rawBounds.left);
    const currentPageHeightPt = roundPt(page.rawBounds.bottom - page.rawBounds.top);
    if (frameWidthPt <= 0 || frameHeightPt <= 0 || currentPageWidthPt <= 0 || currentPageHeightPt <= 0) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    const widthPt = frameWidthPt, heightPt = frameHeightPt;
    const topPt = frameTopPt, leftPt = frameLeftPt;
    const pageBoundsPt = page.rawBounds;
    const frameBoundsPt = { top: topPt, left: leftPt, bottom: topPt + heightPt, right: leftPt + widthPt };
    return {
      frame,
      marginsPt: page.marginsPt,
      pageIndex,
      pageId: frame.pageId,
      spreadId: frame.spreadId,
      widthPt,
      heightPt,
      topPt,
      leftPt,
      pageBoundsPt,
      frameBoundsPt,
    };
  });
}

export function buildInitialLayoutFrameGeometries(
  entries: readonly ResolvedInitialFrameEntry[],
  frameColumnGuttersPt: readonly number[],
): LayoutFrameGeometry[] {
  return entries.map((entry, frameIdx) => ({
    frameId: entry.frame.frameId,
    pageIndex: entry.pageIndex,
    pageId: entry.pageId,
    spreadId: entry.spreadId,
    widthPt: entry.widthPt,
    heightPt: entry.heightPt,
    columnCount: entry.frame.columnCount ?? 1,
    columnGutterPt: frameColumnGuttersPt[frameIdx] ?? 0,
    topPt: entry.topPt,
    leftPt: entry.leftPt,
    pageBoundsPt: entry.pageBoundsPt,
  }));
}
