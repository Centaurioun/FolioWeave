import { z } from 'zod';
import type { NativeReflowAdjustmentRecord } from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import { adjustStoryFit, MAX_NATIVE_FIT_TARGETS } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';

export interface StoryTextSnapshot {
  readonly storyId: string;
  readonly articlePosition: number;
  readonly isPoetry?: boolean;
  readonly paragraphs: readonly string[];
  readonly frameIds?: readonly string[];
  readonly headingParagraphIndices?: readonly number[];
}

export interface NativeLayoutQualityMetrics {
  readonly oversetStoryIds: readonly string[];
  readonly widowOrphanCount: number;
  readonly keepRuleViolationCount: number;
  readonly columnImbalanceCount: number;
  readonly singleLineFrameCount: number;
}

export interface VerifiedDerivativeCheckpoint {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly qualityScore: number;
}

export interface ParagraphFlowStepResult {
  readonly documentId: string;
  readonly balanced: number;
  readonly keeps: number;
  readonly rolledBack: boolean;
  readonly rollbackReason?: string;
}

export interface ReflowObservationSnapshot {
  readonly pageCount?: number;
  readonly metrics: NativeLayoutQualityMetrics;
  readonly stories: readonly StoryTextSnapshot[];
}

export interface NativeReflowDriver {
  readonly adjustFit?: typeof adjustStoryFit;
  readonly adjustParagraphFlowStep?: (input: {
    readonly runDir: string;
    readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
    readonly targets: ReadonlyArray<{ readonly storyId: string; readonly position: number }>;
    readonly runner: AppleEventScriptRunner;
    readonly stepName?: string;
  }) => Promise<ParagraphFlowStepResult>;
  readonly inspectSnapshot: (round: number) => Promise<ReflowObservationSnapshot>;
  readonly saveCheckpoint?: (label: string, score: number) => Promise<VerifiedDerivativeCheckpoint>;
  readonly rollbackToCheckpoint?: (checkpoint: VerifiedDerivativeCheckpoint, reason: string) => Promise<void>;
}

export interface RunBoundedReflowInput {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly runner: AppleEventScriptRunner;
  readonly expectedStories: readonly StoryTextSnapshot[];
  readonly initialCheckpoint?: VerifiedDerivativeCheckpoint;
  readonly maxAttempts?: number;
  readonly maxTrackingReduction?: number;
  readonly maxLeadingReductionPt?: number;
  readonly maxFrameHeightIncreasePt?: number;
  readonly preservePoetryWhitespace?: boolean;
  readonly driver: NativeReflowDriver;
}

export interface BoundedReflowOutcome {
  readonly adjustments: readonly NativeReflowAdjustmentRecord[];
  readonly finalMetrics: NativeLayoutQualityMetrics;
  readonly finalQualityScore: number;
  readonly rolledBack: boolean;
  readonly rollbackReason?: string;
  readonly lastVerifiedDerivative?: VerifiedDerivativeCheckpoint;
}

export function computeCompositionQualityScore(metrics: NativeLayoutQualityMetrics): number {
  return (
    0 - 100 * metrics.oversetStoryIds.length -
    25 * metrics.widowOrphanCount -
    20 * metrics.keepRuleViolationCount -
    15 * metrics.columnImbalanceCount -
    10 * metrics.singleLineFrameCount
  );
}

export function hasTypographicDefects(metrics: NativeLayoutQualityMetrics): boolean {
  return (
    metrics.oversetStoryIds.length > 0 ||
    metrics.widowOrphanCount > 0 ||
    metrics.keepRuleViolationCount > 0 ||
    metrics.columnImbalanceCount > 0 ||
    metrics.singleLineFrameCount > 0
  );
}

export function verifyEditorialTextPreserved(
  expected: readonly StoryTextSnapshot[],
  observed: readonly StoryTextSnapshot[],
  preservePoetryWhitespace: boolean,
): { readonly ok: boolean; readonly violationReason?: string } {
  const observedById = new Map(observed.map((story) => [story.storyId, story]));
  if (observedById.size !== observed.length) return { ok: false, violationReason: 'EDITORIAL_STORY_DUPLICATE' };
  for (const source of expected) {
    const actual = observedById.get(source.storyId);
    if (!actual) return { ok: false, violationReason: `EDITORIAL_STORY_MISSING:${source.storyId}` };
    if (actual.articlePosition !== source.articlePosition) {
      return { ok: false, violationReason: `EDITORIAL_STORY_POSITION_CHANGED:${source.storyId}` };
    }
    if (actual.paragraphs.length !== source.paragraphs.length) {
      return { ok: false, violationReason: `EDITORIAL_PARAGRAPH_COUNT_CHANGED:${source.storyId}` };
    }
    if (source.paragraphs.every((text, index) => actual.paragraphs[index] === text)) continue;
    const code = editorialChangeCode(source, preservePoetryWhitespace);
    return { ok: false, violationReason: `${code}:${source.storyId}` };
  }
  return { ok: true };
}

function editorialChangeCode(source: StoryTextSnapshot, preservePoetryWhitespace: boolean) {
  return source.isPoetry && preservePoetryWhitespace ? 'POETRY_WHITESPACE_ALTERED' : 'EDITORIAL_TEXT_ALTERED';
}

const uniqueValues = (values: readonly unknown[]) => new Set(values).size === values.length;
const count = z.number().int().nonnegative();
const observationSchema = z.object({
  pageCount: z.number().int().positive().optional(),
  metrics: z.object({
    oversetStoryIds: z.array(z.string().min(1)).refine(uniqueValues),
    widowOrphanCount: count,
    keepRuleViolationCount: count,
    columnImbalanceCount: count,
    singleLineFrameCount: count,
  }),
});

const paragraphFlowReply = z.object({
  ok: z.literal(true), operation: z.literal('paragraph-flow'),
  documentId: z.string().min(1),
  balanced: count, keeps: count,
  rolledBack: z.boolean(), rollbackReason: z.string().min(1).max(256).optional(),
});

const frameScope = z.array(z.string().regex(/^[1-9][0-9]*$/)).min(1);
function headingScope(story: StoryTextSnapshot) {
  const indices = z.array(count.lt(story.paragraphs.length - 1)).refine(uniqueValues);
  const headings = indices.safeParse(story.headingParagraphIndices ?? []);
  if (!headings.success) throw new Error('NATIVE_REFLOW_HEADING_INVALID');
  return headings.data;
}

function measuredFrames(story?: StoryTextSnapshot) {
  const frames = frameScope.safeParse(story?.frameIds);
  if (!frames.success) throw new Error('NATIVE_REFLOW_FRAME_IDS_REQUIRED');
  return frames.data;
}

function paragraphFlowTargets(expected: readonly StoryTextSnapshot[], observed: readonly StoryTextSnapshot[]) {
  const byId = new Map(observed.map(story => [story.storyId, story]));
  const targets = expected.map(story => ({
    storyId: story.storyId, position: story.articlePosition, frameIds: measuredFrames(byId.get(story.storyId)),
    paragraphs: story.paragraphs.length, headings: headingScope(story),
  }));
  if (!uniqueValues(targets.flatMap(t => t.frameIds))) throw new Error('NATIVE_REFLOW_FRAME_ID_INVALID');
  if (targets.some(t => !t.paragraphs) || targets.reduce((sum, t) => sum + t.paragraphs, 0) > 20_000) {
    throw new Error('NATIVE_REFLOW_PARAGRAPH_SCOPE_INVALID');
  }
  return targets;
}

async function runDefaultParagraphFlowStep(
  input: RunBoundedReflowInput, snapshot: ReflowObservationSnapshot, stepName: string,
): Promise<ParagraphFlowStepResult> {
  const documentId = Number(input.targetDocument.nativeDocumentId);
  if (!z.number().int().positive().safeParse(documentId).success || input.targetDocument.filePath) {
    throw new Error('NATIVE_REFLOW_UNSAVED_DOCUMENT_REQUIRED');
  }
  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName,
    params: {
      operation: 'paragraph-flow',
      expectedNativeDocumentId: documentId,
      targets: paragraphFlowTargets(input.expectedStories, snapshot.stories),
    },
    timeoutMs: 45_000,
  });
  return paragraphFlowReply.parse(dispatch.parsedResult);
}

type ReflowTarget = { readonly storyId: string; readonly position: number };
interface ReflowStep {
  readonly records: readonly NativeReflowAdjustmentRecord[];
  readonly rollbackReason?: string;
}

const targetScope = z.array(z.object({
  storyId: z.string().min(1).max(256), position: z.number().int().positive(),
})).min(1).max(MAX_NATIVE_FIT_TARGETS)
  .refine(targets => uniqueValues(targets.map(t => t.storyId)))
  .refine(targets => uniqueValues(targets.map(t => t.position)));

function requireReflowTargets(stories: readonly StoryTextSnapshot[]): ReflowTarget[] {
  const result = targetScope.safeParse(stories.map(s => ({ storyId: s.storyId, position: s.articlePosition })));
  if (!result.success) throw new Error('NATIVE_REFLOW_TARGET_SCOPE_INVALID');
  return result.data;
}

function observationProblem(input: RunBoundedReflowInput, snapshot: ReflowObservationSnapshot) {
  const text = verifyEditorialTextPreserved(input.expectedStories, snapshot.stories, input.preservePoetryWhitespace ?? true);
  if (!text.ok) return text.violationReason;
  if (!observationSchema.safeParse(snapshot).success) return 'NATIVE_REFLOW_MEASUREMENT_INVALID';
  const scope = new Set(input.expectedStories.map(s => s.storyId));
  if (snapshot.metrics.oversetStoryIds.some(id => !scope.has(id))) return 'NATIVE_REFLOW_OVERSET_SCOPE_INVALID';
}

async function runOversetFitPass(
  input: RunBoundedReflowInput, attempt: number, targets: readonly ReflowTarget[], overset: readonly string[],
): Promise<ReflowStep> {
  const adjustFit = input.driver.adjustFit ?? adjustStoryFit;
  const fit = await adjustFit({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    targets: targets.filter(t => overset.includes(t.storyId)),
    maxTrackingReduction: input.maxTrackingReduction ?? 10,
    maxLeadingReductionPt: input.maxLeadingReductionPt ?? 0.5,
    maxFrameHeightIncreasePt: input.maxFrameHeightIncreasePt ?? 12,
    runner: input.runner,
    stepName: `adjust-story-fit-r${attempt}`,
  });
  if (fit.documentId !== String(input.targetDocument.nativeDocumentId)) throw new Error('ADJUST_STORY_FIT_DOCUMENT_MISMATCH');
  return {
    records: fit.adjustments,
    ...(fit.rolledBack ? { rollbackReason: fit.rollbackReason ?? 'NATIVE_ADJUST_FIT_ROLLED_BACK' } : {}),
  };
}

async function runParagraphFlowPass(
  input: RunBoundedReflowInput, attempt: number, targets: readonly ReflowTarget[], before: ReflowObservationSnapshot,
): Promise<ReflowStep> {
  const stepName = `paragraph-flow-r${attempt}`;
  const flow = input.driver.adjustParagraphFlowStep
    ? await input.driver.adjustParagraphFlowStep({
        runDir: input.runDir, targetDocument: input.targetDocument, targets, runner: input.runner, stepName,
      })
    : await runDefaultParagraphFlowStep(input, before, stepName);
  if (flow.documentId !== String(input.targetDocument.nativeDocumentId)) throw new Error('FLOW_DOCUMENT_CHANGED');
  if (flow.rolledBack) return { records: [], rollbackReason: flow.rollbackReason ?? 'NATIVE_PARAGRAPH_FLOW_ROLLED_BACK' };
  if (!flow.balanced && !flow.keeps) return { records: [] };
  return {
    records: [{
      adjustmentId: `reflow-r${attempt}-flow`,
      articlePosition: targets[0]!.position,
      strategy: flow.balanced > 0 ? 'column-balance' : 'keep-options',
      appliedValue: `balanced=${flow.balanced},keeps=${flow.keeps}`,
      attempts: attempt,
      oversetBefore: false,
      oversetAfter: false,
      rolledBack: false,
    }],
  };
}

function runCorrection(
  input: RunBoundedReflowInput, attempt: number, targets: readonly ReflowTarget[], snapshot: ReflowObservationSnapshot,
) {
  const overset = snapshot.metrics.oversetStoryIds;
  return overset.length
    ? runOversetFitPass(input, attempt, targets, overset)
    : runParagraphFlowPass(input, attempt, targets, snapshot);
}

function regressionReason(
  input: RunBoundedReflowInput, before: ReflowObservationSnapshot, after: ReflowObservationSnapshot,
) {
  const invalid = observationProblem(input, after);
  if (invalid) return invalid;
  if (before.pageCount !== undefined && before.pageCount !== after.pageCount) return 'NATIVE_REFLOW_PAGE_COUNT_CHANGED';
  const previous = computeCompositionQualityScore(before.metrics);
  const current = computeCompositionQualityScore(after.metrics);
  if (current < previous) return `QUALITY_REGRESSED:${previous}->${current}`;
  // A lower widow count cannot compensate for a newly overset story. A fit
  // operation must finish within its own limits, never stack another reduction.
  if (after.metrics.oversetStoryIds.length) return 'NATIVE_REFLOW_OVERSET_UNRESOLVED';
}

interface VerifiedRound {
  readonly checkpoint?: VerifiedDerivativeCheckpoint;
  readonly snapshot: ReflowObservationSnapshot;
  readonly recordCount: number;
}

async function rollbackRound(
  input: RunBoundedReflowInput, reason: string, verified: VerifiedRound, records: readonly NativeReflowAdjustmentRecord[],
): Promise<BoundedReflowOutcome> {
  if (!verified.checkpoint) throw new Error(`NATIVE_REFLOW_CHECKPOINT_REQUIRED:${reason}`);
  await input.driver.rollbackToCheckpoint?.(verified.checkpoint, reason);
  const finalMetrics = verified.snapshot.metrics;
  return {
    adjustments: records.map((record, index) => index < verified.recordCount
      ? record
      : { ...record, rolledBack: true, rollbackReason: reason.slice(0, 256) }),
    finalMetrics,
    finalQualityScore: computeCompositionQualityScore(finalMetrics),
    rolledBack: true, rollbackReason: reason, lastVerifiedDerivative: verified.checkpoint,
  };
}

export async function runBoundedNativeReflowLoop(
  input: RunBoundedReflowInput,
): Promise<BoundedReflowOutcome> {
  const maxAttempts = Math.min(Math.max(input.maxAttempts ?? 4, 0), 20);
  const targets = requireReflowTargets(input.expectedStories);
  let snapshot = await input.driver.inspectSnapshot(0);
  const invalid = observationProblem(input, snapshot);
  if (invalid) throw new Error(invalid);

  let verified: VerifiedRound = { checkpoint: input.initialCheckpoint, snapshot, recordCount: 0 };
  const adjustments: NativeReflowAdjustmentRecord[] = [];
  for (let attempt = 1; attempt <= maxAttempts && hasTypographicDefects(snapshot.metrics); attempt++) {
    // Inspect immediately after each native mutation, before changing another
    // property. A timed-out dispatch propagates without a retry or second write.
    const step = await runCorrection(input, attempt, targets, snapshot);
    adjustments.push(...step.records);
    const next = await input.driver.inspectSnapshot(attempt);
    const reason = step.rollbackReason ?? regressionReason(input, snapshot, next);
    if (reason) return rollbackRound(input, reason, verified, adjustments);

    const score = computeCompositionQualityScore(next.metrics);
    const improved = score > computeCompositionQualityScore(snapshot.metrics);
    snapshot = next;
    if (step.records.length === 0 || !improved) break;
    if (input.driver.saveCheckpoint) {
      const checkpoint = await input.driver.saveCheckpoint(`verified-r${attempt}`, score);
      verified = { checkpoint, snapshot, recordCount: adjustments.length };
    }
  }

  return {
    adjustments, finalMetrics: snapshot.metrics, finalQualityScore: computeCompositionQualityScore(snapshot.metrics),
    rolledBack: false, lastVerifiedDerivative: verified.checkpoint,
  };
}
