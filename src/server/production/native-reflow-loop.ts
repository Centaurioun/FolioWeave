import type {
  NativeReflowAdjustmentRecord,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import { adjustStoryFit } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';

export interface StoryTextSnapshot {
  readonly storyId: string;
  readonly articlePosition: number;
  readonly isPoetry?: boolean;
  readonly paragraphs: readonly string[];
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
    -100 * metrics.oversetStoryIds.length -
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
  for (const source of expected) {
    const actual = observedById.get(source.storyId);
    if (!actual) return { ok: false, violationReason: `EDITORIAL_STORY_MISSING:${source.storyId}` };
    if (actual.paragraphs.length !== source.paragraphs.length) {
      return { ok: false, violationReason: `EDITORIAL_PARAGRAPH_COUNT_CHANGED:${source.storyId}` };
    }
    const mismatch = source.paragraphs.some((text, index) => actual.paragraphs[index] !== text);
    if (mismatch) {
      const code = source.isPoetry && preservePoetryWhitespace ? 'POETRY_WHITESPACE_ALTERED' : 'EDITORIAL_TEXT_ALTERED';
      return { ok: false, violationReason: `${code}:${source.storyId}` };
    }
  }
  return { ok: true };
}

async function runDefaultParagraphFlowStep(input: {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly targets: ReadonlyArray<{ readonly storyId: string; readonly position: number }>;
  readonly runner: AppleEventScriptRunner;
  readonly stepName?: string;
}): Promise<ParagraphFlowStepResult> {
  const dispatch = await input.runner({
    runDir: input.runDir,
    stepName: input.stepName ?? 'paragraph-flow',
    params: {
      operation: 'paragraph-flow',
      expectedNativeDocumentId: input.targetDocument.nativeDocumentId,
      ...(input.targetDocument.filePath !== undefined ? { expectedPath: input.targetDocument.filePath } : {}),
      targets: input.targets,
    },
    timeoutMs: 45_000,
  });
  const result = dispatch.parsedResult as Record<string, unknown>;
  return {
    documentId: String(result.documentId ?? input.targetDocument.nativeDocumentId),
    balanced: Number(result.balanced ?? 0),
    keeps: Number(result.keeps ?? 0),
    rolledBack: Boolean(result.rolledBack ?? false),
    ...(typeof result.rollbackReason === 'string' ? { rollbackReason: result.rollbackReason } : {}),
  };
}

function buildRollbackRecord(params: {
  attempt: number;
  position: number;
  strategy: NativeReflowAdjustmentRecord['strategy'];
  oversetBefore: boolean;
  oversetAfter: boolean;
  reason: string;
}): NativeReflowAdjustmentRecord {
  return {
    adjustmentId: `reflow-r${params.attempt}-${params.strategy}`,
    articlePosition: params.position,
    strategy: params.strategy,
    appliedValue: 'rolled-back',
    attempts: params.attempt,
    oversetBefore: params.oversetBefore,
    oversetAfter: params.oversetAfter,
    rolledBack: true,
    rollbackReason: params.reason.slice(0, 256),
  };
}

function needsKeepOrBalancePass(metrics: NativeLayoutQualityMetrics): boolean {
  return metrics.widowOrphanCount > 0 || metrics.keepRuleViolationCount > 0 || metrics.columnImbalanceCount > 0;
}

async function runOversetFitPass(params: {
  attempt: number;
  input: RunBoundedReflowInput;
  oversetStoryIds: readonly string[];
  targets: ReadonlyArray<{ readonly storyId: string; readonly position: number }>;
  adjustFitFn: typeof adjustStoryFit;
}): Promise<{ records: readonly NativeReflowAdjustmentRecord[]; rolledBack: boolean; rollbackReason?: string }> {
  const { attempt, input, oversetStoryIds, targets, adjustFitFn } = params;
  if (oversetStoryIds.length === 0) return { records: [], rolledBack: false };
  const oversetSet = new Set(oversetStoryIds);
  const fitTargets = targets.filter((t) => oversetSet.has(t.storyId));
  const fit = await adjustFitFn({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    targets: fitTargets.length > 0 ? fitTargets : targets,
    maxTrackingReduction: input.maxTrackingReduction ?? 10,
    maxLeadingReductionPt: input.maxLeadingReductionPt ?? 0.5,
    maxFrameHeightIncreasePt: input.maxFrameHeightIncreasePt ?? 12,
    runner: input.runner,
    stepName: `adjust-story-fit-r${attempt}`,
  });
  return {
    records: fit.adjustments,
    rolledBack: fit.rolledBack,
    ...(fit.rolledBack ? { rollbackReason: fit.rollbackReason ?? 'NATIVE_ADJUST_FIT_ROLLED_BACK' } : {}),
  };
}

async function runParagraphFlowPass(params: {
  attempt: number;
  input: RunBoundedReflowInput;
  beforeMetrics: NativeLayoutQualityMetrics;
  targets: ReadonlyArray<{ readonly storyId: string; readonly position: number }>;
  paragraphFlowFn: NonNullable<NativeReflowDriver['adjustParagraphFlowStep']>;
}): Promise<{ record?: NativeReflowAdjustmentRecord; rolledBack: boolean; rollbackReason?: string }> {
  const { attempt, input, beforeMetrics, targets, paragraphFlowFn } = params;
  if (!needsKeepOrBalancePass(beforeMetrics)) return { rolledBack: false };
  const flow = await paragraphFlowFn({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    targets,
    runner: input.runner,
    stepName: `paragraph-flow-r${attempt}`,
  });
  const hasOverset = beforeMetrics.oversetStoryIds.length > 0;
  return {
    record: {
      adjustmentId: `reflow-r${attempt}-flow`,
      articlePosition: targets[0]?.position ?? 1,
      strategy: beforeMetrics.columnImbalanceCount > 0 ? 'column-balance' : 'keep-options',
      appliedValue: `balanced=${flow.balanced},keeps=${flow.keeps}`,
      attempts: attempt,
      oversetBefore: hasOverset,
      oversetAfter: hasOverset,
      rolledBack: flow.rolledBack,
      ...(flow.rollbackReason ? { rollbackReason: flow.rollbackReason } : {}),
    },
    rolledBack: flow.rolledBack,
    ...(flow.rolledBack ? { rollbackReason: flow.rollbackReason ?? 'NATIVE_PARAGRAPH_FLOW_ROLLED_BACK' } : {}),
  };
}

async function applySingleReflowStep(params: {
  attempt: number;
  input: RunBoundedReflowInput;
  beforeMetrics: NativeLayoutQualityMetrics;
  adjustFitFn: typeof adjustStoryFit;
  paragraphFlowFn: NonNullable<NativeReflowDriver['adjustParagraphFlowStep']>;
}): Promise<{
  readonly records: readonly NativeReflowAdjustmentRecord[];
  readonly nativeRolledBack: boolean;
  readonly nativeRollbackReason?: string;
}> {
  const { attempt, input, beforeMetrics, adjustFitFn, paragraphFlowFn } = params;
  const targets = input.expectedStories.map((s) => ({ storyId: s.storyId, position: s.articlePosition }));
  const fitPass = await runOversetFitPass({ attempt, input, oversetStoryIds: beforeMetrics.oversetStoryIds, targets, adjustFitFn });
  if (fitPass.rolledBack) {
    return { records: fitPass.records, nativeRolledBack: true, nativeRollbackReason: fitPass.rollbackReason };
  }
  const flowPass = await runParagraphFlowPass({ attempt, input, beforeMetrics, targets, paragraphFlowFn });
  const records = flowPass.record ? [...fitPass.records, flowPass.record] : fitPass.records;
  return { records, nativeRolledBack: flowPass.rolledBack, ...(flowPass.rollbackReason ? { nativeRollbackReason: flowPass.rollbackReason } : {}) };
}

async function performRollbackIfNeeded(params: {
  reason: string;
  attempt: number;
  position: number;
  beforeMetrics: NativeLayoutQualityMetrics;
  afterMetrics: NativeLayoutQualityMetrics;
  checkpoint: VerifiedDerivativeCheckpoint | undefined;
  driver: NativeReflowDriver;
  adjustments: NativeReflowAdjustmentRecord[];
}): Promise<void> {
  if (params.checkpoint && params.driver.rollbackToCheckpoint) {
    await params.driver.rollbackToCheckpoint(params.checkpoint, params.reason);
  }
  params.adjustments.push(buildRollbackRecord({
    attempt: params.attempt,
    position: params.position,
    strategy: 'tracking',
    oversetBefore: params.beforeMetrics.oversetStoryIds.length > 0,
    oversetAfter: params.afterMetrics.oversetStoryIds.length > 0,
    reason: params.reason,
  }));
}

export async function runBoundedNativeReflowLoop(
  input: RunBoundedReflowInput,
): Promise<BoundedReflowOutcome> {
  const maxAttempts = Math.min(Math.max(input.maxAttempts ?? 4, 0), 20);
  const preservePoetry = input.preservePoetryWhitespace ?? true;
  const adjustFitFn = input.driver.adjustFit ?? adjustStoryFit;
  const paragraphFlowFn = input.driver.adjustParagraphFlowStep ?? runDefaultParagraphFlowStep;

  let snapshot = await input.driver.inspectSnapshot(0);
  const initialTextCheck = verifyEditorialTextPreserved(input.expectedStories, snapshot.stories, preservePoetry);
  if (!initialTextCheck.ok) throw new Error(initialTextCheck.violationReason);

  let bestMetrics = snapshot.metrics;
  let bestScore = computeCompositionQualityScore(bestMetrics);
  let lastVerified = input.initialCheckpoint;
  const adjustments: NativeReflowAdjustmentRecord[] = [];
  const defaultPosition = input.expectedStories[0]?.articlePosition ?? 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!hasTypographicDefects(bestMetrics)) break;
    const step = await applySingleReflowStep({ attempt, input, beforeMetrics: bestMetrics, adjustFitFn, paragraphFlowFn });
    adjustments.push(...step.records);

    const nextSnapshot = await input.driver.inspectSnapshot(attempt);
    const textCheck = verifyEditorialTextPreserved(input.expectedStories, nextSnapshot.stories, preservePoetry);
    const nextScore = computeCompositionQualityScore(nextSnapshot.metrics);
    const failureReason = step.nativeRolledBack
      ? (step.nativeRollbackReason ?? 'NATIVE_REFLOW_ROLLED_BACK')
      : !textCheck.ok
        ? textCheck.violationReason!
        : nextScore < bestScore
          ? `QUALITY_REGRESSED:${bestScore}->${nextScore}`
          : null;

    if (failureReason) {
      await performRollbackIfNeeded({
        reason: failureReason, attempt, position: defaultPosition,
        beforeMetrics: bestMetrics, afterMetrics: nextSnapshot.metrics,
        checkpoint: lastVerified, driver: input.driver, adjustments,
      });
      return {
        adjustments, finalMetrics: bestMetrics, finalQualityScore: bestScore,
        rolledBack: true, rollbackReason: failureReason, lastVerifiedDerivative: lastVerified,
      };
    }

    bestMetrics = nextSnapshot.metrics;
    bestScore = nextScore;
    if (input.driver.saveCheckpoint) lastVerified = await input.driver.saveCheckpoint(`verified-r${attempt}`, bestScore);
    if (step.records.length === 0) break;
  }

  return {
    adjustments, finalMetrics: bestMetrics, finalQualityScore: bestScore,
    rolledBack: false, lastVerifiedDerivative: lastVerified,
  };
}
