import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
import type { ComposedIdmlPreDispatchResult } from './composed-idml-pre-dispatch.ts';
import {
  normalizeNativeStoryContentsToParagraphs,
  normalizeStoryTextParagraphs,
  type NativeComposedInspectionReport,
} from './composed-idml-verification.ts';
import { imageOperationId, type NativeImages } from './issue-images.ts';

// The only authorized adjustment is a uniform reduction from zero tracking,
// expressed in thousandths of an em. No format changes on mixed tracking.
export const TrackingConsent = z.object({
  mode: z.literal('uniform-zero-tracking-v1'),
  maximum: z.union([z.literal(0), z.literal(5), z.literal(10)]),
  paragraphFlow: z.literal(true).optional(),
}).strict();
export type TrackingConsent = z.infer<typeof TrackingConsent>;
export type FitChange = { position: number; tracking: number; attempts: number };

const HEADING_STYLE_PATTERN = /^(heading|başlık|baslik|ara başlık|alt başlık|headline|subhead)([ _-]?[1-6])?$/iu;

const FitTrackingReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('fit-overset-tracking'),
  documentId: z.coerce.string(),
  changes: z.array(z.object({
    position: z.number().int().positive(),
    tracking: z.number().int().negative(),
    attempts: z.number().int().min(1).max(2),
  })).min(1).max(8),
});

const ParagraphFlowReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('paragraph-flow'),
  documentId: z.coerce.string(),
  balanced: z.number().int().nonnegative(),
  keeps: z.number().int().nonnegative(),
  rolledBack: z.boolean(),
});

export function productionOperationId(output: string, images?: NativeImages, consent?: TrackingConsent) {
  const base = images ? imageOperationId(output, images.instructions) : 'issue-' + output;
  if (!consent) return base;
  return 'fit-' + createHash('sha256').update(JSON.stringify([base, TrackingConsent.parse(consent)])).digest('hex');
}

type Article = NonNullable<ComposedIdmlPreDispatchResult['issueStories']>[number];
type NativeStory = NativeComposedInspectionReport['stories'][number];
type FitTarget = {
  position: number;
  storyId: string;
  frameIds: string[];
  characters: number;
  paragraphs: number;
};

function matchesExpectedParagraphs(story: NativeStory, expected: readonly string[]): boolean {
  if (story.context !== 'document-active' || !story.contents) return false;
  if (story.paragraphCount !== expected.length) return false;
  const actual = normalizeNativeStoryContentsToParagraphs(story.contents);
  return actual.length === expected.length && actual.every((text, i) => text === expected[i]);
}

function isVisiblePageFrame(
  report: NativeComposedInspectionReport,
  storyId: string,
  frameId: string,
): boolean {
  return report.textFrames.some(
    (f) => f.id === frameId && f.storyId === storyId && f.visible === true && f.pageId !== null,
  );
}

function hasValidFrameChain(
  report: NativeComposedInspectionReport,
  story: NativeStory,
  expectedFrameCount: number,
): boolean {
  if (expectedFrameCount === 0 || story.containerFrameIds.length !== expectedFrameCount) return false;
  if (new Set(story.containerFrameIds).size !== expectedFrameCount) return false;
  return story.containerFrameIds.every((id) => isVisiblePageFrame(report, story.id, id));
}

function identify(report: NativeComposedInspectionReport, article: Article): NativeStory {
  const expected = normalizeStoryTextParagraphs(article.blocks);
  const candidates = report.stories.filter((story) => matchesExpectedParagraphs(story, expected));
  if (candidates.length !== 1) throw new Error('FIT_SOURCE_NOT_UNIQUE');
  const story = candidates[0]!;
  if (!hasValidFrameChain(report, story, article.frameIds.length)) {
    throw new Error('FIT_FRAME_CHAIN_UNAVAILABLE');
  }
  return story;
}

export function verifyFitChanges(
  report: NativeComposedInspectionReport,
  source: ComposedIdmlPreDispatchResult,
  changes: readonly FitChange[],
) {
  for (const change of changes) {
    const item = source.issueStories?.find((a) => a.position === change.position);
    if (!item) throw new Error('FIT_ARTICLE_CHANGED');
    const story = identify(report, item);
    if (story.overset !== false || story.uniformTracking !== change.tracking) {
      throw new Error('FIT_RESULT_CHANGED');
    }
  }
}

function isEligibleOversetStory(story: NativeStory): boolean {
  if (!story.contents || story.contents.length > 100000) return false;
  if (story.uniformTracking !== 0 || story.characterCount === null) return false;
  return story.context === 'document-active';
}

function resolveFitTarget(
  report: NativeComposedInspectionReport,
  issueStories: readonly Article[],
  story: NativeStory,
): FitTarget {
  if (!isEligibleOversetStory(story)) throw new Error('FIT_STYLE_NOT_ELIGIBLE');
  const actual = normalizeNativeStoryContentsToParagraphs(story.contents!);
  const matches = issueStories.filter(
    (a) => a.blocks.length === actual.length && normalizeStoryTextParagraphs(a.blocks).every((t, i) => t === actual[i]),
  );
  if (matches.length !== 1 || identify(report, matches[0]!).id !== story.id) {
    throw new Error('FIT_SOURCE_NOT_UNIQUE');
  }
  return {
    position: matches[0]!.position,
    storyId: story.id,
    frameIds: story.containerFrameIds,
    characters: story.characterCount!,
    paragraphs: story.paragraphCount,
  };
}

function isValidFitChangeEntry(change: FitChange, target: FitTarget, maxTracking: number): boolean {
  return change.position === target.position && change.tracking === -5 * change.attempts && -change.tracking <= maxTracking;
}

function assertValidFitReply(
  reply: z.infer<typeof FitTrackingReplySchema>,
  nativeDocumentId: number,
  targets: readonly FitTarget[],
  maxTracking: number,
): void {
  if (reply.documentId !== String(nativeDocumentId) || reply.changes.length !== targets.length) {
    throw new Error('FIT_RECEIPT_INVALID');
  }
  if (reply.changes.some((change, i) => !isValidFitChangeEntry(change, targets[i]!, maxTracking))) {
    throw new Error('FIT_RECEIPT_INVALID');
  }
}

function assertFitPreconditions(
  report: NativeComposedInspectionReport,
  issueStories: readonly Article[] | undefined,
  oversetCount: number,
): asserts issueStories is readonly Article[] {
  if (!report.recomposed || oversetCount > 8) {
    throw new Error('FIT_LIMIT_OR_SOURCE');
  }
  if (!issueStories || issueStories.length === 0) {
    throw new Error('FIT_LIMIT_OR_SOURCE');
  }
}

function collectUniqueFitTargets(
  report: NativeComposedInspectionReport,
  issueStories: readonly Article[],
  overset: readonly NativeStory[],
): FitTarget[] {
  const targets = overset.map((story) => resolveFitTarget(report, issueStories, story));
  if (new Set(targets.map((t) => t.position)).size !== targets.length) {
    throw new Error('FIT_DUPLICATE_ARTICLE');
  }
  return targets;
}

export async function correctMeasuredOverset(options: {
  report: NativeComposedInspectionReport;
  source: ComposedIdmlPreDispatchResult;
  consent: TrackingConsent;
  nativeDocumentId: number;
  runner: AppleEventScriptRunner;
  runDir: string;
}): Promise<FitChange[]> {
  const { report, source, runDir, runner, nativeDocumentId } = options;
  const consent = TrackingConsent.parse(options.consent);
  const overset = report.stories.filter((s) => s.overset === true);
  if (!overset.length) return [];
  const issueStories = source.issueStories;
  assertFitPreconditions(report, issueStories, overset.length);
  const targets = collectUniqueFitTargets(report, issueStories, overset);
  const result = await runner({
    runDir,
    stepName: '03b-bounded-fit',
    timeoutMs: 60000,
    params: { operation: 'fit-overset-tracking', expectedNativeDocumentId: nativeDocumentId, maximum: consent.maximum, targets },
  });
  const restored=z.object({ok:z.literal(true), operation:z.literal('fit-limit-restored'),
    documentId:z.string(), position:z.number().int().positive(), maximum:z.union([z.literal(5),z.literal(10)])})
    .strict().safeParse(result.parsedResult);
  if (restored.success) {
    const data=restored.data;
    if (data.documentId!==String(nativeDocumentId) || data.maximum!==consent.maximum ||
        !targets.some(t=>t.position===data.position)) throw new Error('FIT_RECEIPT_INVALID');
    throw new MeasuredOverflow(targets.map(t=>t.position),true);
  }
  const reply = FitTrackingReplySchema.parse(result.parsedResult);
  assertValidFitReply(reply, nativeDocumentId, targets, consent.maximum);
  return reply.changes;
}

function isHeadingBlockStyle(styleName: string | null | undefined): boolean {
  const leafStyle = (styleName ?? '').split('/').pop()?.trim() ?? '';
  return HEADING_STYLE_PATTERN.test(leafStyle);
}

function buildParagraphFlowTarget(report: NativeComposedInspectionReport, article: Article) {
  const story = identify(report, article);
  const headings = article.blocks.flatMap((b, i) =>
    i + 1 < article.blocks.length && isHeadingBlockStyle(b.styleName) ? [i] : [],
  );
  return {
    position: article.position,
    storyId: story.id,
    frameIds: story.containerFrameIds,
    paragraphs: article.blocks.length,
    headings,
  };
}

function resolveParagraphFlowStories(
  report: NativeComposedInspectionReport,
  source: ComposedIdmlPreDispatchResult,
): readonly Article[] {
  const issueStories = source.issueStories;
  if (!report.recomposed || !issueStories) {
    throw new Error('FLOW_SOURCE_REQUIRED');
  }
  if (issueStories.length === 0 || issueStories.length > 100) {
    throw new Error('FLOW_SOURCE_REQUIRED');
  }
  return issueStories;
}

function buildParagraphFlowTargets(
  report: NativeComposedInspectionReport,
  source: ComposedIdmlPreDispatchResult,
) {
  const issueStories = resolveParagraphFlowStories(report, source);
  const targets = issueStories.map((article) => buildParagraphFlowTarget(report, article));
  if (targets.reduce((n, t) => n + t.paragraphs, 0) > 5000) throw new Error('FLOW_LIMIT');
  return targets;
}

export async function adjustParagraphFlow(
  report: NativeComposedInspectionReport,
  source: ComposedIdmlPreDispatchResult,
  runner: AppleEventScriptRunner,
  runDir: string,
  nativeDocumentId: number,
) {
  const targets = buildParagraphFlowTargets(report, source);
  const response = await runner({
    runDir,
    stepName: '03a-paragraph-flow',
    timeoutMs: 90000,
    params: { operation: 'paragraph-flow', expectedNativeDocumentId: nativeDocumentId, targets },
  });
  const result = ParagraphFlowReplySchema.parse(response.parsedResult);
  if (result.documentId !== String(nativeDocumentId)) throw new Error('FLOW_DOCUMENT_CHANGED');
  return { balanced: result.balanced, keeps: result.keeps, rolledBack: result.rolledBack };
}

// A failed fit is a measurement, never permission to publish or retry a native job.
export class MeasuredOverflow extends Error {
  readonly code = 'NATIVE_OVERSET_DETECTED';
  readonly positions: readonly number[];
  readonly trackingRestored: boolean;

  constructor(positions: readonly number[], trackingRestored: boolean) {
    super('NATIVE_OVERSET_DETECTED');
    this.positions = positions;
    this.trackingRestored = trackingRestored;
  }
}

export function requireMeasuredFit(report:NativeComposedInspectionReport,source:ComposedIdmlPreDispatchResult) {
  if (!report.recomposed || !source.issueStories?.length) return;
  const overflowing=report.stories.filter(s=>s.overset===true);
  if (!overflowing.length || overflowing.length>8) return;
  const positions:number[]=[];
  for (const story of overflowing) {
    const matches=source.issueStories.filter(a=>matchesExpectedParagraphs(story,normalizeStoryTextParagraphs(a.blocks)));
    if (matches.length!==1 || identify(report,matches[0]).id!==story.id) return;
    positions.push(matches[0].position);
  }
  if (new Set(positions).size===positions.length) throw new MeasuredOverflow(positions,false);
}
