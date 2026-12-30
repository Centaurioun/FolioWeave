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
import { DEFAULT_MAX_XML_DEPTH, type SafeXmlParser } from '../xml-security-gate.ts';
import {
  isVisibleAttribute,
  toArray,
  type AddFindingFn,
  type BoundsBox,
  type StoryReferenceMaps,
} from './shared.ts';

export interface ResolvedNodeGeometry {
  rawBounds: BoundsBox;
  worldBounds: BoundsBox | null;
  polygon: Point2D[];
}

export interface DiscoveredFrameItem {
  kind: 'textFrame' | 'graphicFrame';
  shapeTag?:string;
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

export function parseBoundsAttribute(rawBounds: unknown): BoundsBox | null {
  if (typeof rawBounds !== 'string') return null;
  const parts = rawBounds
    .trim()
    .split(/\s+/)
    .map((n) => Number(n));
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
    return { top: parts[0]!, left: parts[1]!, bottom: parts[2]!, right: parts[3]! };
  }
  return null;
}

export function extractBoundsFromGeometry(node: Record<string, any>): BoundsBox | null {
  const rawPathGeometry = node.Properties?.PathGeometry;
  if (rawPathGeometry !== undefined) {
    const geomTypes = toArray(rawPathGeometry?.GeometryPathType);
    const xs: number[] = [];
    const ys: number[] = [];
    for (const gt of geomTypes) {
      const points = toArray(gt?.PathPointArray?.PathPointType);
      for (const pt of points) {
        const anchor = pt?.['@_Anchor'];
        if (typeof anchor !== 'string') return null;
        const parts = anchor.trim().split(/\s+/);
        if (parts.length !== 2) return null;
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        xs.push(x);
        ys.push(y);
      }
    }
    if (geomTypes.length === 0 || xs.length < 2 || ys.length < 2) return null;
    return {
      top: Math.min(...ys),
      left: Math.min(...xs),
      bottom: Math.max(...ys),
      right: Math.max(...xs),
    };
  }
  return parseBoundsAttribute(node['@_GeometricBounds']);
}

export function resolveNodeBoundsInSpread(
  node: Record<string, any>,
  parentTransformChain: TransformResolution[]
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
  parentTransformChain: TransformResolution[] = []
): DiscoveredFrameItem[] {
  if (!container || typeof container !== 'object') return acc;
  if (nestingDepth > DEFAULT_MAX_XML_DEPTH) {
    throw new Error(`GUVENLIK_IHLALI_XML_DEPTH: IDML Group traversal exceeded ${DEFAULT_MAX_XML_DEPTH} levels.`);
  }

  for (const tf of toArray(container.TextFrame)) {
    if (tf && typeof tf === 'object') {
      acc.push({
        kind: 'textFrame',
        node: tf,
        parentGroupId,
        nestingDepth,
        visible: ancestorsVisible && isVisibleAttribute(tf['@_Visible']),
        transformChain: [...parentTransformChain, parseAffineTransform(tf['@_ItemTransform'])],
      });
    }
  }

  for (const shapeTag of ['Rectangle', 'Oval', 'Polygon'] as const) {
    for (const shapeNode of toArray(container[shapeTag])) {
      if (shapeNode && typeof shapeNode === 'object') {
        acc.push({
          kind: 'graphicFrame', shapeTag,
          node: shapeNode,
          parentGroupId,
          nestingDepth,
          visible: ancestorsVisible && isVisibleAttribute(shapeNode['@_Visible']),
          transformChain: [...parentTransformChain, parseAffineTransform(shapeNode['@_ItemTransform'])],
        });
      }
    }
  }

  // Recurse into nested <Group> elements
  for (const grp of toArray(container.Group)) {
    if (grp && typeof grp === 'object') {
      const groupId = grp['@_Self'] ? String(grp['@_Self']) : parentGroupId ?? 'group';
      collectFramesRecursively(
        grp,
        groupId,
        nestingDepth + 1,
        acc,
        ancestorsVisible && isVisibleAttribute(grp['@_Visible']),
        [...parentTransformChain, parseAffineTransform(grp['@_ItemTransform'])]
      );
    }
  }

  return acc;
}

function buildSpreadPages(
  pageNodes: any[],
  spreadId: string
): IdmlSpreadRecord['pages'] {
  const pageGeometries = pageNodes.map((p: any) => {
    const localBounds = parseBoundsAttribute(p['@_GeometricBounds']);
    const transform = parseAffineTransform(p['@_ItemTransform']);
    if (!localBounds || transform.status !== 'resolved') {
      return { rawBounds: localBounds, worldBounds: null, polygon: null };
    }
    try {
      const polygon = transformPolygon(transform.transform, boundsToPolygon(localBounds));
      return { rawBounds: localBounds, worldBounds: transformBounds(transform.transform, localBounds), polygon };
    } catch {
      return { rawBounds: localBounds, worldBounds: null, polygon: null };
    }
  });

  const parseFiniteNonNegativeAttr = (raw: unknown): number | undefined => {
    if (raw === undefined || raw === null || typeof raw === 'boolean') return undefined;
    if (typeof raw === 'string' && raw.trim() === '') return undefined;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  };
  const parsePageMarginPreference = (pageNode: any): IdmlPageMarginsPt | undefined => {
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
  };

  return pageNodes.map((p: any, idx: number) => {
    const marginsPt = parsePageMarginPreference(p);
    return {
      pageId: String(p['@_Self'] || `${spreadId}_page_${idx + 1}`),
      name: String(p['@_Name'] || `${idx + 1}`),
      appliedMaster:
        p['@_AppliedMaster'] && p['@_AppliedMaster'] !== 'n' ? String(p['@_AppliedMaster']) : null,
      // Preserve the established raw IDML attribute semantics. World coordinates
      // are exposed separately for the structural preview and geometry consumers.
      geometricBounds: pageGeometries[idx]!.rawBounds,
      rawBounds: pageGeometries[idx]!.rawBounds,
      worldBounds: pageGeometries[idx]!.worldBounds,
      coordinateFrame: 'raw-object' as const,
      polygon: pageGeometries[idx]!.polygon,
      ...(marginsPt ? { marginsPt } : {}),
    };
  });
}

function normalizeOptionalRef(rawValue: unknown): string | null {
  return rawValue && rawValue !== 'n' && String(rawValue).trim() !== ''
    ? String(rawValue)
    : null;
}

function recordStoryFrameReference(
  storyReferences: StoryReferenceMaps,
  spreadType: 'document-spread' | 'master-spread',
  parentStoryId: string,
  frameId: string,
  spreadId: string,
  isVisible: boolean
): void {
  if (spreadType === 'document-spread') {
    if (!storyReferences.docStoryToFramesMap.has(parentStoryId)) {
      storyReferences.docStoryToFramesMap.set(parentStoryId, new Set());
    }
    storyReferences.docStoryToFramesMap.get(parentStoryId)!.add(frameId);

    if (!storyReferences.docStoryToSpreadsMap.has(parentStoryId)) {
      storyReferences.docStoryToSpreadsMap.set(parentStoryId, new Set());
    }
    storyReferences.docStoryToSpreadsMap.get(parentStoryId)!.add(spreadId);

    if (isVisible) {
      if (!storyReferences.visibleDocStoryToFramesMap.has(parentStoryId)) {
        storyReferences.visibleDocStoryToFramesMap.set(parentStoryId, new Set());
      }
      storyReferences.visibleDocStoryToFramesMap.get(parentStoryId)!.add(frameId);
    }
  } else {
    if (!storyReferences.masterStoryToFramesMap.has(parentStoryId)) {
      storyReferences.masterStoryToFramesMap.set(parentStoryId, new Set());
    }
    storyReferences.masterStoryToFramesMap.get(parentStoryId)!.add(frameId);

    if (!storyReferences.masterStoryToSpreadsMap.has(parentStoryId)) {
      storyReferences.masterStoryToSpreadsMap.set(parentStoryId, new Set());
    }
    storyReferences.masterStoryToSpreadsMap.get(parentStoryId)!.add(spreadId);
  }
}

function resolveFramePageGeometry(
  node: Record<string, any>,
  transformChain: TransformResolution[],
  pages: IdmlSpreadRecord['pages']
) {
  const resolvedGeometry = resolveNodeBoundsInSpread(node, transformChain.slice(0, -1));
  const bounds = resolvedGeometry?.rawBounds ?? null;
  const worldBounds = resolvedGeometry?.worldBounds ?? null;
  const pageAssignment = resolvedGeometry
    ? resolvePolygonPage(
        resolvedGeometry.polygon,
        pages.map((page) => ({ pageId: page.pageId, polygon: page.polygon ?? null }))
      )
    : { status: 'ambiguous' as const, reason: 'missing-polygon' as const, candidatePageIds: [] };
  const attributedPage =
    pageAssignment.status === 'resolved'
      ? pages.find((page) => page.pageId === pageAssignment.pageId)
      : undefined;

  return { resolvedGeometry, bounds, worldBounds, pageAssignment, attributedPage };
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

  if (item.nestingDepth > 0) {
    addFinding(
      'info',
      'NESTED_GROUP_FRAME',
      `TextFrame (${frameId}) bir Group (${item.parentGroupId}) içinde ${item.nestingDepth}. derinlik seviyesinde yer alıyor; koordinat çözümlemesi yaklaşık grup geometrisine dayanır.`,
      frameId,
      entryPath
    );
  }

  const parentStoryId = normalizeOptionalRef(tf['@_ParentStory']);
  const previousFrameId = normalizeOptionalRef(tf['@_PreviousTextFrame']);
  const nextFrameId = normalizeOptionalRef(tf['@_NextTextFrame']);

  const colCountRaw = tf.TextFramePreference?.['@_TextColumnCount'];
  const columnCount = colCountRaw ? Number(colCountRaw) : undefined;
  const { resolvedGeometry, bounds, worldBounds, pageAssignment, attributedPage } =
    resolveFramePageGeometry(tf, item.transformChain, pages);

  const layerId = tf['@_ItemLayer'] ? String(tf['@_ItemLayer']) : undefined;
  const layerVisible = layerId ? layerVisibility.get(layerId) === true : true;
  const isVisible = item.visible && layerVisible;

  let resolutionConfidence: IdmlTextFrameRecord['resolutionConfidence'] = 'exact';
  if (!worldBounds) {
    resolutionConfidence = 'ambiguous';
    addFinding(
      'warning',
      'AMBIGUOUS_RESOLUTION',
      `TextFrame (${frameId}) için kesin geometrik sınırlar (GeometricBounds / PathGeometry) çözümlenemedi.`,
      frameId,
      entryPath
    );
  } else if (item.nestingDepth > 0) {
    resolutionConfidence = 'nested-group-approximate';
  }
  if (!attributedPage) {
    resolutionConfidence = 'ambiguous';
    addFinding(
      'warning',
      'AMBIGUOUS_RESOLUTION',
      `TextFrame (${frameId}) tek bir sayfaya güvenle atanamadı (${pageAssignment.status === 'ambiguous' ? pageAssignment.reason : 'unknown'}).`,
      frameId,
      entryPath
    );
  }

  if (parentStoryId) {
    recordStoryFrameReference(storyReferences, spreadType, parentStoryId, frameId, spreadId, isVisible);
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
    previousFrameId,
    nextFrameId,
    parentGroupId: item.parentGroupId,
    nestingDepth: item.nestingDepth,
    resolutionConfidence,
    objectStyle: tf['@_AppliedObjectStyle'] ? String(tf['@_AppliedObjectStyle']) : undefined,
    bounds,
    rawBounds: bounds,
    worldBounds,
    geometry: {
      version: '1.0.0',
      coordinateFrame: 'raw-object',
      geometryResolution: worldBounds ? 'resolved' : 'ambiguous',
      pageAssignment: {
        status: pageAssignment.status,
        candidatePageIds: pageAssignment.candidatePageIds,
        ...(pageAssignment.status === 'ambiguous' ? { reason: pageAssignment.reason } : {}),
      },
      polygon: resolvedGeometry?.polygon ?? undefined,
    },
    columnCount: Number.isFinite(columnCount) && (columnCount as number) > 0 ? columnCount : undefined,
    layerId,
  };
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

  if (item.nestingDepth > 0) {
    addFinding(
      'info',
      'NESTED_GROUP_FRAME',
      `Görsel çerçevesi (${frameId}) bir Group (${item.parentGroupId}) içinde ${item.nestingDepth}. derinlik seviyesinde yer alıyor.`,
      frameId,
      entryPath
    );
  }

  const linkUri = imgNode?.Link?.['@_LinkResourceURI']
    ? String(imgNode.Link['@_LinkResourceURI'])
    : null;

  if (!linkUri) {
    addFinding(
      'warning',
      'UNLINKED_IMAGE_ASSET',
      `Görsel çerçevesi (${frameId}) içinde bağlı bir kaynak URI (LinkResourceURI) bulunamadı.`,
      frameId,
      entryPath
    );
  }

  const { resolvedGeometry, bounds, worldBounds, pageAssignment, attributedPage } =
    resolveFramePageGeometry(rect, item.transformChain, pages);

  const resolutionConfidence: IdmlImageFrameRecord['resolutionConfidence'] =
    !worldBounds || !attributedPage
      ? 'ambiguous'
      : item.nestingDepth > 0
      ? 'nested-group-approximate'
      : 'exact';
  const imageLayerId = rect['@_ItemLayer'] ? String(rect['@_ItemLayer']) : undefined;
  const imageLayerVisible = imageLayerId ? layerVisibility.get(imageLayerId) === true : true;

  return {
    frameId,
    spreadId,
    spreadType,
    isVisible: item.visible && imageLayerVisible,
    pageId: attributedPage?.pageId,
    pageName: attributedPage?.name,
    parentGroupId: item.parentGroupId,
    nestingDepth: item.nestingDepth,
    resolutionConfidence,
    linkedResourceUri: linkUri,
          ...(!imgNode && item.shapeTag==='Rectangle' && contentType==='GraphicType' && !rect.Link &&
            !rect.Graphic && !rect.ImportedPage && !rect.Movie && !rect.Sound && !rect.SVG && !rect.TextFrame
            ? {emptyGraphicRectangle:true as const}:{}),
    contentType,
    bounds,
    rawBounds: bounds,
    worldBounds,
    geometry: {
      version: '1.0.0',
      coordinateFrame: 'raw-object',
      geometryResolution: worldBounds ? 'resolved' : 'ambiguous',
      pageAssignment: {
        status: pageAssignment.status,
        candidatePageIds: pageAssignment.candidatePageIds,
        ...(pageAssignment.status === 'ambiguous' ? { reason: pageAssignment.reason } : {}),
      },
      polygon: resolvedGeometry?.polygon ?? undefined,
    },
  };
}

function recordDocumentSpreadPageTransforms(
  pageNodes: any[],
  spreadPageTransforms: Map<string, string>,
  duplicateSpreadPageIds: Set<string>
): void {
  for (const p of pageNodes) {
    const pageId = p?.['@_Self'];
    const pageTransform = p?.['@_ItemTransform'];
    if (typeof pageId === 'string' && typeof pageTransform === 'string') {
      if (spreadPageTransforms.has(pageId)) {
        duplicateSpreadPageIds.add(pageId);
      } else {
        spreadPageTransforms.set(pageId, pageTransform);
      }
    }
  }
}

export function resolveSpreadsAndFrames(params: {
  zipManifest: readonly ZipManifestEntry[];
  rawFiles: ReadonlyMap<string, string>;
  xmlParser: SafeXmlParser;
  layerVisibility: ReadonlyMap<string, boolean>;
  addFinding: AddFindingFn;
}): ResolvedSpreadsAndFrames {
  const { zipManifest, rawFiles, xmlParser, layerVisibility, addFinding } = params;

  const spreads: IdmlSpreadRecord[] = [];
  const textFrames: IdmlTextFrameRecord[] = [];
  const imageFrames: IdmlImageFrameRecord[] = [];
  const spreadPageTransforms = new Map<string, string>();
  const duplicateSpreadPageIds = new Set<string>();

  const storyReferences: StoryReferenceMaps = {
    docStoryToFramesMap: new Map<string, Set<string>>(),
    docStoryToSpreadsMap: new Map<string, Set<string>>(),
    visibleDocStoryToFramesMap: new Map<string, Set<string>>(),
    masterStoryToFramesMap: new Map<string, Set<string>>(),
    masterStoryToSpreadsMap: new Map<string, Set<string>>(),
  };
  let nestedGroupFramesCount = 0;

  const spreadEntries = zipManifest.filter(
    (e) => e.category === 'spread' || e.category === 'master-spread'
  );

  for (const entry of spreadEntries) {
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;

    let parsed: any;
    try {
      parsed = xmlParser.parse(xmlText, entry.path);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${entry.path}" ayrıştırılamadı (${(err as Error).message}).`);
    }

    const pkgNode = parsed['idPkg:Spread'] || parsed['idPkg:MasterSpread'] || parsed;
    const spreadNode = pkgNode?.Spread || pkgNode?.MasterSpread;
    if (!spreadNode) continue;

    const spreadType: 'document-spread' | 'master-spread' =
      entry.category === 'master-spread' ? 'master-spread' : 'document-spread';
    const spreadId = String(spreadNode['@_Self'] || entry.path);

    const pageNodes = toArray(spreadNode.Page);
    if (
      spreadType === 'document-spread' &&
      entry.path.toLowerCase().endsWith('.xml') &&
      parsed['idPkg:Spread']?.Spread
    ) {
      recordDocumentSpreadPageTransforms(pageNodes, spreadPageTransforms, duplicateSpreadPageIds);
    }

    const pages = buildSpreadPages(pageNodes, spreadId);

    // Collect frames at spread level, inside nested groups, and inside page nodes if any
    const discoveredFrames = collectFramesRecursively(spreadNode, null, 0, []);
    for (const pNode of pageNodes) {
      collectFramesRecursively(pNode, null, 0, discoveredFrames);
    }

    const spreadTfIds: string[] = [];
    const spreadImgIds: string[] = [];
    const seenFrameIdsInSpread = new Set<string>();

    for (const item of discoveredFrames) {
      if (item.kind === 'textFrame') {
        const frameId = String(item.node['@_Self'] || '');
        if (!frameId || seenFrameIdsInSpread.has(frameId)) continue;
        seenFrameIdsInSpread.add(frameId);
        spreadTfIds.push(frameId);
        if (item.nestingDepth > 0) nestedGroupFramesCount++;

        textFrames.push(
          buildTextFrameRecord({
            item,
            frameId,
            spreadId,
            spreadType,
            entryPath: entry.path,
            pages,
            layerVisibility,
            storyReferences,
            addFinding,
          })
        );
      } else {
        const rect = item.node;
        const imgNode = rect.Image || rect.PDF || rect.EPS;
        const contentType = rect['@_ContentType'] ? String(rect['@_ContentType']) : undefined;
        if (!imgNode && contentType !== 'GraphicType') continue;

        const frameId = String(rect['@_Self'] || '');
        if (!frameId || seenFrameIdsInSpread.has(frameId)) continue;
        seenFrameIdsInSpread.add(frameId);
        spreadImgIds.push(frameId);
        if (item.nestingDepth > 0) nestedGroupFramesCount++;

        imageFrames.push(
          buildImageFrameRecord({
            item,
            frameId,
            imgNode,
            contentType,
            spreadId,
            spreadType,
            entryPath: entry.path,
            pages,
            layerVisibility,
            addFinding,
          })
        );
      }
    }

    spreads.push({
      spreadId,
      filePath: entry.path,
      spreadType,
      pageCount: pages.length,
      pages,
      textFrameIds: spreadTfIds,
      imageFrameIds: spreadImgIds,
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
