import { createHash } from 'node:crypto';
import type { AppleEventScriptRunner } from '../appleevent-runner.ts';
import type { ComposedIdmlPreDispatchResult } from '../composed-idml-pre-dispatch.ts';
import {
  ComposedIdmlVerificationError,
  NativeComposedInspectionReportSchema,
  type NativeComposedInspectionReport,
  type NativeComposedStory,
  type NativeComposedTextFrame,
} from './native-verification-contracts.ts';
import {
  buildAndVerifyIdmlToNativeIdentityMapping,
  verifyNativeStoryTextFidelity,
  type IdmlToNativeFrameMapping,
} from './story-identity-verification.ts';
import { verifyComposedNativeTypographyAndFonts } from './typography-font-observation.ts';

export interface InspectComposedNativeDocumentOptions {
  readonly runDir: string;
  readonly stepName: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number | string;
    readonly filePath?: string | null;
  };
  readonly allowUnsaved?: boolean;
  readonly includeStoryContents?: boolean;
  readonly recomposeBeforeSave?: boolean;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
}

export async function inspectComposedNativeDocument(
  options: InspectComposedNativeDocumentOptions,
): Promise<NativeComposedInspectionReport> {
  const params: Record<string, unknown> = {
    operation: 'inspect-composed-document',
    expectedNativeDocumentId: options.targetDocument.nativeDocumentId,
    allowUnsaved: Boolean(options.allowUnsaved),
    includeStoryContents: options.includeStoryContents ?? true,
    ...(options.recomposeBeforeSave ? { recomposeBeforeSave: true } : {}),
  };
  if (options.targetDocument.filePath !== undefined) {
    params.expectedPath = options.targetDocument.filePath;
  }

  const dispatch = await options.runner({
    runDir: options.runDir,
    stepName: options.stepName,
    params,
    timeoutMs: options.timeoutMs ?? 15_000,
  });

  const raw = dispatch.parsedResult;
  if (!raw || raw.ok !== true) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `inspect-composed-document failed for step "${options.stepName}": ${String(raw?.error ?? 'no response')}`,
    );
  }

  const parsed = NativeComposedInspectionReportSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `Invalid inspect-composed-document payload on step "${options.stepName}": ${parsed.error.message}`,
    );
  }

  return parsed.data;
}

function failInspection(reason: string): never {
  throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', reason);
}

function requireNonOversetFit(value: boolean | null, kind: string, id: string): void {
  if (value !== false) {
    throw new ComposedIdmlVerificationError(
      value ? 'NATIVE_OVERSET_DETECTED' : 'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
      `${kind} ${id.slice(0, 64)} did not pass the issue overset gate.`,
    );
  }
}

function hasUniqueIds(items: readonly { readonly id: string }[]): boolean {
  return new Set(items.map((item) => item.id)).size === items.length;
}

function hasMatchingInventoryCounts(report: NativeComposedInspectionReport): boolean {
  const { document } = report;
  return (
    document.pageCount === report.pages.length &&
    document.storyCount === report.stories.length &&
    document.textFrameCount === report.textFrames.length &&
    document.spreadCount === report.spreads.length
  );
}

function assertCompleteNativeInventory(report: NativeComposedInspectionReport): void {
  const uniqueInventories =
    hasUniqueIds(report.stories) &&
    hasUniqueIds(report.textFrames) &&
    hasUniqueIds(report.pages);
  if (!hasMatchingInventoryCounts(report) || !uniqueInventories) {
    failInspection('INCOMPLETE_NATIVE_INVENTORY');
  }
}

function resolveOrderedSpreadPages(
  report: NativeComposedInspectionReport,
  pages: Map<string, number>,
): number[][] {
  const spreadPages = report.spreads.map((spread) =>
    spread.pageIds.map((id) => {
      const index = pages.get(id);
      if (index === undefined) return failInspection('NATIVE_SPREAD_PAGE_UNKNOWN');
      return index + 1;
    }),
  );
  const pageOrder = spreadPages.flat();
  if (pageOrder.length !== report.pages.length || pageOrder.some((page, i) => page !== i + 1)) {
    failInspection('NATIVE_SPREAD_ORDER_INCOMPLETE');
  }
  return spreadPages;
}

function measureVisibleFrames(
  report: NativeComposedInspectionReport,
  storyIds: ReadonlySet<string>,
): number {
  let measuredFrames = 0;
  for (const frame of report.textFrames) {
    if (frame.visible === false && frame.overset !== true) continue;
    if (!frame.storyId || !storyIds.has(frame.storyId)) failInspection('UNRESOLVED_NATIVE_FRAME');
    requireNonOversetFit(frame.overset, 'Frame', frame.id);
    measuredFrames++;
  }
  return measuredFrames;
}

function computeStoryEvidenceHash(
  story: NativeComposedStory,
  frames: ReadonlyMap<string, NativeComposedTextFrame>,
  pages: ReadonlyMap<string, number>,
): string {
  if (story.contents === null || story.paragraphCount !== story.paragraphs.length) {
    failInspection('INCOMPLETE_STORY_CONTENT');
  }
  const flow = story.frameIds.map((id) => {
    const frame = frames.get(id);
    if (!frame || frame.storyId !== story.id) return failInspection('INCONSISTENT_NATIVE_STORY_FRAME');
    return [
      frame.pageId ? pages.get(frame.pageId) ?? null : null,
      frame.visible,
      frame.columnCount,
      frame.characterCount,
      frame.lineCount,
      frame.bounds,
    ];
  });
  return createHash('sha256')
    .update(JSON.stringify([story.context, story.contents, story.characterCount, story.paragraphs, flow]))
    .digest('hex');
}

function collectStoryContinuityEvidence(
  report: NativeComposedInspectionReport,
  storyIds: Set<string>,
  frames: Map<string, NativeComposedTextFrame>,
  pages: Map<string, number>,
): {
  readonly measuredFrames: number;
  readonly measuredStories: number;
  readonly evidence: string[];
} {
  const measuredFrames = measureVisibleFrames(report, storyIds);
  let measuredStories = 0;

  const evidence = report.stories
    .map((story) => {
      if (story.context === 'document-active' || story.overset === true) {
        requireNonOversetFit(story.overset, 'Story', story.id);
        measuredStories++;
      }
      return computeStoryEvidenceHash(story, frames, pages);
    })
    .sort();

  if (!measuredStories || !measuredFrames) failInspection('NO_MEASURED_NATIVE_STORIES');

  return { measuredFrames, measuredStories, evidence };
}

function validateLinkInventory(report: NativeComposedInspectionReport) {
  const links = report.linkSummary;
  const expectedTotal = links
    ? links.normal + links.embedded + links.missing + links.modified + links.unknown
    : -1;
  if (!links || links.total !== expectedTotal) {
    return failInspection('INCOMPLETE_NATIVE_LINK_INVENTORY');
  }
  const roots = links.roots;
  if (roots && roots.inside + roots.outside + roots.unresolved !== links.total - links.embedded) {
    return failInspection('INCOMPLETE_NATIVE_LINK_ROOTS');
  }
  const reviewCounts = [links.missing, links.modified, links.unknown];
  if (reviewCounts.some((count) => Boolean(count))) {
    return failInspection('NATIVE_LINK_REVIEW_REQUIRED:' + reviewCounts.join('/'));
  }
  return links;
}

function buildGraphicReviewSummary(
  report: NativeComposedInspectionReport,
  pages: Map<string, number>,
) {
  const graphics = report.graphicMeasurements?.map((g) => ({
    pageIndex: g.pageId ? pages.get(g.pageId) ?? null : null,
    bounds: g.bounds,
    effectivePpi: g.effectivePpi,
  }));
  const measured = graphics
    ?.flatMap((g) =>
      g.effectivePpi
        ? [{ pageIndex: g.pageIndex, minimumPpi: Math.min(...g.effectivePpi) }]
        : [],
    )
    .sort((a, b) => a.minimumPpi - b.minimumPpi || (a.pageIndex ?? -1) - (b.pageIndex ?? -1));

  return graphics && measured
    ? {
        total: graphics.length,
        measured: measured.length,
        unmeasured: graphics.length - measured.length,
        lowestResolutions: measured.slice(0, 12),
        geometrySha256: createHash('sha256')
          .update(JSON.stringify(graphics.map((g) => JSON.stringify(g)).sort()))
          .digest('hex'),
        printReadinessVerified: false,
      }
    : null;
}

export function measureIssueContinuity(report: NativeComposedInspectionReport) {
  assertCompleteNativeInventory(report);

  const storyIds = new Set(report.stories.map((s) => s.id));
  const frames = new Map(report.textFrames.map((f) => [f.id, f]));
  const pages = new Map(report.pages.map((p) => [p.id, p.index]));

  const spreadPages = resolveOrderedSpreadPages(report, pages);
  const { measuredFrames, measuredStories, evidence } = collectStoryContinuityEvidence(
    report,
    storyIds,
    frames,
    pages,
  );
  const links = validateLinkInventory(report);
  const graphicReview = buildGraphicReviewSummary(report, pages);

  return {
    graphicReview,
    spreadPages,
    pageLabels:[...report.pages].sort((a,b)=>a.index-b.index).map(page=>page.name),
    pages: report.pages.length,
    stories: report.stories.length,
    measuredStories,
    measuredFrames,
    links,
    contentAndFlowSha256: createHash('sha256')
      .update(JSON.stringify([report.pages.length, evidence]))
      .digest('hex'),
  };
}

function resolveFrameUsageEntry(
  mapping: IdmlToNativeFrameMapping,
  frameIndex: ReadonlyMap<string, NativeComposedTextFrame>,
  pageIndex: ReadonlyMap<string, number>,
): { readonly pageIndex: number; readonly lines: number | null; readonly characters: number | null } {
  const frame = frameIndex.get(mapping.nativeFrameId);
  const page = frame?.pageId ? pageIndex.get(frame.pageId) : undefined;
  if (!frame || page === undefined) {
    throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', 'ARTICLE_FRAME_PAGE_UNKNOWN');
  }
  return { pageIndex: page, lines: frame.lineCount ?? null, characters: frame.characterCount };
}

function summarizeArticleFrameUsage(
  frameMappings: readonly IdmlToNativeFrameMapping[],
  frameIndex: Map<string, NativeComposedTextFrame>,
  pageIndex: Map<string, number>,
) {
  const usage = frameMappings.map((mapping) =>
    resolveFrameUsageEntry(mapping, frameIndex, pageIndex),
  );
  const occupied = usage.filter((f) => f.lines !== null && f.lines > 0);
  const allMeasured = usage.every((f) => f.lines !== null);
  return {
    occupiedPageIndices:[...new Set(occupied.map(f=>f.pageIndex))],
    firstComposedPageIndex: allMeasured ? occupied[0]?.pageIndex ?? null : null,
    lastComposedPageIndex: allMeasured ? occupied.at(-1)?.pageIndex ?? null : null,
    emptyFrameCount: usage.filter((f) => f.lines === 0).length,
    unmeasuredFrameCount: usage.filter((f) => f.lines === null).length,
    singleLineFramePageIndices: usage.filter((f) => f.lines === 1).slice(0, 12).map((f) => f.pageIndex),
  };
}

export function reconcileNativeIssue(
  input: ComposedIdmlPreDispatchResult,
  nativeReport: NativeComposedInspectionReport,
  stage: 'pre-save' | 'post-reopen',
) {
  const identities = new Set<string>();
  const frameIndex = new Map(nativeReport.textFrames.map((f) => [f.id, f]));
  const pageIndex = new Map(nativeReport.pages.map((p) => [p.id, p.index]));

  return (input.issueStories ?? []).map((item) => {
    const mapping = buildAndVerifyIdmlToNativeIdentityMapping({
      idmlReport: input.composedReport,
      nativeReport,
      expectedStoryId: item.storyId,
      expectedOrderedFrameIds: item.frameIds,
      expectedBlocks: item.blocks,
      stage,
    });
    if (identities.has(mapping.nativeStoryId)) {
      throw new ComposedIdmlVerificationError('NATIVE_STORY_IDENTITY_MISMATCH', 'DUPLICATE_NATIVE_ISSUE_TARGET');
    }
    identities.add(mapping.nativeStoryId);

    const story = nativeReport.stories.find((s) => s.id === mapping.nativeStoryId);
    const fidelity = verifyNativeStoryTextFidelity({
      expectedBlocks: item.blocks,
      nativeStoryContents: story?.contents ?? null,
    });
    verifyComposedNativeTypographyAndFonts({
      nativeReport,
      targetNativeStoryId: mapping.nativeStoryId,
      mappedNativeFrameIds: mapping.frameMappings.map((f) => f.nativeFrameId),
      expectedBlocks: item.blocks,
      expectedFontFamilies: input.effectiveExpectedFontFamilies,
      expectedStyleMetrics: input.effectiveExpectedStyleMetrics,
    });

    const usageSummary = summarizeArticleFrameUsage(mapping.frameMappings, frameIndex, pageIndex);
    return {
      position: item.position,
      sourceSha256: item.sourceSha256,
      ...usageSummary,
      frameCount: mapping.frameMappings.length,
      text: fidelity,
    };
  });
}
