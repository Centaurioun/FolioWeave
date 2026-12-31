import type {
  IdmlImageFrameRecord,
  IdmlSpreadRecord,
  IdmlTextFrameRecord,
} from '../../../../contracts/src/r14/idml-inspection.ts';
import type { TransformResolution } from '../../geometry.ts';
import type {
  AddFindingFn,
  BoundsBox,
  StoryReferenceMaps,
} from '../shared.ts';
import type { DiscoveredFrameItem, ResolvedNodeGeometry } from '../spread-frame-resolution.ts';

export function parseAnchorPoint(pt: Record<string, any> | null | undefined): [number, number] | null {
  const anchor = pt?.['@_Anchor'];
  if (typeof anchor !== 'string') return null;
  const parts = anchor.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

export function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

export function buildFrameGeometryMetadata(
  resolvedGeometry: ResolvedNodeGeometry | null,
  worldBounds: BoundsBox | null,
  pageAssignment: { status: 'resolved'; pageId: string; candidatePageIds: string[] } | { status: 'ambiguous'; reason: string; candidatePageIds: string[] },
) {
  return {
    version: '1.0.0' as const,
    coordinateFrame: 'raw-object' as const,
    geometryResolution: (worldBounds ? 'resolved' : 'ambiguous') as 'resolved' | 'ambiguous',
    pageAssignment: {
      status: pageAssignment.status,
      candidatePageIds: pageAssignment.candidatePageIds,
      ...(pageAssignment.status === 'ambiguous' ? { reason: pageAssignment.reason } : {}),
    },
    polygon: resolvedGeometry?.polygon ?? undefined,
  };
}

const NON_EMPTY_GRAPHIC_CHILDREN = [
  'Link',
  'Graphic',
  'ImportedPage',
  'Movie',
  'Sound',
  'SVG',
  'TextFrame',
] as const;

export function isEmptyGraphicRectangle(
  item: DiscoveredFrameItem,
  imgNode: unknown,
  contentType: string | undefined,
): boolean {
  if (imgNode || item.shapeTag !== 'Rectangle' || contentType !== 'GraphicType') {
    return false;
  }
  return NON_EMPTY_GRAPHIC_CHILDREN.every((key) => !item.node[key]);
}

export function resolveTextFrameConfidence(params: {
  frameId: string;
  entryPath: string;
  nestingDepth: number;
  worldBounds: BoundsBox | null;
  attributedPage: IdmlSpreadRecord['pages'][number] | undefined;
  pageAssignment: { status: 'resolved' | 'ambiguous'; reason?: string };
  addFinding: AddFindingFn;
}): IdmlTextFrameRecord['resolutionConfidence'] {
  const { frameId, entryPath, nestingDepth, worldBounds, attributedPage, pageAssignment, addFinding } = params;
  let confidence: IdmlTextFrameRecord['resolutionConfidence'] = 'exact';
  if (!worldBounds) {
    confidence = 'ambiguous';
    addFinding(
      'warning',
      'AMBIGUOUS_RESOLUTION',
      `TextFrame (${frameId}) için kesin geometrik sınırlar (GeometricBounds / PathGeometry) çözümlenemedi.`,
      frameId,
      entryPath,
    );
  } else if (nestingDepth > 0) {
    confidence = 'nested-group-approximate';
  }
  if (!attributedPage) {
    confidence = 'ambiguous';
    addFinding(
      'warning',
      'AMBIGUOUS_RESOLUTION',
      `TextFrame (${frameId}) tek bir sayfaya güvenle atanamadı (${pageAssignment.status === 'ambiguous' ? pageAssignment.reason : 'unknown'}).`,
      frameId,
      entryPath,
    );
  }
  return confidence;
}

export function recordStoryFrameReference(params: {
  storyReferences: StoryReferenceMaps;
  spreadType: 'document-spread' | 'master-spread';
  parentStoryId: string;
  frameId: string;
  spreadId: string;
  isVisible: boolean;
}): void {
  const { storyReferences, spreadType, parentStoryId, frameId, spreadId, isVisible } = params;
  if (spreadType === 'document-spread') {
    addToSetMap(storyReferences.docStoryToFramesMap, parentStoryId, frameId);
    addToSetMap(storyReferences.docStoryToSpreadsMap, parentStoryId, spreadId);
    if (isVisible) {
      addToSetMap(storyReferences.visibleDocStoryToFramesMap, parentStoryId, frameId);
    }
    return;
  }
  addToSetMap(storyReferences.masterStoryToFramesMap, parentStoryId, frameId);
  addToSetMap(storyReferences.masterStoryToSpreadsMap, parentStoryId, spreadId);
}

export function appendDiscoveredFrame(params: {
  acc: DiscoveredFrameItem[];
  kind: 'textFrame' | 'graphicFrame';
  shapeTag?: string;
  node: Record<string, any>;
  parentGroupId: string | null;
  nestingDepth: number;
  visible: boolean;
  transformChain: TransformResolution[];
}): void {
  params.acc.push({
    kind: params.kind,
    ...(params.shapeTag ? { shapeTag: params.shapeTag } : {}),
    node: params.node,
    parentGroupId: params.parentGroupId,
    nestingDepth: params.nestingDepth,
    visible: params.visible,
    transformChain: params.transformChain,
  });
}

export function processSpreadDiscoveredFrames(params: {
  discoveredFrames: DiscoveredFrameItem[];
  spreadId: string;
  spreadType: 'document-spread' | 'master-spread';
  entryPath: string;
  pages: IdmlSpreadRecord['pages'];
  layerVisibility: ReadonlyMap<string, boolean>;
  storyReferences: StoryReferenceMaps;
  addFinding: AddFindingFn;
  textFrames: IdmlTextFrameRecord[];
  imageFrames: IdmlImageFrameRecord[];
  buildTextFrame: (args: {
    item: DiscoveredFrameItem;
    frameId: string;
    spreadId: string;
    spreadType: 'document-spread' | 'master-spread';
    entryPath: string;
    pages: IdmlSpreadRecord['pages'];
    layerVisibility: ReadonlyMap<string, boolean>;
    storyReferences: StoryReferenceMaps;
    addFinding: AddFindingFn;
  }) => IdmlTextFrameRecord;
  buildImageFrame: (args: {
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
  }) => IdmlImageFrameRecord;
}): { spreadTfIds: string[]; spreadImgIds: string[]; nestedGroupFramesCount: number } {
  const spreadTfIds: string[] = [];
  const spreadImgIds: string[] = [];
  const seenFrameIdsInSpread = new Set<string>();
  let nestedGroupFramesCount = 0;

  for (const item of params.discoveredFrames) {
    if (item.kind === 'textFrame') {
      const frameId = String(item.node['@_Self'] || '');
      if (!frameId || seenFrameIdsInSpread.has(frameId)) continue;
      seenFrameIdsInSpread.add(frameId);
      spreadTfIds.push(frameId);
      if (item.nestingDepth > 0) nestedGroupFramesCount++;
      params.textFrames.push(params.buildTextFrame({
        item, frameId, spreadId: params.spreadId, spreadType: params.spreadType,
        entryPath: params.entryPath, pages: params.pages, layerVisibility: params.layerVisibility,
        storyReferences: params.storyReferences, addFinding: params.addFinding,
      }));
      continue;
    }
    const rect = item.node;
    const imgNode = rect.Image || rect.PDF || rect.EPS;
    const contentType = rect['@_ContentType'] ? String(rect['@_ContentType']) : undefined;
    if (!imgNode && contentType !== 'GraphicType') continue;
    const frameId = String(rect['@_Self'] || '');
    if (!frameId || seenFrameIdsInSpread.has(frameId)) continue;
    seenFrameIdsInSpread.add(frameId);
    spreadImgIds.push(frameId);
    if (item.nestingDepth > 0) nestedGroupFramesCount++;
    params.imageFrames.push(params.buildImageFrame({
      item, frameId, imgNode, contentType, spreadId: params.spreadId, spreadType: params.spreadType,
      entryPath: params.entryPath, pages: params.pages, layerVisibility: params.layerVisibility,
      addFinding: params.addFinding,
    }));
  }
  return { spreadTfIds, spreadImgIds, nestedGroupFramesCount };
}
