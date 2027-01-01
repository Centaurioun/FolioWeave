import { SCHEMA_VERSION, StoryFlowAnalysisSchema, type IdmlInspectionReport, type IdmlTextFrameRecord, type StoryFlowAnalysis, type StoryFlowDiagnostic, type StoryFlowStatus } from '../../contracts/src/index.ts';

export type { StoryFlowAnalysis, StoryFlowDiagnostic, StoryFlowStatus } from '../../contracts/src/index.ts';
export type StoryFlowDiagnosticCode = StoryFlowDiagnostic['code'];

const compare = (a: string, b: string) => a.localeCompare(b, 'en');
type PageResolution = { status: 'resolved'; pageId: string } | { status: 'ambiguous' | 'unsupported' | 'unavailable' };

type IndexedPage = {
  pageId: string;
  name: string;
  spreadId: string;
};

type StoryFlowPageIndex = {
  spreadsById: Map<string, IdmlInspectionReport['spreads'][number]>;
  pagesById: Map<string, IndexedPage[]>;
  pagesBySpreadAndName: Map<string, Map<string, IndexedPage[]>>;
};

function recordIndexedPage(
  spreadId: string,
  page: IdmlInspectionReport['spreads'][number]['pages'][number],
  pagesById: Map<string, IndexedPage[]>,
  spreadPagesByName: Map<string, IndexedPage[]>,
): void {
  const indexed: IndexedPage = { pageId: page.pageId, name: page.name, spreadId };
  const idMatches = pagesById.get(page.pageId);
  if (idMatches) idMatches.push(indexed);
  else pagesById.set(page.pageId, [indexed]);

  const nameMatches = spreadPagesByName.get(page.name);
  if (nameMatches) nameMatches.push(indexed);
  else spreadPagesByName.set(page.name, [indexed]);
}

function buildStoryFlowPageIndex(report: IdmlInspectionReport): StoryFlowPageIndex {
  const spreadsById = new Map<string, IdmlInspectionReport['spreads'][number]>();
  const pagesById = new Map<string, IndexedPage[]>();
  const pagesBySpreadAndName = new Map<string, Map<string, IndexedPage[]>>();

  for (const spread of report.spreads) {
    if (!spreadsById.has(spread.spreadId)) spreadsById.set(spread.spreadId, spread);
    let spreadPagesByName = pagesBySpreadAndName.get(spread.spreadId);
    if (!spreadPagesByName) {
      spreadPagesByName = new Map<string, IndexedPage[]>();
      pagesBySpreadAndName.set(spread.spreadId, spreadPagesByName);
    }
    for (const page of spread.pages) {
      recordIndexedPage(spread.spreadId, page, pagesById, spreadPagesByName);
    }
  }

  return { spreadsById, pagesById, pagesBySpreadAndName };
}

function resolveExplicitPageId(
  frame: IdmlTextFrameRecord,
  pageIndex: StoryFlowPageIndex,
): PageResolution | null {
  if (!frame.pageId) return null;
  const matches = pageIndex.pagesById.get(frame.pageId);
  if (!matches || matches.length !== 1) return { status: 'ambiguous' };
  return matches[0]!.spreadId === frame.spreadId
    ? { status: 'resolved', pageId: matches[0]!.pageId }
    : { status: 'unsupported' };
}

function resolveNamedPageId(
  frame: IdmlTextFrameRecord,
  pageIndex: StoryFlowPageIndex,
): PageResolution {
  if (!frame.pageName) return { status: 'unavailable' };
  const matches = pageIndex.pagesBySpreadAndName.get(frame.spreadId)?.get(frame.pageName);
  return matches && matches.length === 1 ? { status: 'resolved', pageId: matches[0]!.pageId } : { status: 'ambiguous' };
}

function resolveFramePage(frame: IdmlTextFrameRecord, pageIndex: StoryFlowPageIndex): PageResolution {
  const owningSpread = pageIndex.spreadsById.get(frame.spreadId);
  if (!owningSpread || owningSpread.spreadType !== frame.spreadType) return { status: 'unsupported' };
  const geomStatus = frame.geometry?.pageAssignment?.status;
  if (geomStatus === 'unsupported') return { status: 'unsupported' };
  if (geomStatus === 'ambiguous') return { status: 'ambiguous' };
  return resolveExplicitPageId(frame, pageIndex) ?? resolveNamedPageId(frame, pageIndex);
}

function geometryStatus(frames: readonly IdmlTextFrameRecord[]): 'available' | 'approximate' | 'ambiguous' | 'unsupported' | 'unavailable' {
  if (frames.some((frame) => frame.geometry?.geometryResolution === 'unsupported')) return 'unsupported';
  if (frames.some((frame) => frame.geometry?.geometryResolution === 'ambiguous' || frame.resolutionConfidence === 'ambiguous')) return 'ambiguous';
  const hasUsableCoordinates = (frame: IdmlTextFrameRecord) => Boolean(
    frame.bounds || frame.rawBounds || frame.worldBounds || (frame.geometry?.polygon && frame.geometry.polygon.length >= 3),
  );
  if (frames.length === 0 || frames.some((frame) => !hasUsableCoordinates(frame))) return 'unavailable';
  if (frames.some((frame) => frame.resolutionConfidence === 'nested-group-approximate')) return 'approximate';
  return 'available';
}

function appendIndexedFrame(
  index: Map<string, IdmlTextFrameRecord[]>,
  key: string,
  frame: IdmlTextFrameRecord,
): void {
  const existing = index.get(key);
  if (existing) existing.push(frame);
  else index.set(key, [frame]);
}

function indexReportFrames(report: IdmlInspectionReport): {
  framesById: Map<string, IdmlTextFrameRecord[]>;
  framesByStoryId: Map<string, IdmlTextFrameRecord[]>;
} {
  const framesById = new Map<string, IdmlTextFrameRecord[]>();
  const framesByStoryId = new Map<string, IdmlTextFrameRecord[]>();
  for (const frame of report.textFrames) {
    appendIndexedFrame(framesById, frame.frameId, frame);
    if (frame.parentStoryId !== null && frame.parentStoryId !== undefined) {
      appendIndexedFrame(framesByStoryId, frame.parentStoryId, frame);
    }
  }
  return { framesById, framesByStoryId };
}

function collectStoryFrames(
  story: IdmlInspectionReport['stories'][number],
  framesById: ReadonlyMap<string, IdmlTextFrameRecord[]>,
  framesByStoryId: ReadonlyMap<string, IdmlTextFrameRecord[]>,
  diagnostics: StoryFlowDiagnostic[],
): { observedFrameIds: string[]; frames: IdmlTextFrameRecord[] } {
  const referencedIds = new Set(story.referencedByFrameIds);
  for (const frame of framesByStoryId.get(story.storyId) ?? []) referencedIds.add(frame.frameId);
  const observedFrameIds = [...referencedIds].sort(compare);
  const frames: IdmlTextFrameRecord[] = [];
  for (const id of observedFrameIds) {
    const matches = framesById.get(id) ?? [];
    if (matches.length === 0) {
      diagnostics.push({ code: 'missing-story-frame', frameId: id, detail: 'Story references a frame absent from the inspection report.' });
      continue;
    }
    if (matches.length > 1) {
      diagnostics.push({ code: 'duplicate-frame-id', frameId: id, detail: 'The source inspection contains this frame identity more than once.' });
    }
    const frame = matches[0]!;
    if (frame.parentStoryId !== story.storyId) {
      diagnostics.push({ code: 'cross-story-link', frameId: id, relatedFrameId: frame.parentStoryId ?? undefined, detail: 'Story frame reference does not match the frame ParentStory owner.' });
    }
    frames.push(frame);
  }
  return { observedFrameIds, frames };
}

function checkStoryEligibility(
  report: IdmlInspectionReport,
  story: IdmlInspectionReport['stories'][number],
  frames: readonly IdmlTextFrameRecord[],
  diagnostics: StoryFlowDiagnostic[],
): void {
  const hasHiddenOrNonDocFrame = frames.some((frame) => !frame.isVisible || frame.spreadType !== 'document-spread');
  if (!story.isActive || story.storyContext !== 'document-active' || frames.length === 0 || hasHiddenOrNonDocFrame) {
    diagnostics.push({ code: 'ineligible-story', detail: 'Only active visible document-spread Stories are eligible for editable document flow analysis.' });
  }
  if (report.status !== 'parsed' && report.status !== 'partially-parsed') {
    diagnostics.push({ code: 'ineligible-story', detail: 'The IDML report is not in a parsed state.' });
  }
  if (story.editSafety === 'unsupported-read-only' || story.unsupportedConstructs.length > 0) {
    diagnostics.push({ code: 'ineligible-story', detail: 'IDML inspection marked this Story unsupported or read-only.' });
  }
}

function validateNeighborLink(params: {
  frame: IdmlTextFrameRecord;
  neighborId: string | null | undefined;
  direction: 'previous' | 'next';
  storyId: string;
  framesById: ReadonlyMap<string, IdmlTextFrameRecord[]>;
  diagnostics: StoryFlowDiagnostic[];
}): void {
  const { frame, neighborId, direction, storyId, framesById, diagnostics } = params;
  if (!neighborId) return;
  const target = framesById.get(neighborId)?.[0];
  const label = direction === 'previous' ? 'PreviousTextFrame' : 'NextTextFrame';
  if (!target) {
    diagnostics.push({ code: direction === 'previous' ? 'missing-previous-frame' : 'missing-next-frame', frameId: frame.frameId, relatedFrameId: neighborId, detail: `${label} does not resolve to an inspected frame.` });
    return;
  }
  if (target.parentStoryId !== storyId) {
    diagnostics.push({ code: 'cross-story-link', frameId: frame.frameId, relatedFrameId: neighborId, detail: `${label} resolves to a frame owned by another Story.` });
    return;
  }
  const reciprocal = direction === 'previous' ? target.nextFrameId : target.previousFrameId;
  if (reciprocal !== frame.frameId) {
    const reciprocalLabel = direction === 'previous' ? 'NextTextFrame' : 'PreviousTextFrame';
    diagnostics.push({ code: direction === 'previous' ? 'non-reciprocal-previous-link' : 'non-reciprocal-next-link', frameId: frame.frameId, relatedFrameId: target.frameId, detail: `${direction === 'previous' ? 'Previous' : 'Next'} frame ${reciprocalLabel} does not point back to this frame.` });
  }
}

function validateFramePageAndGeometry(
  frame: IdmlTextFrameRecord,
  pageIndex: StoryFlowPageIndex,
  diagnostics: StoryFlowDiagnostic[],
): PageResolution {
  const pageResolution = resolveFramePage(frame, pageIndex);
  if (pageResolution.status === 'ambiguous') diagnostics.push({ code: 'ambiguous-page-assignment', frameId: frame.frameId, detail: 'IDML geometry has multiple or unresolved candidate pages.' });
  if (pageResolution.status === 'unavailable') diagnostics.push({ code: 'page-assignment-unavailable', frameId: frame.frameId, detail: 'No source page identity is available for this frame.' });
  if (pageResolution.status === 'unsupported') diagnostics.push({ code: 'unsupported-page-assignment', frameId: frame.frameId, detail: 'IDML page assignment is unsupported.' });
  if (frame.geometry?.geometryResolution === 'ambiguous') diagnostics.push({ code: 'ambiguous-geometry', frameId: frame.frameId, detail: 'IDML geometry resolution is ambiguous.' });
  if (frame.geometry?.geometryResolution === 'unsupported') diagnostics.push({ code: 'unsupported-geometry', frameId: frame.frameId, detail: 'IDML geometry resolution is unsupported.' });
  if (frame.resolutionConfidence === 'ambiguous') diagnostics.push({ code: 'ambiguous-geometry', frameId: frame.frameId, detail: 'The frame identity or bounds are marked ambiguous by IDML inspection.' });
  return pageResolution;
}

function detectDisconnectedCycle(
  frames: readonly IdmlTextFrameRecord[],
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>,
): boolean {
  const visitState = new Map<string, 'visiting' | 'done'>();
  for (const start of frames) {
    const path: string[] = [];
    let current: IdmlTextFrameRecord | undefined = start;
    while (current) {
      const state = visitState.get(current.frameId);
      if (state === 'visiting') return true;
      if (state === 'done') break;
      visitState.set(current.frameId, 'visiting');
      path.push(current.frameId);
      current = current.nextFrameId ? frameById.get(current.nextFrameId) : undefined;
    }
    for (const frameId of path) visitState.set(frameId, 'done');
  }
  return false;
}

function walkChainFromHead(
  head: IdmlTextFrameRecord,
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>,
  totalFrames: number,
  diagnostics: StoryFlowDiagnostic[],
): { orderedFrameIds: string[]; hasCycle: boolean } {
  const orderedFrameIds: string[] = [];
  const visited = new Set<string>();
  let current: IdmlTextFrameRecord | undefined = head;
  let hasCycle = false;
  while (current) {
    if (visited.has(current.frameId)) { hasCycle = true; break; }
    visited.add(current.frameId);
    orderedFrameIds.push(current.frameId);
    current = current.nextFrameId ? frameById.get(current.nextFrameId) : undefined;
  }
  if (visited.size !== totalFrames) {
    diagnostics.push({ code: 'disconnected-components', detail: `The source-linked path covers ${visited.size} of ${totalFrames} referenced frames.` });
  }
  return { orderedFrameIds, hasCycle };
}

function traceOrderedFrameChain(
  frames: readonly IdmlTextFrameRecord[],
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>,
  diagnostics: StoryFlowDiagnostic[],
): { orderedFrameIds: string[]; hasCycle: boolean; headCount: number } {
  const heads = frames.filter((frame) => frame.previousFrameId === null);
  if (heads.length > 1) diagnostics.push({ code: 'multiple-heads', detail: `Story has ${heads.length} frames with no previous-frame link.` });

  let orderedFrameIds: string[] = [];
  let hasCycle = false;
  if (heads.length === 1) {
    const walked = walkChainFromHead(heads[0]!, frameById, frames.length, diagnostics);
    orderedFrameIds = walked.orderedFrameIds;
    hasCycle = walked.hasCycle;
  } else if (frames.length > 0) {
    diagnostics.push({ code: 'disconnected-components', detail: 'A complete ordered path cannot be established from the available heads.' });
  }

  if (!hasCycle) hasCycle = detectDisconnectedCycle(frames, frameById);
  if (hasCycle) diagnostics.push({ code: 'cycle-detected', detail: 'A repeated frame identity exists in the NextTextFrame graph.' });
  return { orderedFrameIds, hasCycle, headCount: heads.length };
}

const STRUCTURAL_ERROR_CODES = new Set<StoryFlowDiagnosticCode>([
  'ineligible-story', 'missing-story-frame', 'duplicate-frame-id', 'cross-story-link',
  'missing-previous-frame', 'missing-next-frame', 'non-reciprocal-previous-link', 'non-reciprocal-next-link',
]);

function resolveFlowStatus(params: {
  diagnostics: readonly StoryFlowDiagnostic[];
  hasCycle: boolean;
  completePath: boolean;
}): { status: StoryFlowStatus; orderProven: boolean } {
  const { diagnostics, hasCycle, completePath } = params;
  const structuralErrors = diagnostics.some((item) => STRUCTURAL_ERROR_CODES.has(item.code));
  const geometryUnsupported = diagnostics.some((item) => item.code === 'unsupported-geometry' || item.code === 'unsupported-page-assignment');
  const ambiguous = diagnostics.some((item) => item.code === 'ambiguous-geometry' || item.code === 'ambiguous-page-assignment' || item.code === 'page-assignment-unavailable');
  const disconnected = diagnostics.some((item) => item.code === 'disconnected-components' || item.code === 'multiple-heads');
  const orderProven = completePath && !hasCycle && !structuralErrors;

  const status: StoryFlowStatus = structuralErrors || geometryUnsupported
    ? 'unsupported-chain'
    : hasCycle
      ? 'cyclic-chain'
      : disconnected || !completePath
        ? 'disconnected-chain'
        : ambiguous
          ? 'ambiguous-chain'
          : 'verified-structural-chain';
  return { status, orderProven };
}

function resolvePageAssignmentStatus(
  pageResolutions: readonly PageResolution[],
): StoryFlowAnalysis['pageAssignmentStatus'] {
  if (pageResolutions.length === 0) return 'unavailable';
  if (pageResolutions.some((p) => p.status === 'unsupported')) return 'unsupported';
  if (pageResolutions.some((p) => p.status === 'ambiguous')) return 'ambiguous';
  if (pageResolutions.some((p) => p.status === 'unavailable')) return 'unavailable';
  return 'resolved';
}

function resolveContinuationType(
  status: StoryFlowStatus,
  orderProven: boolean,
  spreadIds: readonly string[],
  pageIds: readonly string[],
): StoryFlowAnalysis['continuationType'] {
  if (status === 'unsupported-chain' || !orderProven) return 'unknown';
  if (spreadIds.length > 1) return 'cross-spread';
  if (pageIds.length > 1) return 'intra-spread';
  return pageIds.length === 1 ? 'single-page' : 'unknown';
}

function analyzeSingleStoryFlow(
  story: IdmlInspectionReport['stories'][number],
  report: IdmlInspectionReport,
  framesById: ReadonlyMap<string, IdmlTextFrameRecord[]>,
  framesByStoryId: ReadonlyMap<string, IdmlTextFrameRecord[]>,
  pageIndex: StoryFlowPageIndex,
): StoryFlowAnalysis {
  const diagnostics: StoryFlowDiagnostic[] = [];
  const { observedFrameIds, frames } = collectStoryFrames(story, framesById, framesByStoryId, diagnostics);
  const frameById = new Map(frames.map((frame) => [frame.frameId, frame]));

  checkStoryEligibility(report, story, frames, diagnostics);
  const pageResolutionByFrameId = new Map<string, PageResolution>();
  for (const frame of frames) {
    validateNeighborLink({ frame, neighborId: frame.previousFrameId, direction: 'previous', storyId: story.storyId, framesById, diagnostics });
    validateNeighborLink({ frame, neighborId: frame.nextFrameId, direction: 'next', storyId: story.storyId, framesById, diagnostics });
    pageResolutionByFrameId.set(frame.frameId, validateFramePageAndGeometry(frame, pageIndex, diagnostics));
  }

  const { orderedFrameIds, hasCycle, headCount } = traceOrderedFrameChain(frames, frameById, diagnostics);
  const completePath = headCount === 1 && orderedFrameIds.length === frames.length && frames.length > 0;
  const { status, orderProven } = resolveFlowStatus({ diagnostics, hasCycle, completePath });
  const finalOrderedIds = orderProven ? orderedFrameIds : [];

  const orderedFrames = finalOrderedIds.map((id) => frameById.get(id)).filter((frame): frame is IdmlTextFrameRecord => Boolean(frame));
  const pageResolutions = orderedFrames.map((frame) => pageResolutionByFrameId.get(frame.frameId) ?? resolveFramePage(frame, pageIndex));
  const pageIds = [...new Set(pageResolutions.filter((page): page is { status: 'resolved'; pageId: string } => page.status === 'resolved').map((page) => page.pageId))];
  const spreadIds = [...new Set(orderedFrames.map((frame) => frame.spreadId))];

  diagnostics.sort((a, b) => compare(`${a.code}:${a.frameId ?? ''}:${a.relatedFrameId ?? ''}:${a.detail}`, `${b.code}:${b.frameId ?? ''}:${b.relatedFrameId ?? ''}:${b.detail}`));

  return StoryFlowAnalysisSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    storyId: story.storyId,
    sourceIdmlSha256: report.sha256,
    status,
    observedFrameIds,
    orderedFrameIds: finalOrderedIds,
    pageIds,
    spreadIds,
    pageAssignmentStatus: resolvePageAssignmentStatus(pageResolutions),
    geometryEvidenceStatus: geometryStatus(orderedFrames),
    continuationType: resolveContinuationType(status, orderProven, spreadIds, pageIds),
    diagnostics,
    nativeLayoutVerified: false,
  });
}

/**
 * Analyze source IDML links without inferring frame order from geometry or array order.
 * “verified” in this result is limited to structural IDML evidence.
 */
export function analyzeStoryFlows(report: IdmlInspectionReport): StoryFlowAnalysis[] {
  const { framesById, framesByStoryId } = indexReportFrames(report);
  const pageIndex = buildStoryFlowPageIndex(report);

  return [...report.stories]
    .sort((a, b) => compare(a.storyId, b.storyId))
    .map((story) => analyzeSingleStoryFlow(story, report, framesById, framesByStoryId, pageIndex));
}
