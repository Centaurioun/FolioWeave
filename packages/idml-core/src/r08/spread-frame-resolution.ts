import type {
  IdmlImageFrameRecord,
  IdmlPageMarginsPt,
  IdmlSpreadRecord,
  IdmlTextFrameRecord,
  ZipManifestEntry,
} from '../../../contracts/src/index.ts';
import {
  boundsToPolygon,
  composeTransformResolutions,
  parseAffineTransform,
  resolvePolygonPage,
  transformBounds,
  transformPolygon,
  type Point2D,
  type TransformResolution,
} from '../geometry.ts';
import { DEFAULT_MAX_XML_DEPTH, type SafeXmlInput, type SafeXmlParser } from '../xml-security-gate.ts';
import { resolveCanonicalSpreadEntries, type CanonicalSpreadEntry } from '../spread-order.ts';
import {
  isVisibleAttribute,
  toArray,
  type AddFindingFn,
  type BoundsBox,
  type StoryReferenceMaps,
} from './shared.ts';
import {
  appendDiscoveredFrame,
  buildFrameGeometryMetadata,
  isEmptyGraphicRectangle,
  parseAnchorPoint,
  processSpreadDiscoveredFrames,
  recordStoryFrameReference,
  resolveTextFrameConfidence,
} from './neon106/spread-frame-helpers.ts';

export interface ResolvedNodeGeometry {
  rawBounds: BoundsBox;
  worldBounds: BoundsBox | null;
  polygon: Point2D[];
}

export interface DiscoveredFrameItem {
  kind: 'textFrame' | 'graphicFrame';
  shapeTag?: string;
  node: Record<string, any>;
  parentGroupId: string | null;
  nestingDepth: number;
  visible: boolean;
  transformChain: TransformResolution[];
}

export interface ResolvedSpreadsAndFrames {
  readonly spreads: IdmlSpreadRecord[];
  readonly textFrames: IdmlTextFrameRecord[];
  readonly imageFrames: IdmlImageFrameRecord[];
  readonly spreadPageTransforms: Map<string, string>;
  readonly duplicateSpreadPageIds: Set<string>;
  readonly storyReferences: StoryReferenceMaps;
  readonly nestedGroupFramesCount: number;
}

interface FrameTraversalContext {
  parentGroupId: string | null;
  nestingDepth: number;
  acc: DiscoveredFrameItem[];
  ancestorsVisible: boolean;
  parentTransformChain: TransformResolution[];
}

export function parseBoundsAttribute(rawBounds: unknown): BoundsBox | null {
  if (typeof rawBounds !== 'string') return null;
  const parts = rawBounds.trim().split(/\s+/).map((n) => Number(n));
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
    return { top: parts[0]!, left: parts[1]!, bottom: parts[2]!, right: parts[3]! };
  }
  return null;
}

function collectPathGeometryCoords(geomTypes: Array<Record<string, any>>): { xs: number[]; ys: number[] } | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const gt of geomTypes) {
    for (const pt of toArray(gt?.PathPointArray?.PathPointType)) {
      const coords = parseAnchorPoint(pt);
      if (!coords) return null;
      xs.push(coords[0]);
      ys.push(coords[1]);
    }
  }
  return { xs, ys };
}

function hasEnoughPathCoords(
  coords: { xs: number[]; ys: number[] } | null,
): coords is { xs: number[]; ys: number[] } {
  if (!coords) return false;
  return coords.xs.length >= 2 && coords.ys.length >= 2;
}

function extractBoundsFromPathGeometry(rawPathGeometry: Record<string, any>): BoundsBox | null {
  const geomTypes = toArray(rawPathGeometry?.GeometryPathType);
  if (geomTypes.length === 0) return null;
  const coords = collectPathGeometryCoords(geomTypes);
  if (!hasEnoughPathCoords(coords)) return null;
  return {
    top: Math.min(...coords.ys),
    left: Math.min(...coords.xs),
    bottom: Math.max(...coords.ys),
    right: Math.max(...coords.xs),
  };
}

export function extractBoundsFromGeometry(node: Record<string, any>): BoundsBox | null {
  const rawPathGeometry = node.Properties?.PathGeometry;
  if (rawPathGeometry !== undefined) {
    return extractBoundsFromPathGeometry(rawPathGeometry);
  }
  return parseBoundsAttribute(node['@_GeometricBounds']);
}

export function resolveNodeBoundsInSpread(
  node: Record<string, any>,
  parentTransformChain: TransformResolution[],
): ResolvedNodeGeometry | null {
  const localBounds = extractBoundsFromGeometry(node);
  if (!localBounds) return null;
  const resolution = composeTransformResolutions([
    parseAffineTransform(node['@_ItemTransform']),
    ...parentTransformChain.slice().reverse(),
  ]);
  if (resolution.status !== 'resolved') return { rawBounds: localBounds, worldBounds: null, polygon: [] };
  try {
    const polygon = transformPolygon(resolution.transform, boundsToPolygon(localBounds));
    return { rawBounds: localBounds, worldBounds: transformBounds(resolution.transform, localBounds), polygon };
  } catch {
    return null;
  }
}

const GRAPHIC_SHAPE_TAGS = ['Rectangle', 'Oval', 'Polygon'] as const;

function collectDirectTextFrames(container: Record<string, any>, ctx: FrameTraversalContext): void {
  for (const tf of toArray(container.TextFrame)) {
    if (!tf || typeof tf !== 'object') continue;
    appendDiscoveredFrame({
      acc: ctx.acc,
      kind: 'textFrame',
      node: tf,
      parentGroupId: ctx.parentGroupId,
      nestingDepth: ctx.nestingDepth,
      visible: ctx.ancestorsVisible && isVisibleAttribute(tf['@_Visible']),
      transformChain: [...ctx.parentTransformChain, parseAffineTransform(tf['@_ItemTransform'])],
    });
  }
}

function collectShapeTagFrames(
  container: Record<string, any>,
  shapeTag: (typeof GRAPHIC_SHAPE_TAGS)[number],
  ctx: FrameTraversalContext,
): void {
  for (const shapeNode of toArray(container[shapeTag])) {
    if (!shapeNode || typeof shapeNode !== 'object') continue;
    appendDiscoveredFrame({
      acc: ctx.acc,
      kind: 'graphicFrame',
      shapeTag,
      node: shapeNode,
      parentGroupId: ctx.parentGroupId,
      nestingDepth: ctx.nestingDepth,
      visible: ctx.ancestorsVisible && isVisibleAttribute(shapeNode['@_Visible']),
      transformChain: [...ctx.parentTransformChain, parseAffineTransform(shapeNode['@_ItemTransform'])],
    });
  }
}

function collectGraphicShapeFrames(container: Record<string, any>, ctx: FrameTraversalContext): void {
  for (const shapeTag of GRAPHIC_SHAPE_TAGS) {
    collectShapeTagFrames(container, shapeTag, ctx);
  }
}

function collectGroupedFrames(container: Record<string, any>, ctx: FrameTraversalContext): void {
  for (const grp of toArray(container.Group)) {
    if (!grp || typeof grp !== 'object') continue;
    const groupId = grp['@_Self'] ? String(grp['@_Self']) : ctx.parentGroupId ?? 'group';
    collectFramesRecursively(
      grp,
      groupId,
      ctx.nestingDepth + 1,
      ctx.acc,
      ctx.ancestorsVisible && isVisibleAttribute(grp['@_Visible']),
      [...ctx.parentTransformChain, parseAffineTransform(grp['@_ItemTransform'])],
    );
  }
}

/**
 * Recursively collects TextFrames and Graphic/Image frames (Rectangle, Oval, Polygon)
 * across Spread, Page, and bounded Group containers.
 */
export function collectFramesRecursively(
  container: Record<string, any>,
  parentGroupId: string | null = null,
  nestingDepth = 0,
  acc: DiscoveredFrameItem[] = [],
  ancestorsVisible = true,
  parentTransformChain: TransformResolution[] = [],
): DiscoveredFrameItem[] {
  if (!container || typeof container !== 'object') return acc;
  if (nestingDepth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(`GUVENLIK_IHLALI_XML_DEPTH: IDML Group traversal exceeded ${DEFAULT_MAX_XML_DEPTH} levels.`);
  }
  const ctx: FrameTraversalContext = {
    parentGroupId,
    nestingDepth,
    acc,
    ancestorsVisible,
    parentTransformChain,
  };
  collectDirectTextFrames(container, ctx);
  collectGraphicShapeFrames(container, ctx);
  collectGroupedFrames(container, ctx);
  return acc;
}

function resolveSinglePageGeometry(pageNode: Record<string, any>): {
  rawBounds: BoundsBox | null;
  worldBounds: BoundsBox | null;
  polygon: Point2D[] | null;
} {
  const localBounds = parseBoundsAttribute(pageNode['@_GeometricBounds']);
  const transform = parseAffineTransform(pageNode['@_ItemTransform']);
  if (!localBounds || transform.status !== 'resolved') {
    return { rawBounds: localBounds, worldBounds: null, polygon: null };
  }
  try {
    const polygon = transformPolygon(transform.transform, boundsToPolygon(localBounds));
    return { rawBounds: localBounds, worldBounds: transformBounds(transform.transform, localBounds), polygon };
  } catch {
    return { rawBounds: localBounds, worldBounds: null, polygon: null };
  }
}

function parseFiniteNonNegativeAttr(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return undefined;
  if (typeof raw === 'string' && raw.trim() === '') return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parsePageMarginPreference(pageNode: Record<string, any>): IdmlPageMarginsPt | undefined {
  const mp = Array.isArray(pageNode?.MarginPreference)
    ? pageNode.MarginPreference[0]
    : pageNode?.MarginPreference;
  if (!mp || typeof mp !== 'object') return undefined;
  const top = parseFiniteNonNegativeAttr(mp['@_Top']);
  const bottom = parseFiniteNonNegativeAttr(mp['@_Bottom']);
  const left = parseFiniteNonNegativeAttr(mp['@_Left']);
  const right = parseFiniteNonNegativeAttr(mp['@_Right']);
  if (top === undefined || bottom === undefined || left === undefined || right === undefined) {
    return undefined;
  }
  const margins: IdmlPageMarginsPt = { top, bottom, left, right };
  const columnCountRaw = parseFiniteNonNegativeAttr(mp['@_ColumnCount']);
  if (columnCountRaw !== undefined && Number.isInteger(columnCountRaw) && columnCountRaw > 0) {
    margins.columnCount = columnCountRaw;
  }
  const columnGutter = parseFiniteNonNegativeAttr(mp['@_ColumnGutter']);
  if (columnGutter !== undefined) {
    margins.columnGutter = columnGutter;
  }
  return margins;
}

function buildSpreadPages(pageNodes: Array<Record<string, any>>, spreadId: string): IdmlSpreadRecord['pages'] {
  return pageNodes.map((p, idx) => {
    const geom = resolveSinglePageGeometry(p);
    const marginsPt = parsePageMarginPreference(p);
    return {
      pageId: String(p['@_Self'] || `${spreadId}_page_${idx + 1}`),
      name: String(p['@_Name'] || `${idx + 1}`),
      appliedMaster:
        p['@_AppliedMaster'] && p['@_AppliedMaster'] !== 'n' ? String(p['@_AppliedMaster']) : null,
      // Preserve the established raw IDML attribute semantics. World coordinates
      // are exposed separately for the structural preview and geometry consumers.
      geometricBounds: geom.rawBounds,
      rawBounds: geom.rawBounds,
      worldBounds: geom.worldBounds,
      coordinateFrame: 'raw-object' as const,
      polygon: geom.polygon,
      ...(marginsPt ? { marginsPt } : {}),
    };
  });
}

function normalizeOptionalRef(rawValue: unknown): string | null {
  return rawValue && rawValue !== 'n' && String(rawValue).trim() !== ''
    ? String(rawValue)
    : null;
}

function resolveFramePageGeometry(
  node: Record<string, any>,
  transformChain: TransformResolution[],
  pages: IdmlSpreadRecord['pages'],
) {
  const resolvedGeometry = resolveNodeBoundsInSpread(node, transformChain.slice(0, -1));
  const bounds = resolvedGeometry?.rawBounds ?? null;
  const worldBounds = resolvedGeometry?.worldBounds ?? null;
  const pageAssignment = resolvedGeometry
    ? resolvePolygonPage(
        resolvedGeometry.polygon,
        pages.map((page) => ({ pageId: page.pageId, polygon: page.polygon ?? null })),
      )
    : { status: 'ambiguous' as const, reason: 'missing-polygon' as const, candidatePageIds: [] };
  const attributedPage =
    pageAssignment.status === 'resolved'
      ? pages.find((page) => page.pageId === pageAssignment.pageId)
      : undefined;
  return { resolvedGeometry, bounds, worldBounds, pageAssignment, attributedPage };
}

function resolveOptionalLayerVisibility(
  node: Record<string, any>,
  layerVisibility: ReadonlyMap<string, boolean>,
): { layerId: string | undefined; layerVisible: boolean } {
  const layerId = node['@_ItemLayer'] ? String(node['@_ItemLayer']) : undefined;
  const layerVisible = layerId ? layerVisibility.get(layerId) === true : true;
  return { layerId, layerVisible };
}

function parsePositiveColumnCount(tf: Record<string, any>): number | undefined {
  const colCountRaw = tf.TextFramePreference?.['@_TextColumnCount'];
  if (!colCountRaw) return undefined;
  const columnCount = Number(colCountRaw);
  return Number.isFinite(columnCount) && columnCount > 0 ? columnCount : undefined;
}

function maybeAddNestedTextFrameFinding(
  item: DiscoveredFrameItem,
  frameId: string,
  entryPath: string,
  addFinding: AddFindingFn,
): void {
  if (item.nestingDepth <= 0) return;
  addFinding(
    'info',
    'NESTED_GROUP_FRAME',
    `TextFrame (${frameId}) bir Group (${item.parentGroupId}) içinde ${item.nestingDepth}. derinlik seviyesinde yer alıyor; koordinat çözümlemesi yaklaşık grup geometrisine dayanır.`,
    frameId,
    entryPath,
  );
}

function buildTextFrameRecord(params: {
  item: DiscoveredFrameItem;
  frameId: string;
  spreadId: string;
  spreadType: 'document-spread' | 'master-spread';
  entryPath: string;
  pages: IdmlSpreadRecord['pages'];
  layerVisibility: ReadonlyMap<string, boolean>;
  storyReferences: StoryReferenceMaps;
  addFinding: AddFindingFn;
}): IdmlTextFrameRecord {
  const { item, frameId, spreadId, spreadType, entryPath, pages, layerVisibility, storyReferences, addFinding } = params;
  const tf = item.node;
  maybeAddNestedTextFrameFinding(item, frameId, entryPath, addFinding);
  const parentStoryId = normalizeOptionalRef(tf['@_ParentStory']);
  const { resolvedGeometry, bounds, worldBounds, pageAssignment, attributedPage } =
    resolveFramePageGeometry(tf, item.transformChain, pages);
  const { layerId, layerVisible } = resolveOptionalLayerVisibility(tf, layerVisibility);
  const isVisible = item.visible && layerVisible;

  const resolutionConfidence = resolveTextFrameConfidence({
    frameId, entryPath, nestingDepth: item.nestingDepth, worldBounds, attributedPage, pageAssignment, addFinding,
  });
  if (parentStoryId) {
    recordStoryFrameReference({ storyReferences, spreadType, parentStoryId, frameId, spreadId, isVisible });
  }
  return {
    frameId,
    spreadId,
    spreadType,
    isVisible,
    pageId: attributedPage?.pageId,
    pageName: attributedPage?.name,
    parentStoryId,
    parentStoryResolved: false,
    previousFrameId: normalizeOptionalRef(tf['@_PreviousTextFrame']),
    nextFrameId: normalizeOptionalRef(tf['@_NextTextFrame']),
    parentGroupId: item.parentGroupId,
    nestingDepth: item.nestingDepth,
    resolutionConfidence,
    objectStyle: tf['@_AppliedObjectStyle'] ? String(tf['@_AppliedObjectStyle']) : undefined,
    bounds,
    rawBounds: bounds,
    worldBounds,
    geometry: buildFrameGeometryMetadata(resolvedGeometry, worldBounds, pageAssignment),
    columnCount: parsePositiveColumnCount(tf),
    layerId,
  };
}

function maybeAddNestedImageFrameFinding(
  item: DiscoveredFrameItem,
  frameId: string,
  entryPath: string,
  addFinding: AddFindingFn,
): void {
  if (item.nestingDepth <= 0) return;
  addFinding(
    'info',
    'NESTED_GROUP_FRAME',
    `Görsel çerçevesi (${frameId}) bir Group (${item.parentGroupId}) içinde ${item.nestingDepth}. derinlik seviyesinde yer alıyor.`,
    frameId,
    entryPath,
  );
}

function resolveImageLinkUri(
  imgNode: any,
  frameId: string,
  entryPath: string,
  addFinding: AddFindingFn,
): string | null {
  const linkUri = imgNode?.Link?.['@_LinkResourceURI'] ? String(imgNode.Link['@_LinkResourceURI']) : null;
  if (!linkUri) {
    addFinding(
      'warning',
      'UNLINKED_IMAGE_ASSET',
      `Görsel çerçevesi (${frameId}) içinde bağlı bir kaynak URI (LinkResourceURI) bulunamadı.`,
      frameId,
      entryPath,
    );
  }
  return linkUri;
}

function resolveImageResolutionConfidence(
  worldBounds: BoundsBox | null,
  attributedPage: IdmlSpreadRecord['pages'][number] | undefined,
  nestingDepth: number,
): IdmlImageFrameRecord['resolutionConfidence'] {
  if (!worldBounds || !attributedPage) return 'ambiguous';
  return nestingDepth > 0 ? 'nested-group-approximate' : 'exact';
}

function buildImageFrameRecord(params: {
  item: DiscoveredFrameItem;
  frameId: string;
  imgNode: any;
  contentType: string | undefined;
  spreadId: string;
  spreadType: 'document-spread' | 'master-spread';
  entryPath: string;
  pages: IdmlSpreadRecord['pages'];
  layerVisibility: ReadonlyMap<string, boolean>;
  addFinding: AddFindingFn;
}): IdmlImageFrameRecord {
  const { item, frameId, imgNode, contentType, spreadId, spreadType, entryPath, pages, layerVisibility, addFinding } = params;
  const rect = item.node;
  maybeAddNestedImageFrameFinding(item, frameId, entryPath, addFinding);
  const linkUri = resolveImageLinkUri(imgNode, frameId, entryPath, addFinding);
  const { resolvedGeometry, bounds, worldBounds, pageAssignment, attributedPage } =
    resolveFramePageGeometry(rect, item.transformChain, pages);
  const { layerVisible } = resolveOptionalLayerVisibility(rect, layerVisibility);

  return {
    frameId,
    spreadId,
    spreadType,
    isVisible: item.visible && layerVisible,
    pageId: attributedPage?.pageId,
    pageName: attributedPage?.name,
    parentGroupId: item.parentGroupId,
    nestingDepth: item.nestingDepth,
    resolutionConfidence: resolveImageResolutionConfidence(worldBounds, attributedPage, item.nestingDepth),
    linkedResourceUri: linkUri,
    ...(isEmptyGraphicRectangle(item, imgNode, contentType) ? { emptyGraphicRectangle: true as const } : {}),
    contentType,
    bounds,
    rawBounds: bounds,
    worldBounds,
    geometry: buildFrameGeometryMetadata(resolvedGeometry, worldBounds, pageAssignment),
  };
}

function recordDocumentSpreadPageTransforms(
  pageNodes: Array<Record<string, any>>,
  spreadPageTransforms: Map<string, string>,
  duplicateSpreadPageIds: Set<string>,
): void {
  for (const p of pageNodes) {
    const pageId = p?.['@_Self'];
    const pageTransform = p?.['@_ItemTransform'];
    if (typeof pageId !== 'string' || typeof pageTransform !== 'string') continue;
    if (spreadPageTransforms.has(pageId)) duplicateSpreadPageIds.add(pageId);
    else spreadPageTransforms.set(pageId, pageTransform);
  }
}

function parseSpreadXmlOrThrow(xmlParser: SafeXmlParser, xmlInput: SafeXmlInput, entryPath: string): Record<string, any> {
  try {
    return xmlParser.parse(xmlInput, entryPath);
  } catch (err) {
    throw new Error(`XML_AYRISTIRMA_HATASI: "${entryPath}" ayrıştırılamadı (${(err as Error).message}).`);
  }
}

function createEmptyStoryReferences(): StoryReferenceMaps {
  return {
    docStoryToFramesMap: new Map<string, Set<string>>(),
    docStoryToSpreadsMap: new Map<string, Set<string>>(),
    visibleDocStoryToFramesMap: new Map<string, Set<string>>(),
    masterStoryToFramesMap: new Map<string, Set<string>>(),
    masterStoryToSpreadsMap: new Map<string, Set<string>>(),
  };
}

function isDocumentSpreadXml(
  spreadType: 'document-spread' | 'master-spread',
  entryPath: string,
  parsed: Record<string, any>,
): boolean {
  if (spreadType !== 'document-spread') return false;
  if (!entryPath.toLowerCase().endsWith('.xml')) return false;
  return Boolean(parsed['idPkg:Spread']?.Spread);
}

function extractSpreadNode(parsed: Record<string, any>): Record<string, any> | undefined {
  const pkgNode = parsed['idPkg:Spread'] || parsed['idPkg:MasterSpread'] || parsed;
  return pkgNode?.Spread || pkgNode?.MasterSpread;
}

function reportUndeclaredSpreadEntries(
  undeclaredSpreadEntries: readonly ZipManifestEntry[],
  addFinding: AddFindingFn,
): void {
  for (const undeclared of undeclaredSpreadEntries) {
    addFinding(
      'warning',
      'UNDECLARED_SPREAD_ENTRY',
      `Arşivde bulunan "${undeclared.path}" spread dosyası designmap.xml içinde bildirilmemiş ve aktif spread listesine dahil edilmedi.`,
      undeclared.path,
      undeclared.path,
    );
  }
}

function resolveSingleSpreadEntry(params: {
  entry: CanonicalSpreadEntry;
  rawFiles: ReadonlyMap<string, SafeXmlInput>;
  xmlParser: SafeXmlParser;
  layerVisibility: ReadonlyMap<string, boolean>;
  addFinding: AddFindingFn;
  spreads: IdmlSpreadRecord[];
  textFrames: IdmlTextFrameRecord[];
  imageFrames: IdmlImageFrameRecord[];
  spreadPageTransforms: Map<string, string>;
  duplicateSpreadPageIds: Set<string>;
  storyReferences: StoryReferenceMaps;
}): number {
  const { entry, rawFiles, xmlParser, layerVisibility, addFinding } = params;
  const xmlText = rawFiles.get(entry.path);
  if (!xmlText) return 0;
  const parsed = parseSpreadXmlOrThrow(xmlParser, xmlText, entry.path);
  const spreadNode = extractSpreadNode(parsed);
  if (!spreadNode) return 0;

  const spreadType = entry.spreadType;
  const spreadId = String(spreadNode['@_Self'] || entry.path);
  const pageNodes = toArray(spreadNode.Page);
  if (isDocumentSpreadXml(spreadType, entry.path, parsed)) {
    recordDocumentSpreadPageTransforms(pageNodes, params.spreadPageTransforms, params.duplicateSpreadPageIds);
  }

  const pages = buildSpreadPages(pageNodes, spreadId);
  const discoveredFrames = collectFramesRecursively(spreadNode, null, 0, []);
  for (const pNode of pageNodes) collectFramesRecursively(pNode, null, 0, discoveredFrames);

  const frameStats = processSpreadDiscoveredFrames({
    discoveredFrames, spreadId, spreadType, entryPath: entry.path, pages,
    layerVisibility, storyReferences: params.storyReferences, addFinding,
    textFrames: params.textFrames, imageFrames: params.imageFrames,
    buildTextFrame: buildTextFrameRecord, buildImageFrame: buildImageFrameRecord,
  });
  params.spreads.push({
    spreadId,
    filePath: entry.path,
    spreadType,
    pageCount: pages.length,
    pages,
    textFrameIds: frameStats.spreadTfIds,
    imageFrameIds: frameStats.spreadImgIds,
  });
  return frameStats.nestedGroupFramesCount;
}

export function resolveSpreadsAndFrames(params: {
  zipManifest: readonly ZipManifestEntry[];
  declaredSpreadRefs: readonly string[];
  declaredMasterRefs: readonly string[];
  rawFiles: ReadonlyMap<string, SafeXmlInput>;
  xmlParser: SafeXmlParser;
  layerVisibility: ReadonlyMap<string, boolean>;
  addFinding: AddFindingFn;
}): ResolvedSpreadsAndFrames {
  const {
    zipManifest,
    declaredSpreadRefs,
    declaredMasterRefs,
    rawFiles,
    xmlParser,
    layerVisibility,
    addFinding,
  } = params;
  const spreads: IdmlSpreadRecord[] = [];
  const textFrames: IdmlTextFrameRecord[] = [];
  const imageFrames: IdmlImageFrameRecord[] = [];
  const spreadPageTransforms = new Map<string, string>();
  const duplicateSpreadPageIds = new Set<string>();
  const storyReferences = createEmptyStoryReferences();
  let nestedGroupFramesCount = 0;

  const { spreadEntries, undeclaredSpreadEntries } = resolveCanonicalSpreadEntries(
    declaredSpreadRefs,
    declaredMasterRefs,
    zipManifest,
  );
  reportUndeclaredSpreadEntries(undeclaredSpreadEntries, addFinding);
  for (const entry of spreadEntries) {
    nestedGroupFramesCount += resolveSingleSpreadEntry({
      entry, rawFiles, xmlParser, layerVisibility, addFinding,
      spreads, textFrames, imageFrames, spreadPageTransforms,
      duplicateSpreadPageIds, storyReferences,
    });
  }

  return {
    spreads,
    textFrames,
    imageFrames,
    spreadPageTransforms,
    duplicateSpreadPageIds,
    storyReferences,
    nestedGroupFramesCount,
  };
}
