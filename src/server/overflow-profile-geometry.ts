import { invertTransform, parseAffineTransform, polygonBounds, transformBounds, transformPolygon } from '../../packages/idml-core/src/geometry.ts';
import { parseSafeXml } from '../../packages/idml-core/src/xml-security-gate.ts';
import {
  type LayoutFrameGeometry,
  type TypographyLockSpec,
} from '../../packages/story-flow/src/index.ts';
import type {
  IdmlInspectionReport,
  IdmlTextFrameRecord,
} from '../../packages/contracts/src/index.ts';
import { CompositionRefusalError } from './compiled-manuscript-composition.ts';

export { resolveIdmlDerivedTypography, type ResolvedIdmlDerivedTypography } from './overflow-profile-typography.ts';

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

const roundPt = (value: number): number => {
  const rounded = Number(value.toFixed(4));
  return rounded === 0 ? 0 : rounded;
};

function orderedDocumentPages(report: IdmlInspectionReport, designmapBuffer?: Buffer) {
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

  return pages;
}

type DocumentPage = ReturnType<typeof orderedDocumentPages>[number]['page'];

function hasArea(bounds: IdmlTextFrameRecord['worldBounds']): boolean {
  return !!bounds && bounds.bottom > bounds.top && bounds.right > bounds.left;
}

function pageInverse(itemTransform: string) {
  const parsed = parseAffineTransform(itemTransform);
  if (parsed.status === 'resolved') {
    const inverse = invertTransform(parsed.transform);
    if (inverse.status === 'resolved') return inverse.transform;
  }
  throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
}

function localFrameGeometry(frame: IdmlTextFrameRecord, page: DocumentPage, pageIndex: number): ResolvedInitialFrameEntry {
  if (!page.rawBounds || !page.itemTransform) {
    throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  }
  const inverse = pageInverse(page.itemTransform);
  const polygon = frame.geometry?.polygon;
  const pageLocalFrameBounds = polygon && polygon.length >= 3
    ? polygonBounds(transformPolygon(inverse, polygon))
    : transformBounds(inverse, frame.worldBounds!);
  const frameTopPt = roundPt(pageLocalFrameBounds.top);
  const frameLeftPt = roundPt(pageLocalFrameBounds.left);
  const frameWidthPt = roundPt(pageLocalFrameBounds.right - pageLocalFrameBounds.left);
  const frameHeightPt = roundPt(pageLocalFrameBounds.bottom - pageLocalFrameBounds.top);
  const currentPageWidthPt = roundPt(page.rawBounds.right - page.rawBounds.left);
  const currentPageHeightPt = roundPt(page.rawBounds.bottom - page.rawBounds.top);
  if (![frameWidthPt, frameHeightPt, currentPageWidthPt, currentPageHeightPt].every(size => size > 0 && Number.isFinite(size))) {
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
    pageId: page.pageId,
    spreadId: frame.spreadId,
    widthPt,
    heightPt,
    topPt,
    leftPt,
    pageBoundsPt,
    frameBoundsPt,
  };
}

export function resolveOrderedInitialFrames(input: {
  report: IdmlInspectionReport;
  designmapBuffer: Buffer | undefined;
  orderedFrameIds: readonly string[];
  activeFrames: readonly IdmlTextFrameRecord[];
}): ResolvedInitialFrameEntry[] {
  const { report, designmapBuffer, orderedFrameIds, activeFrames } = input;
  const pages = orderedDocumentPages(report, designmapBuffer);
  const byId = new Map(activeFrames.map(frame => [frame.frameId, frame]));
  const pageIndices = new Map(pages.map((entry, index) => [entry.page.pageId, index]));
  let previousPage = -1;
  return orderedFrameIds.map((frameId) => {
    const frame = byId.get(frameId);
    if (!frame?.pageId || !frame.parentStoryResolved || frame.nestingDepth || frame.resolutionConfidence !== 'exact') {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    const pageIndex = pageIndices.get(frame.pageId) ?? -1;
    const entry = pages[pageIndex];
    if (!entry || entry.spreadId !== frame.spreadId) throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    const { page } = entry;
    if (pageIndex < previousPage || !hasArea(frame.worldBounds) || !hasArea(page.worldBounds)) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    previousPage = pageIndex;
    return localFrameGeometry(frame, page, pageIndex);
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
