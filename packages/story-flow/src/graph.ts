import { SCHEMA_VERSION } from '../../contracts/src/common.ts';
import {
  StoryFlowAnalysisSchema,
  type IdmlInspectionReport,
  type IdmlTextFrameRecord,
  type StoryFlowAnalysis,
  type StoryFlowDiagnostic,
  type StoryFlowStatus,
} from '../../contracts/src/idml.ts';

export type { StoryFlowAnalysis, StoryFlowDiagnostic, StoryFlowStatus } from '../../contracts/src/idml.ts';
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

function buildStoryFlowPageIndex(report: IdmlInspectionReport): StoryFlowPageIndex {
  const spreadsById = new Map<string, IdmlInspectionReport['spreads'][number]>();
  const pagesById = new Map<string, IndexedPage[]>();
  const pagesBySpreadAndName = new Map<string, Map<string, IndexedPage[]>>();

  for (const spread of report.spreads) {
    if (!spreadsById.has(spread.spreadId)) {
      spreadsById.set(spread.spreadId, spread);
    }
    let spreadPagesByName = pagesBySpreadAndName.get(spread.spreadId);
    if (!spreadPagesByName) {
      spreadPagesByName = new Map<string, IndexedPage[]>();
      pagesBySpreadAndName.set(spread.spreadId, spreadPagesByName);
    }
    for (const page of spread.pages) {
      const indexedPage: IndexedPage = {
        pageId: page.pageId,
        name: page.name,
        spreadId: spread.spreadId,
      };
      const idMatches = pagesById.get(page.pageId);
      if (idMatches) {
        idMatches.push(indexedPage);
      } else {
        pagesById.set(page.pageId, [indexedPage]);
      }

      const nameMatches = spreadPagesByName.get(page.name);
      if (nameMatches) {
        nameMatches.push(indexedPage);
      } else {
        spreadPagesByName.set(page.name, [indexedPage]);
      }
    }
  }

  return { spreadsById, pagesById, pagesBySpreadAndName };
}

function resolveFramePage(frame: IdmlTextFrameRecord, pageIndex: StoryFlowPageIndex): PageResolution {
  const owningSpread = pageIndex.spreadsById.get(frame.spreadId);
  if (!owningSpread || owningSpread.spreadType !== frame.spreadType) return { status: 'unsupported' };
  if (frame.geometry?.pageAssignment?.status === 'unsupported') return { status: 'unsupported' };
  if (frame.geometry?.pageAssignment?.status === 'ambiguous') return { status: 'ambiguous' };
  if (frame.pageId) {
    const matches = pageIndex.pagesById.get(frame.pageId);
    if (!matches || matches.length !== 1) return { status: 'ambiguous' };
    return matches[0].spreadId === frame.spreadId ? { status: 'resolved', pageId: matches[0].pageId } : { status: 'unsupported' };
  }
  if (frame.pageName) {
    const matches = pageIndex.pagesBySpreadAndName.get(frame.spreadId)?.get(frame.pageName);
    return matches && matches.length === 1 ? { status: 'resolved', pageId: matches[0].pageId } : { status: 'ambiguous' };
  }
  return { status: 'unavailable' };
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

/**
 * Analyze source IDML links without inferring frame order from geometry or array order.
 * “verified” in this result is limited to structural IDML evidence.
 */
export function analyzeStoryFlows(report: IdmlInspectionReport): StoryFlowAnalysis[] {
  const framesById = new Map<string, IdmlTextFrameRecord[]>();
  const framesByStoryId = new Map<string, IdmlTextFrameRecord[]>();
  for (const frame of report.textFrames) {
    const group = framesById.get(frame.frameId);
    if (group) {
      group.push(frame);
    } else {
      framesById.set(frame.frameId, [frame]);
    }
    if (frame.parentStoryId !== null && frame.parentStoryId !== undefined) {
      const storyFrames = framesByStoryId.get(frame.parentStoryId);
      if (storyFrames) {
        storyFrames.push(frame);
      } else {
        framesByStoryId.set(frame.parentStoryId, [frame]);
      }
    }
  }
  const pageIndex = buildStoryFlowPageIndex(report);

  return [...report.stories]
    .sort((a, b) => compare(a.storyId, b.storyId))
    .map((story): StoryFlowAnalysis => {
      const diagnostics: StoryFlowDiagnostic[] = [];
      const referencedIds = new Set(story.referencedByFrameIds);
      const ownedFrames = framesByStoryId.get(story.storyId) ?? [];
      for (const frame of ownedFrames) referencedIds.add(frame.frameId);
      const observedFrameIds = [...referencedIds].sort(compare);
      const frames = observedFrameIds.flatMap((id) => {
        const matches = framesById.get(id) ?? [];
        if (matches.length === 0) {
          diagnostics.push({ code: 'missing-story-frame', frameId: id, detail: 'Story references a frame absent from the inspection report.' });
          return [];
        }
        if (matches.length > 1) diagnostics.push({ code: 'duplicate-frame-id', frameId: id, detail: 'The source inspection contains this frame identity more than once.' });
        const frame = matches[0];
        if (frame.parentStoryId !== story.storyId) {
          diagnostics.push({ code: 'cross-story-link', frameId: id, relatedFrameId: frame.parentStoryId ?? undefined, detail: 'Story frame reference does not match the frame ParentStory owner.' });
        }
        return [frame];
      });
      const frameById = new Map(frames.map((frame) => [frame.frameId, frame]));

      if (!story.isActive || story.storyContext !== 'document-active' || frames.length === 0 || frames.some((frame) => !frame.isVisible || frame.spreadType !== 'document-spread')) {
        diagnostics.push({ code: 'ineligible-story', detail: 'Only active visible document-spread Stories are eligible for editable document flow analysis.' });
      }
      if (report.status !== 'parsed' && report.status !== 'partially-parsed') {
        diagnostics.push({ code: 'ineligible-story', detail: 'The IDML report is not in a parsed state.' });
      }
      if (story.editSafety === 'unsupported-read-only' || story.unsupportedConstructs.length > 0) {
        diagnostics.push({ code: 'ineligible-story', detail: 'IDML inspection marked this Story unsupported or read-only.' });
      }

      for (const frame of frames) {
        if (frame.previousFrameId) {
          const target = framesById.get(frame.previousFrameId)?.[0];
          if (!target) diagnostics.push({ code: 'missing-previous-frame', frameId: frame.frameId, relatedFrameId: frame.previousFrameId, detail: 'PreviousTextFrame does not resolve to an inspected frame.' });
          else if (target.parentStoryId !== story.storyId) diagnostics.push({ code: 'cross-story-link', frameId: frame.frameId, relatedFrameId: frame.previousFrameId, detail: 'PreviousTextFrame resolves to a frame owned by another Story.' });
          else if (target.nextFrameId !== frame.frameId) diagnostics.push({ code: 'non-reciprocal-previous-link', frameId: frame.frameId, relatedFrameId: target.frameId, detail: 'Previous frame NextTextFrame does not point back to this frame.' });
        }
        if (frame.nextFrameId) {
          const target = framesById.get(frame.nextFrameId)?.[0];
          if (!target) diagnostics.push({ code: 'missing-next-frame', frameId: frame.frameId, relatedFrameId: frame.nextFrameId, detail: 'NextTextFrame does not resolve to an inspected frame.' });
          else if (target.parentStoryId !== story.storyId) diagnostics.push({ code: 'cross-story-link', frameId: frame.frameId, relatedFrameId: frame.nextFrameId, detail: 'NextTextFrame resolves to a frame owned by another Story.' });
          else if (target.previousFrameId !== frame.frameId) diagnostics.push({ code: 'non-reciprocal-next-link', frameId: frame.frameId, relatedFrameId: target.frameId, detail: 'Next frame PreviousTextFrame does not point back to this frame.' });
        }
        const pageResolution = resolveFramePage(frame, pageIndex);
        if (pageResolution.status === 'ambiguous') diagnostics.push({ code: 'ambiguous-page-assignment', frameId: frame.frameId, detail: 'IDML geometry has multiple or unresolved candidate pages.' });
        if (pageResolution.status === 'unavailable') diagnostics.push({ code: 'page-assignment-unavailable', frameId: frame.frameId, detail: 'No source page identity is available for this frame.' });
        if (pageResolution.status === 'unsupported') diagnostics.push({ code: 'unsupported-page-assignment', frameId: frame.frameId, detail: 'IDML page assignment is unsupported.' });
        if (frame.geometry?.geometryResolution === 'ambiguous') diagnostics.push({ code: 'ambiguous-geometry', frameId: frame.frameId, detail: 'IDML geometry resolution is ambiguous.' });
        if (frame.geometry?.geometryResolution === 'unsupported') diagnostics.push({ code: 'unsupported-geometry', frameId: frame.frameId, detail: 'IDML geometry resolution is unsupported.' });
        if (frame.resolutionConfidence === 'ambiguous') diagnostics.push({ code: 'ambiguous-geometry', frameId: frame.frameId, detail: 'The frame identity or bounds are marked ambiguous by IDML inspection.' });
      }

      const heads = frames.filter((frame) => frame.previousFrameId === null);
      if (heads.length > 1) diagnostics.push({ code: 'multiple-heads', detail: `Story has ${heads.length} frames with no previous-frame link.` });
      const orderedFrameIds: string[] = [];
      let hasCycle = false;
      if (heads.length === 1) {
        let current: IdmlTextFrameRecord | undefined = heads[0];
        const visited = new Set<string>();
        while (current) {
          if (visited.has(current.frameId)) {
            hasCycle = true;
            break;
          }
          visited.add(current.frameId);
          orderedFrameIds.push(current.frameId);
          current = current.nextFrameId ? frameById.get(current.nextFrameId) : undefined;
        }
        if (visited.size !== frames.length) diagnostics.push({ code: 'disconnected-components', detail: `The source-linked path covers ${visited.size} of ${frames.length} referenced frames.` });
      } else if (frames.length > 0 && heads.length !== 1) {
        diagnostics.push({ code: 'disconnected-components', detail: 'A complete ordered path cannot be established from the available heads.' });
      }
      // A disconnected cycle can have no head; detect it independently of path traversal.
      const visitState = new Map<string, 'visiting' | 'done'>();
      if (!hasCycle) {
        for (const start of frames) {
          const path: string[] = [];
          let current: IdmlTextFrameRecord | undefined = start;
          while (current) {
            const state = visitState.get(current.frameId);
            if (state === 'visiting') {
              hasCycle = true;
              break;
            }
            if (state === 'done') break;
            visitState.set(current.frameId, 'visiting');
            path.push(current.frameId);
            current = current.nextFrameId ? frameById.get(current.nextFrameId) : undefined;
          }
          for (const frameId of path) visitState.set(frameId, 'done');
          if (hasCycle) break;
        }
      }
      if (hasCycle) diagnostics.push({ code: 'cycle-detected', detail: 'A repeated frame identity exists in the NextTextFrame graph.' });

      const structuralErrors = diagnostics.some((item) => [
        'ineligible-story', 'missing-story-frame', 'duplicate-frame-id', 'cross-story-link',
        'missing-previous-frame', 'missing-next-frame', 'non-reciprocal-previous-link', 'non-reciprocal-next-link',
      ].includes(item.code));
      const geometryUnsupported = diagnostics.some((item) => item.code === 'unsupported-geometry' || item.code === 'unsupported-page-assignment');
      const ambiguous = diagnostics.some((item) => item.code === 'ambiguous-geometry' || item.code === 'ambiguous-page-assignment' || item.code === 'page-assignment-unavailable');
      const disconnected = diagnostics.some((item) => item.code === 'disconnected-components' || item.code === 'multiple-heads');
      const completePath = heads.length === 1 && orderedFrameIds.length === frames.length && frames.length > 0;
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
      if (!orderProven) orderedFrameIds.length = 0;

      const orderedFrames = orderedFrameIds.map((id) => frameById.get(id)).filter((frame): frame is IdmlTextFrameRecord => Boolean(frame));
      const pageResolutions = orderedFrames.map((frame) => resolveFramePage(frame, pageIndex));
      const pageIds = [...new Set(pageResolutions.filter((page): page is { status: 'resolved'; pageId: string } => page.status === 'resolved').map((page) => page.pageId))];
      const spreadIds = [...new Set(orderedFrames.map((frame) => frame.spreadId))];
      const pageAssignmentStatus = pageResolutions.length === 0 ? 'unavailable'
        : pageResolutions.some((page) => page.status === 'unsupported') ? 'unsupported'
        : pageResolutions.some((page) => page.status === 'ambiguous') ? 'ambiguous'
          : pageResolutions.some((page) => page.status === 'unavailable') ? 'unavailable'
            : 'resolved';
      const continuationType = status === 'unsupported-chain' || !orderProven
        ? 'unknown'
        : spreadIds.length > 1 ? 'cross-spread' : pageIds.length > 1 ? 'intra-spread' : pageIds.length === 1 ? 'single-page' : 'unknown';
      diagnostics.sort((a, b) => compare(`${a.code}:${a.frameId ?? ''}:${a.relatedFrameId ?? ''}:${a.detail}`, `${b.code}:${b.frameId ?? ''}:${b.relatedFrameId ?? ''}:${b.detail}`));

      return StoryFlowAnalysisSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        storyId: story.storyId,
        sourceIdmlSha256: report.sha256,
        status,
        observedFrameIds,
        orderedFrameIds: orderProven ? orderedFrameIds : [],
        pageIds,
        spreadIds,
        pageAssignmentStatus,
        geometryEvidenceStatus: geometryStatus(orderedFrames),
        continuationType,
        diagnostics,
        nativeLayoutVerified: false,
      });
    });
}
