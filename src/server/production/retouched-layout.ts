import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { LayoutSelection, ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { inspectIdmlArchiveSession } from '../../../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../../../packages/idml-core/src/composer/index.ts';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from '../../../packages/native-bridge/src/appleevent-runner.ts';
import { safeCleanupDerivativeFiles, safeCloseTargetDocument } from '../../../packages/native-bridge/src/cleanup.ts';
import type { InddDerivativeReceipt } from '../../../packages/native-bridge/src/indd-derivative-service.ts';
import { placeOrInspectImages, type NativeImages } from '../../../packages/native-bridge/src/issue-images.ts';
import {
  NativeComposedInspectionReportSchema,
  type NativeComposedInspectionReport,
} from '../../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import {
  adjustStoryFit,
  applySelectiveStoryRevision,
  saveAndVerifyReopenInddDerivative,
  updateTocAndFolios,
} from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { analyzeStoryFlows } from '../../../packages/story-flow/src/graph.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { compileArticleForComposition, type CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import {
  assertThreeWayRemeasurementClean,
  buildThreeWaySourceBlocks,
  evaluateThreeWayRemeasurement,
  extractRetouchedParagraphsFromNativeStory,
  reconcileThreeWayStoryRevision,
  type NativeThreeWayRemeasurementSummary,
  type ThreeWayRevisionReconciliationReport,
} from '../editorial-reconciliation.ts';
import { revisionStructure } from '../neon106/word-transfer-xml.ts';
import type { ProjectRepository } from '../repository.ts';
import { eligibleStories, sourceForPlan, storyRef } from '../agent-layout.ts';
import { reviewWordTransfer } from '../word-template-transfer.ts';
import { issue, IssueError } from './issue.ts';
import {
  decodeSafeStoryXml,
  hasUnsupportedParagraphFeatures,
  packageAndVerifyRetouchedCopy,
  patchStoryParagraphs,
  sha256Hex,
  throwRevisionConflict,
  validateChangeArticles,
  validateDistinctRetouchedSource,
  type RetouchEditRecord,
  type RetouchPreservedRecord,
} from './neon106/retouched-layout-helpers.ts';
import {
  alignStory,
  computeThreeWayEditorialMerge,
  needsAlignment,
  type ThreeWayConflictPolicy,
  type ThreeWayMergeResult,
  type ThreeWayResolutionDecision,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
  type ThreeWayStructuralPolicy,
} from './revision-alignment.ts';

export const RetouchSelection = LayoutSelection.extend({ approvedDigest: ProposalHash.optional() });

type CompiledIrBlock = CompiledArticleArtifact['compilation']['ir']['blocks'][number];
type ParagraphIrBlock = Extract<CompiledIrBlock, { kind: 'paragraph' }>;
type RevisionSource = Pick<ReturnType<typeof sourceForPlan>, 'article' | 'bytes'>;
type IdmlSession = Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
type EligibleMap = ReturnType<typeof eligibleStories>;
type FlowList = ReturnType<typeof analyzeStoryFlows>;
type IssuePlan = ReturnType<typeof issue>;
type StoryParagraphs = ReturnType<typeof extractStoryParagraphsFromXml>;

const PRESENTATION_CONSTRUCT_RE =
  /^(?:paragraph-property:|run-property:|character-style:|character-style-not-representable-in-native-placement:)/;
const BOOKMARK_OR_BREAK_RE =
  /^(?:rendered-page-break-hint|unhandled-word-element:w:(?:bookmarkStart|bookmarkEnd|proofErr))$/;

function isParagraphBlock(block: CompiledIrBlock | undefined): block is ParagraphIrBlock {
  return block?.kind === 'paragraph';
}

async function reviewRevisionSource(source: RevisionSource, compiled: CompiledArticleArtifact) {
  if (compiled.coverage.requiresReview) throw new Error('WORD_STRUCTURE');
  await reviewWordTransfer(source.article, source.bytes, compiled.compilation, compiled.lossReportDigest, null, true);
  return revisionStructure(source.bytes);
}

function toParagraphBlocks(compiled: CompiledArticleArtifact, position: number): ParagraphIrBlock[] {
  return compiled.compilation.ir.blocks.map((block, i) => {
    if (!isParagraphBlock(block) || block.sourcePart !== 'word/document.xml') {
      throwRevisionConflict(position, i + 1);
    }
    return block;
  });
}

function stripReviewedPresentationConstructs(block: ParagraphIrBlock): ParagraphIrBlock {
  return {
    ...block,
    unsupportedConstructs: block.unsupportedConstructs.filter(
      (code) => !PRESENTATION_CONSTRUCT_RE.test(code) && !BOOKMARK_OR_BREAK_RE.test(code),
    ),
  };
}

export async function revisionParagraphs(
  original: RevisionSource,
  next: RevisionSource,
  before: CompiledArticleArtifact,
  after: CompiledArticleArtifact,
  position: number,
) {
  const left = toParagraphBlocks(before, position);
  const right = toParagraphBlocks(after, position);
  if (![...left, ...right].some(hasUnsupportedParagraphFeatures)) return [left, right] as const;
  if (needsAlignment(left, right)) throwRevisionConflict(position, 0);
  try {
    if ((await reviewRevisionSource(original, before)) !== (await reviewRevisionSource(next, after))) {
      throwRevisionConflict(position, 0);
    }
  } catch {
    throwRevisionConflict(position, 0);
  }
  const pair = [left.map(stripReviewedPresentationConstructs), right.map(stripReviewedPresentationConstructs)] as const;
  if (pair.some((rows) => rows.some(hasUnsupportedParagraphFeatures))) throwRevisionConflict(position, 0);
  return pair;
}

function hasSingleVerifiedFlow(params: {
  session: IdmlSession;
  flows: FlowList;
  storyId: string;
  filePath: string;
  patched: Map<string, Buffer>;
}): boolean {
  const { session, flows, storyId, filePath, patched } = params;
  if (session.storiesById.get(storyId)?.length !== 1 || patched.has(filePath)) return false;
  return flows.some(
    (f) => f.storyId === storyId && f.status === 'verified-structural-chain' && f.orderedFrameIds.length > 0,
  );
}

function resolveTargetStoryXml(ctx: {
  session: IdmlSession;
  eligible: EligibleMap;
  flows: FlowList;
  patched: Map<string, Buffer>;
  targetStoryId: string;
  position: number;
}): { filePath: string; xml: string } {
  const { session, eligible, flows, patched, targetStoryId, position } = ctx;
  const story = eligible.get(storyRef(session.report, targetStoryId))?.story;
  if (!story || !hasSingleVerifiedFlow({ session, flows, storyId: story.storyId, filePath: story.filePath, patched })) {
    throwRevisionConflict(position, 0);
  }
  const entry = session.entries.get(story.filePath);
  if (!entry) throwRevisionConflict(position, 0);
  return { filePath: story.filePath, xml: decodeSafeStoryXml(entry.buffer, position) };
}

function paragraphMatchesExpected(
  actual: StoryParagraphs[number],
  expectedText: string,
  expectedMeta: StoryParagraphs[number],
): boolean {
  return (
    actual.text === expectedText &&
    actual.paragraphStyleId === expectedMeta.paragraphStyleId &&
    actual.characterStyleId === expectedMeta.characterStyleId
  );
}

function verifyPatchedParagraphs(
  xml: string,
  current: StoryParagraphs,
  expected: string[],
  position: number,
): void {
  const actual = extractStoryParagraphsFromXml(xml);
  if (actual.length !== current.length) throwRevisionConflict(position, 0);
  for (let i = 0; i < actual.length; i++) {
    if (!paragraphMatchesExpected(actual[i], expected[i], current[i])) throwRevisionConflict(position, 0);
  }
}

async function compileValidatedChangePair(params: {
  repo: ProjectRepository;
  projectId: string;
  oldArticleId: string;
  revisedArticleId: string;
  change: NonNullable<IssuePlan['derivedFrom']>['changes'][number];
}) {
  const { repo, projectId, oldArticleId, revisedArticleId, change } = params;
  const original = sourceForPlan(repo, projectId, oldArticleId);
  const next = sourceForPlan(repo, projectId, revisedArticleId);
  if (original.file.sha256 !== change.originalSha256 || next.file.sha256 !== change.replacementSha256) {
    throwRevisionConflict(change.position, 0);
  }
  const before = await compileArticleForComposition({ article: original.article, sourceDocxBytes: original.bytes });
  const after = await compileArticleForComposition({ article: next.article, sourceDocxBytes: next.bytes });
  if (before.coverage.requiresReview || after.coverage.requiresReview) throwRevisionConflict(change.position, 0);
  return { original, next, before, after };
}

function resolveExpectedParagraphArrays(
  result: { expected: StoryParagraphs | string[] },
  current: StoryParagraphs,
): { expectedMeta: StoryParagraphs; expectedTexts: string[] } {
  const isObjectRows = Array.isArray(result.expected) && typeof result.expected[0] === 'object';
  const expectedMeta = isObjectRows ? (result.expected as StoryParagraphs) : current;
  const expectedTexts = expectedMeta.map((p, idx) =>
    typeof result.expected[idx] === 'string' ? (result.expected[idx] as string) : p.text,
  );
  return { expectedMeta, expectedTexts };
}

async function applySingleChangeToStory(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  base: IssuePlan;
  session: IdmlSession;
  eligible: EligibleMap;
  flows: FlowList;
  patched: Map<string, Buffer>;
  change: NonNullable<IssuePlan['derivedFrom']>['changes'][number];
  localReview: boolean;
  edits: RetouchEditRecord[];
  preserved: RetouchPreservedRecord[];
  reviewBytes: number;
}): Promise<number> {
  const { repo, plan, base, session, eligible, flows, patched, change, localReview, edits, preserved } = ctx;
  const position = change.position;
  const { oldArticle, revisedArticle } = validateChangeArticles(base, plan, position);
  const { filePath, xml } = resolveTargetStoryXml({
    session,
    eligible,
    flows,
    patched,
    targetStoryId: oldArticle.targetStoryId!,
    position,
  });
  const compiled = await compileValidatedChangePair({
    repo,
    projectId: plan.projectId,
    oldArticleId: oldArticle.articleId,
    revisedArticleId: revisedArticle.articleId,
    change,
  });
  const current = extractStoryParagraphsFromXml(xml);
  const spans = [...xml.matchAll(/<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g)];
  if (compiled.before.compilation.ir.blocks.length !== current.length || spans.length !== current.length) {
    throwRevisionConflict(position, 0);
  }
  const [beforeBlocks, afterBlocks] = await revisionParagraphs(
    compiled.original,
    compiled.next,
    compiled.before,
    compiled.after,
    position,
  );
  const result = needsAlignment(beforeBlocks, afterBlocks)
    ? alignStory({ before: beforeBlocks, after: afterBlocks, current, spans, xml, position, localReview, edits, preserved, reviewBytes: ctx.reviewBytes })
    : patchStoryParagraphs({ xml, beforeBlocks, afterBlocks, current, spans, position, localReview, edits, preserved, reviewBytes: ctx.reviewBytes });
  const { expectedMeta, expectedTexts } = resolveExpectedParagraphArrays(result, current);
  verifyPatchedParagraphs(result.xml, expectedMeta, expectedTexts, position);
  patched.set(filePath, Buffer.from(result.xml));
  return result.reviewBytes;
}

async function applyAllIdmlChanges(params: {
  repo: ProjectRepository;
  plan: IssuePlan;
  base: IssuePlan;
  session: IdmlSession;
  changes: NonNullable<IssuePlan['derivedFrom']>['changes'];
  localReview: boolean;
}) {
  const { repo, plan, base, session, changes, localReview } = params;
  const eligible = eligibleStories(session.report);
  const flows = analyzeStoryFlows(session.report);
  const patched = new Map<string, Buffer>();
  const edits: RetouchEditRecord[] = [];
  const preserved: RetouchPreservedRecord[] = [];
  let reviewBytes = 0;
  for (const change of changes) {
    reviewBytes = await applySingleChangeToStory({
      repo,
      plan,
      base,
      session,
      eligible,
      flows,
      patched,
      change,
      localReview,
      edits,
      preserved,
      reviewBytes,
    });
  }
  return { patched, edits, preserved };
}

async function loadValidatedRetouchSession(repo: ProjectRepository, input: z.infer<typeof RetouchSelection>) {
  const plan = issue(repo, input);
  const origin = plan.derivedFrom;
  if (origin?.purpose !== 'manuscript-revision' || !origin.changes.length) throw new IssueError('REVISION_REQUIRED');
  const { base, file, bytes } = validateDistinctRetouchedSource({
    repo,
    plan,
    origin,
    layoutFileId: input.layoutFileId,
    layoutSha256: input.layoutSha256,
  });
  const session = await inspectIdmlArchiveSession(bytes, { fileId: file.fileId, fileName: 'returned.idml' });
  const readable = session.report.status === 'parsed' && session.sha256 === file.sha256;
  if (!readable || !session.entries.has('mimetype')) {
    throw new IssueError('RETURNED_IDML_UNREADABLE');
  }
  return { plan, base, file, session, changes: origin.changes };
}

export async function retouchedLayout(
  repo: ProjectRepository,
  input: z.infer<typeof RetouchSelection>,
  localReview = false,
) {
  const { plan, base, file, session, changes } = await loadValidatedRetouchSession(repo, input);
  const { patched, edits, preserved } = await applyAllIdmlChanges({
    repo,
    plan,
    base,
    session,
    changes,
    localReview,
  });
  if (!edits.length) throw new IssueError('NO_TEXT_EDITS');

  const digest = fingerprint([
    plan,
    base,
    file.sha256,
    edits.map(({ position, paragraph, before, after }) => [position, paragraph, before, after]),
    preserved,
    [...patched.values()].map(sha256Hex),
  ]);
  if (!input.approvedDigest) {
    return {
      kind: 'preview' as const,
      digest,
      edits: edits.reverse(),
      preserved,
      nativeLayoutVerified: false,
      overset: 'not-measured',
      sourceUnchanged: true,
    };
  }
  if (input.approvedDigest !== digest) throw new IssueError('RESTART_REVISION_PREVIEW');
  return packageAndVerifyRetouchedCopy({ repo, session, patched, plan, base });
}

// ---------------------------------------------------------------------------
// Native 3-Way Selective Story Revision, Re-Measurement & Rollback (P38 / V12)
// ---------------------------------------------------------------------------

export interface NativeThreeWayStoryInput {
  readonly articleId: string;
  readonly targetStoryId: string;
  readonly original: CompiledArticleArtifact | readonly ThreeWaySourceBlock[];
  readonly revised: CompiledArticleArtifact | readonly ThreeWaySourceBlock[];
  readonly baseline?: readonly ThreeWayRetouchedParagraph[];
  readonly expectedParagraphStyleIds?: Readonly<Record<string, string | null | undefined>>;
  readonly expectedStyleNames?: Readonly<Record<string, string | null | undefined>>;
  readonly resolutions?: Readonly<Record<string, ThreeWayResolutionDecision>>;
  readonly preserveLayoutStyleOnWordEdit?: boolean;
}

export interface PlannedNativeStoryMerge {
  readonly articleId: string;
  readonly targetStoryId: string;
  readonly baselineParagraphs: ThreeWayRetouchedParagraph[];
  readonly merge: ThreeWayMergeResult;
}

export interface NativeThreeWayEditorCandidate {
  readonly storyPlans: readonly PlannedNativeStoryMerge[];
  readonly reconciliations: readonly ThreeWayRevisionReconciliationReport[];
  readonly reMeasurement: NativeThreeWayRemeasurementSummary;
  readonly baselineReport: NativeComposedInspectionReport;
  readonly afterReport: NativeComposedInspectionReport;
  readonly fitResult?: Awaited<ReturnType<typeof adjustStoryFit>>;
  readonly tocResult?: Awaited<ReturnType<typeof updateTocAndFolios>>;
}

export interface ApplyNativeThreeWayRevisionInput {
  readonly runDir: string;
  readonly sourceInddPath: string;
  readonly destinationInddPath: string;
  readonly runner: AppleEventScriptRunner;
  readonly stories: readonly NativeThreeWayStoryInput[];
  readonly conflictPolicy?: ThreeWayConflictPolicy;
  readonly structuralPolicy?: ThreeWayStructuralPolicy;
  readonly allowBoundedFit?: boolean;
  readonly maxTrackingReduction?: number;
  readonly maxLeadingReductionPt?: number;
  readonly maxFrameHeightIncreasePt?: number;
  readonly stagedImages?: NativeImages;
  readonly minimumImagePpi?: number;
  readonly updateToc?: boolean;
  readonly tocStyleName?: string;
  readonly tocStoryId?: string;
  readonly expectedTocEntries?: ReadonlyArray<{
    readonly label: string;
    readonly expectedPage?: string;
    readonly pageIndex?: number;
  }>;
  readonly failOnOversetRegression?: boolean;
  readonly failOnMissingLinksRegression?: boolean;
  readonly failOnGeometryDrift?: boolean;
  readonly failOnBlankUnexpectedPages?: boolean;
  readonly priorVerifiedDerivative?: { readonly filePath: string; readonly sha256: string };
  readonly editorDecision?: 'approve' | 'reject';
  readonly confirmRevision?: (
    candidate: NativeThreeWayEditorCandidate,
  ) => Promise<{ readonly approved: boolean; readonly reason?: string }> | { readonly approved: boolean; readonly reason?: string };
  readonly verifyReopen?: boolean;
  readonly timeoutMs?: number;
}

export interface NativeThreeWayRevisionReceipt {
  readonly status: 'applied' | 'held-for-review' | 'no-op' | 'rolled-back';
  readonly applied: boolean;
  readonly rolledBack: boolean;
  readonly rollbackReason?: string;
  readonly rolledBackTo?: { readonly filePath: string; readonly sha256: string };
  readonly sourceInddSha256: string;
  readonly sourceUnchanged: boolean;
  readonly storyPlans: PlannedNativeStoryMerge[];
  readonly reconciliations: ThreeWayRevisionReconciliationReport[];
  readonly reMeasurement?: NativeThreeWayRemeasurementSummary;
  readonly baselineReport: NativeComposedInspectionReport;
  readonly afterReport?: NativeComposedInspectionReport;
  readonly fitResult?: Awaited<ReturnType<typeof adjustStoryFit>>;
  readonly tocResult?: Awaited<ReturnType<typeof updateTocAndFolios>>;
  readonly derivativeReceipt?: InddDerivativeReceipt;
}

function resolveSourceBlockArray(
  source: CompiledArticleArtifact | readonly ThreeWaySourceBlock[],
): readonly ThreeWaySourceBlock[] {
  return Array.isArray(source) ? source : buildThreeWaySourceBlocks(source as CompiledArticleArtifact);
}

function isStoryBlockedForRevision(
  merge: ThreeWayMergeResult,
  conflictPolicy: ThreeWayConflictPolicy,
  structuralPolicy: ThreeWayStructuralPolicy,
): boolean {
  if (conflictPolicy === 'hold-all-on-conflict' && merge.heldConflicts.length > 0) return true;
  if (structuralPolicy === 'hold-all-on-structural' && merge.structuralChanges.length > 0) return true;
  return merge.blocks.some((b) => b.classification === 'word-only-edit' && b.requiresHumanResolution);
}

function requireActiveNativeStory(report: NativeComposedInspectionReport, targetStoryId: string) {
  const story = report.stories.find((s) => s.id === targetStoryId);
  if (!story) throw new Error(`NATIVE_TARGET_STORY_NOT_ACTIVE:${targetStoryId}`);
  if (story.context !== 'document-active' || story.containerFrameIds.length === 0) {
    throw new Error(`NATIVE_TARGET_STORY_NOT_ACTIVE:${targetStoryId}`);
  }
  return story;
}

export function planNativeThreeWayRevision(params: {
  readonly report: NativeComposedInspectionReport;
  readonly stories: readonly NativeThreeWayStoryInput[];
  readonly conflictPolicy?: ThreeWayConflictPolicy;
  readonly structuralPolicy?: ThreeWayStructuralPolicy;
}): {
  readonly storyPlans: PlannedNativeStoryMerge[];
  readonly blocked: boolean;
  readonly totalSelectiveEdits: number;
} {
  const conflictPolicy = params.conflictPolicy ?? 'hold-all-on-conflict';
  const structuralPolicy = params.structuralPolicy ?? 'hold-all-on-structural';
  const storyPlans: PlannedNativeStoryMerge[] = [];
  let blocked = false;
  let totalSelectiveEdits = 0;

  for (const spec of params.stories) {
    const story = requireActiveNativeStory(params.report, spec.targetStoryId);
    const baselineParagraphs = extractRetouchedParagraphsFromNativeStory(story);
    const merge = computeThreeWayEditorialMerge({
      original: resolveSourceBlockArray(spec.original),
      revised: resolveSourceBlockArray(spec.revised),
      retouched: baselineParagraphs,
      baseline: spec.baseline,
      expectedParagraphStyleIds: spec.expectedParagraphStyleIds,
      expectedStyleNames: spec.expectedStyleNames,
      resolutions: spec.resolutions,
      conflictPolicy,
      structuralPolicy,
      includeExcerpts: true,
      preserveLayoutStyleOnWordEdit: spec.preserveLayoutStyleOnWordEdit ?? true,
    });
    if (isStoryBlockedForRevision(merge, conflictPolicy, structuralPolicy)) blocked = true;
    totalSelectiveEdits += merge.selectiveEdits.length;
    storyPlans.push({ articleId: spec.articleId, targetStoryId: spec.targetStoryId, baselineParagraphs, merge });
  }
  return { storyPlans, blocked, totalSelectiveEdits };
}

async function inspectNativeDocument(params: {
  runDir: string;
  runner: AppleEventScriptRunner;
  nativeDocumentId: number;
  filePath: string;
  stepName: string;
  timeoutMs: number;
}): Promise<NativeComposedInspectionReport> {
  const dispatch = await params.runner({
    runDir: params.runDir,
    stepName: params.stepName,
    params: {
      operation: 'inspect-composed-document',
      expectedNativeDocumentId: params.nativeDocumentId,
      expectedPath: params.filePath,
      allowUnsaved: false,
      includeStoryContents: true,
    },
    timeoutMs: params.timeoutMs,
  });
  return NativeComposedInspectionReportSchema.parse(dispatch.parsedResult);
}

async function openWorkingIndd(params: {
  runDir: string;
  workingPath: string;
  runner: AppleEventScriptRunner;
  timeoutMs: number;
}): Promise<number> {
  const openDispatch = await params.runner({
    runDir: params.runDir,
    stepName: 'm6-open-working-indd',
    params: {
      operation: 'open-target-document',
      filePath: params.workingPath,
      allowedFolder: params.runDir,
      allowUnsaved: false,
    },
    timeoutMs: params.timeoutMs,
  });
  const docId = Number(openDispatch.parsedResult?.documentId);
  if (!openDispatch.parsedResult?.ok) throw new Error('M6_OPEN_WORKING_INDD_FAILED');
  if (!Number.isSafeInteger(docId) || docId <= 0) throw new Error('M6_OPEN_WORKING_INDD_FAILED');
  return docId;
}

async function assertProtectedFilesUnchanged(
  protectedFiles: ReadonlyArray<{ readonly filePath: string; readonly sha256: string; readonly label: string }>,
): Promise<void> {
  for (const item of protectedFiles) {
    const after = await verifyAndHashRegularFile(item.filePath);
    if (after.sha256 !== item.sha256) {
      throw new Error(`${item.label}_MUTATED:${item.sha256}:${after.sha256}`);
    }
  }
}

function hasExactParagraphIndices(expected: ReadonlySet<number>, actual: readonly number[]): boolean {
  if (actual.length !== expected.size) return false;
  const actualSet = new Set(actual);
  if (actualSet.size !== expected.size) return false;
  return [...expected].every((idx) => actualSet.has(idx));
}

function assertSelectiveRevisionReplyMatches(
  sp: PlannedNativeStoryMerge,
  reply: Awaited<ReturnType<typeof applySelectiveStoryRevision>>,
): void {
  if (reply.paragraphCountAfter !== sp.merge.expectedParagraphCount) {
    throw new Error(`M6_PARAGRAPH_COUNT_MISMATCH:${sp.targetStoryId}`);
  }
  const expectedIndices = new Set(sp.merge.selectiveEdits.map((e) => e.paragraphIndex));
  const preservedExpected = sp.merge.expectedParagraphCount - expectedIndices.size;
  if (!hasExactParagraphIndices(expectedIndices, reply.updatedParagraphIndices) || reply.preservedParagraphCount !== preservedExpected) {
    throw new Error(`M6_SELECTIVE_REVISION_SCOPE_MISMATCH:${sp.targetStoryId}`);
  }
}

async function applySelectiveEditsAndCollectOverset(params: {
  input: ApplyNativeThreeWayRevisionInput;
  workingPath: string;
  nativeDocumentId: number;
  storyPlans: readonly PlannedNativeStoryMerge[];
  timeoutMs: number;
}): Promise<{ oversetTargets: Array<{ storyId: string; position: number }>; appliedByStory: Map<string, Set<number>> }> {
  const { input, workingPath, nativeDocumentId, storyPlans, timeoutMs } = params;
  const oversetTargets: Array<{ storyId: string; position: number }> = [];
  const appliedByStory = new Map<string, Set<number>>();

  for (let i = 0; i < storyPlans.length; i++) {
    const sp = storyPlans[i]!;
    if (!sp.merge.selectiveEdits.length) continue;
    const reply = await applySelectiveStoryRevision({
      runDir: input.runDir,
      targetDocument: { nativeDocumentId, filePath: workingPath },
      allowUnsaved: false,
      targetStoryId: sp.targetStoryId,
      expectedParagraphCount: sp.merge.expectedParagraphCount,
      edits: sp.merge.selectiveEdits.map((e) => ({
        paragraphIndex: e.paragraphIndex,
        expectedCurrentText: e.expectedCurrentText,
        replacementText: e.replacementText,
        ...(e.styleName ? { styleName: e.styleName } : {}),
      })),
      runner: input.runner,
      timeoutMs,
      stepName: `m6-selective-rev-${i + 1}`,
    });
    assertSelectiveRevisionReplyMatches(sp, reply);
    appliedByStory.set(sp.targetStoryId, new Set(reply.updatedParagraphIndices));
    if (reply.overflows) oversetTargets.push({ storyId: sp.targetStoryId, position: i + 1 });
  }
  return { oversetTargets, appliedByStory };
}

function reconcileStoriesAfterRevision(params: {
  storyPlans: readonly PlannedNativeStoryMerge[];
  appliedByStory: ReadonlyMap<string, ReadonlySet<number>>;
  fitAdjustedStoryIds: ReadonlySet<string>;
  afterReport: NativeComposedInspectionReport;
}): ThreeWayRevisionReconciliationReport[] {
  return params.storyPlans.map((sp) => {
    const afterStory = params.afterReport.stories.find((s) => s.id === sp.targetStoryId);
    if (!afterStory) throw new Error(`M6_STORY_MISSING_AFTER_REVISION:${sp.targetStoryId}`);
    const report = reconcileThreeWayStoryRevision({
      targetStoryId: sp.targetStoryId,
      merge: sp.merge,
      beforeParagraphs: sp.baselineParagraphs,
      afterParagraphs: extractRetouchedParagraphsFromNativeStory(afterStory),
      appliedParagraphIndices: params.appliedByStory.get(sp.targetStoryId) ?? new Set(),
      allowBoundedFitAdjustments: params.fitAdjustedStoryIds.has(sp.targetStoryId),
    });
    if (!report.ok) throw new Error(`M6_RECONCILIATION_FAILED:${report.violations[0]?.code ?? 'unknown'}`);
    return report;
  });
}

async function cleanupWorkingSession(params: {
  runDir: string;
  runner: AppleEventScriptRunner;
  nativeDocumentId: number;
  workingPath: string;
  filesToClean: readonly string[];
  protectedPaths: readonly string[];
  timeoutMs: number;
}): Promise<void> {
  await safeCloseTargetDocument({
    runDir: params.runDir,
    runner: params.runner,
    expectedNativeDocumentId: params.nativeDocumentId,
    expectedPath: params.workingPath,
    allowUnsaved: true,
    stepName: 'm6-close-working-indd',
    timeoutMs: params.timeoutMs,
  }).catch(() => undefined);
  await safeCleanupDerivativeFiles(params.runDir, params.filesToClean, params.protectedPaths).catch(
    () => undefined,
  );
}

async function runRemeasurementChecks(params: {
  input: ApplyNativeThreeWayRevisionInput;
  workingPath: string;
  nativeDocumentId: number;
  oversetTargets: Array<{ storyId: string; position: number }>;
  timeoutMs: number;
}) {
  const { input, workingPath, nativeDocumentId, oversetTargets, timeoutMs } = params;
  const targetDocument = { nativeDocumentId, filePath: workingPath };
  let fitResult: Awaited<ReturnType<typeof adjustStoryFit>> | undefined;
  const fitAdjustedStoryIds = new Set<string>();
  if (input.allowBoundedFit && oversetTargets.length > 0) {
    fitResult = await adjustStoryFit({
      runDir: input.runDir,
      targetDocument,
      targets: oversetTargets,
      maxTrackingReduction: input.maxTrackingReduction,
      maxLeadingReductionPt: input.maxLeadingReductionPt,
      maxFrameHeightIncreasePt: input.maxFrameHeightIncreasePt,
      runner: input.runner,
      timeoutMs,
      stepName: 'm6-adjust-story-fit',
    });
    if (fitResult.rolledBack && (input.failOnOversetRegression ?? true)) {
      throw new Error(`M6_FIT_ROLLED_BACK:${fitResult.rollbackReason ?? 'overset-unresolved'}`);
    }
    if (!fitResult.rolledBack) oversetTargets.forEach((t) => fitAdjustedStoryIds.add(t.storyId));
  }
  const inspectedImageFrames = input.stagedImages
    ? await placeOrInspectImages(input.runner, input.runDir, targetDocument, input.stagedImages)
    : undefined;
  const tocResult = input.updateToc
    ? await updateTocAndFolios({
        runDir: input.runDir,
        targetDocument,
        allowUnsaved: false,
        tocStyleName: input.tocStyleName,
        tocStoryId: input.tocStoryId,
        expectedEntries: input.expectedTocEntries,
        runner: input.runner,
        timeoutMs,
        stepName: 'm6-update-toc',
      })
    : undefined;
  const afterReport = await inspectNativeDocument({
    runDir: input.runDir,
    runner: input.runner,
    nativeDocumentId,
    filePath: workingPath,
    stepName: 'm6-inspect-after',
    timeoutMs,
  });
  return { fitResult, fitAdjustedStoryIds, inspectedImageFrames, tocResult, afterReport };
}

async function resolveProtectedInddFiles(
  input: ApplyNativeThreeWayRevisionInput,
  sourceBefore: Awaited<ReturnType<typeof verifyAndHashRegularFile>>,
  resolvedDest: string,
) {
  const protectedFiles = [{ filePath: sourceBefore.canonicalPath, sha256: sourceBefore.sha256, label: 'SOURCE_INDD' }];
  let priorTarget = { filePath: sourceBefore.canonicalPath, sha256: sourceBefore.sha256 };
  if (!input.priorVerifiedDerivative) return { protectedFiles, priorTarget };
  const priorStat = await verifyAndHashRegularFile(input.priorVerifiedDerivative.filePath);
  if (priorStat.sha256 !== input.priorVerifiedDerivative.sha256) throw new Error('M6_PRIOR_VERIFIED_DERIVATIVE_MISMATCH');
  if (resolvedDest === priorStat.canonicalPath) throw new Error('M6_IN_PLACE_OVERWRITE_FORBIDDEN');
  protectedFiles.push({ filePath: priorStat.canonicalPath, sha256: priorStat.sha256, label: 'PRIOR_VERIFIED_DERIVATIVE' });
  priorTarget = { filePath: priorStat.canonicalPath, sha256: priorStat.sha256 };
  return { protectedFiles, priorTarget };
}

async function prepareWorkingInddSession(input: ApplyNativeThreeWayRevisionInput, timeoutMs: number) {
  const sourceBefore = await verifyAndHashRegularFile(input.sourceInddPath);
  const resolvedDest = path.resolve(input.destinationInddPath);
  if (resolvedDest === sourceBefore.canonicalPath) throw new Error('M6_IN_PLACE_OVERWRITE_FORBIDDEN');
  const { protectedFiles, priorTarget } = await resolveProtectedInddFiles(input, sourceBefore, resolvedDest);
  const workingPath = path.join(input.runDir, `m6-working-${sourceBefore.sha256.slice(0, 12)}.indd`);
  await copyFile(sourceBefore.canonicalPath, workingPath);
  const workingStat = await verifyAndHashRegularFile(workingPath);
  if (workingStat.sha256 !== sourceBefore.sha256) throw new Error('M6_WORKING_COPY_HASH_MISMATCH');
  const nativeDocumentId = await openWorkingIndd({ runDir: input.runDir, workingPath: workingStat.canonicalPath, runner: input.runner, timeoutMs });
  const baselineReport = await inspectNativeDocument({
    runDir: input.runDir,
    runner: input.runner,
    nativeDocumentId,
    filePath: workingStat.canonicalPath,
    stepName: 'm6-inspect-baseline',
    timeoutMs,
  });
  return { sourceBefore, resolvedDest, protectedFiles, priorTarget, workingPath: workingStat.canonicalPath, nativeDocumentId, baselineReport };
}

async function verifyCandidateWithEditor(
  input: ApplyNativeThreeWayRevisionInput,
  candidate: NativeThreeWayEditorCandidate,
): Promise<void> {
  if (input.editorDecision === 'reject') throw new Error('M6_EDITOR_REJECTED:editor-decision-reject');
  if (!input.confirmRevision) return;
  const decision = await input.confirmRevision(candidate);
  if (!decision.approved) {
    throw new Error(`M6_EDITOR_REJECTED:${decision.reason ?? 'editor-rejected-remeasurement'}`);
  }
}

async function finalizeNativeDerivative(params: {
  input: ApplyNativeThreeWayRevisionInput;
  session: Awaited<ReturnType<typeof prepareWorkingInddSession>>;
  storyPlans: PlannedNativeStoryMerge[];
  timeoutMs: number;
  state: {
    afterReport?: NativeComposedInspectionReport;
    fitResult?: Awaited<ReturnType<typeof adjustStoryFit>>;
    tocResult?: Awaited<ReturnType<typeof updateTocAndFolios>>;
    reMeasurement?: NativeThreeWayRemeasurementSummary;
    reconciliations: ThreeWayRevisionReconciliationReport[];
  };
}): Promise<NativeThreeWayRevisionReceipt> {
  const { input, session, storyPlans, timeoutMs, state } = params;
  const derivativeReceipt = await saveAndVerifyReopenInddDerivative({
    runDir: input.runDir,
    targetDocument: { nativeDocumentId: session.nativeDocumentId, filePath: session.workingPath },
    allowUnsavedTarget: false,
    destinationInddPath: session.resolvedDest,
    sourceFilesToProtect: session.protectedFiles.map((f) => f.filePath),
    runner: input.runner,
    timeoutMs,
  });
  await cleanupWorkingSession({
    runDir: input.runDir,
    runner: input.runner,
    nativeDocumentId: derivativeReceipt.reopenedNativeDocumentId ?? session.nativeDocumentId,
    workingPath: derivativeReceipt.reopenedFilePath ?? session.resolvedDest,
    filesToClean: [session.workingPath],
    protectedPaths: session.protectedFiles.map((f) => f.filePath),
    timeoutMs,
  });
  await assertProtectedFilesUnchanged(session.protectedFiles);
  return {
    status: 'applied',
    applied: true,
    rolledBack: false,
    sourceInddSha256: session.sourceBefore.sha256,
    sourceUnchanged: true,
    storyPlans,
    reconciliations: state.reconciliations,
    reMeasurement: state.reMeasurement,
    baselineReport: session.baselineReport,
    afterReport: state.afterReport,
    fitResult: state.fitResult,
    tocResult: state.tocResult,
    derivativeReceipt,
  };
}

async function executeAndSaveNativeRevision(params: {
  input: ApplyNativeThreeWayRevisionInput;
  session: Awaited<ReturnType<typeof prepareWorkingInddSession>>;
  storyPlans: PlannedNativeStoryMerge[];
  timeoutMs: number;
  state: {
    afterReport?: NativeComposedInspectionReport;
    fitResult?: Awaited<ReturnType<typeof adjustStoryFit>>;
    tocResult?: Awaited<ReturnType<typeof updateTocAndFolios>>;
    reMeasurement?: NativeThreeWayRemeasurementSummary;
    reconciliations: ThreeWayRevisionReconciliationReport[];
  };
}): Promise<NativeThreeWayRevisionReceipt> {
  const { input, session, storyPlans, timeoutMs, state } = params;
  const { oversetTargets, appliedByStory } = await applySelectiveEditsAndCollectOverset({
    input,
    workingPath: session.workingPath,
    nativeDocumentId: session.nativeDocumentId,
    storyPlans,
    timeoutMs,
  });
  const remeasured = await runRemeasurementChecks({
    input,
    workingPath: session.workingPath,
    nativeDocumentId: session.nativeDocumentId,
    oversetTargets,
    timeoutMs,
  });
  state.fitResult = remeasured.fitResult;
  state.tocResult = remeasured.tocResult;
  state.afterReport = remeasured.afterReport;
  state.reMeasurement = evaluateThreeWayRemeasurement({
    baselineReport: session.baselineReport,
    afterReport: remeasured.afterReport,
    targetStoryIds: new Set(storyPlans.map((sp) => sp.targetStoryId)),
    inspectedImageFrames: remeasured.inspectedImageFrames,
    minimumImagePpi: input.minimumImagePpi,
    fitResult: remeasured.fitResult,
    tocResult: remeasured.tocResult,
  });
  assertThreeWayRemeasurementClean({
    summary: state.reMeasurement,
    fitAdjustedStoryIds: remeasured.fitAdjustedStoryIds,
    failOnOversetRegression: input.failOnOversetRegression ?? true,
    failOnMissingLinksRegression: input.failOnMissingLinksRegression ?? true,
    failOnGeometryDrift: input.failOnGeometryDrift ?? true,
    failOnBlankUnexpectedPages: input.failOnBlankUnexpectedPages ?? true,
  });
  state.reconciliations = reconcileStoriesAfterRevision({
    storyPlans,
    appliedByStory,
    fitAdjustedStoryIds: remeasured.fitAdjustedStoryIds,
    afterReport: remeasured.afterReport,
  });
  await verifyCandidateWithEditor(input, {
    storyPlans,
    reconciliations: state.reconciliations,
    reMeasurement: state.reMeasurement,
    baselineReport: session.baselineReport,
    afterReport: remeasured.afterReport,
    fitResult: remeasured.fitResult,
    tocResult: remeasured.tocResult,
  });
  return finalizeNativeDerivative(params);
}

async function finishEarlyNativeRevision(params: {
  input: ApplyNativeThreeWayRevisionInput;
  session: Awaited<ReturnType<typeof prepareWorkingInddSession>>;
  planned: ReturnType<typeof planNativeThreeWayRevision>;
  timeoutMs: number;
}): Promise<NativeThreeWayRevisionReceipt> {
  const { input, session, planned, timeoutMs } = params;
  await cleanupWorkingSession({
    runDir: input.runDir,
    runner: input.runner,
    nativeDocumentId: session.nativeDocumentId,
    workingPath: session.workingPath,
    filesToClean: [session.workingPath],
    protectedPaths: session.protectedFiles.map((f) => f.filePath),
    timeoutMs,
  });
  await assertProtectedFilesUnchanged(session.protectedFiles);
  return {
    status: planned.blocked ? 'held-for-review' : 'no-op',
    applied: false,
    rolledBack: false,
    sourceInddSha256: session.sourceBefore.sha256,
    sourceUnchanged: true,
    storyPlans: planned.storyPlans,
    reconciliations: [],
    baselineReport: session.baselineReport,
  };
}

async function rollbackNativeRevision(params: {
  input: ApplyNativeThreeWayRevisionInput;
  session: Awaited<ReturnType<typeof prepareWorkingInddSession>>;
  storyPlans: PlannedNativeStoryMerge[];
  timeoutMs: number;
  error: unknown;
  state: {
    afterReport?: NativeComposedInspectionReport;
    fitResult?: Awaited<ReturnType<typeof adjustStoryFit>>;
    tocResult?: Awaited<ReturnType<typeof updateTocAndFolios>>;
    reMeasurement?: NativeThreeWayRemeasurementSummary;
    reconciliations: ThreeWayRevisionReconciliationReport[];
  };
}): Promise<NativeThreeWayRevisionReceipt> {
  const { input, session, storyPlans, timeoutMs, error, state } = params;
  await cleanupWorkingSession({
    runDir: input.runDir,
    runner: input.runner,
    nativeDocumentId: session.nativeDocumentId,
    workingPath: session.workingPath,
    filesToClean: [session.workingPath, session.resolvedDest],
    protectedPaths: session.protectedFiles.map((f) => f.filePath),
    timeoutMs,
  });
  await assertProtectedFilesUnchanged(session.protectedFiles);
  return {
    status: 'rolled-back',
    applied: false,
    rolledBack: true,
    rollbackReason: error instanceof Error ? error.message : String(error),
    rolledBackTo: session.priorTarget,
    sourceInddSha256: session.sourceBefore.sha256,
    sourceUnchanged: true,
    storyPlans,
    reconciliations: state.reconciliations,
    reMeasurement: state.reMeasurement,
    baselineReport: session.baselineReport,
    afterReport: state.afterReport,
    fitResult: state.fitResult,
    tocResult: state.tocResult,
  };
}

export async function applyNativeThreeWayStoryRevision(
  input: ApplyNativeThreeWayRevisionInput,
): Promise<NativeThreeWayRevisionReceipt> {
  const timeoutMs = input.timeoutMs ?? 45_000;
  const session = await prepareWorkingInddSession(input, timeoutMs);
  const planned = planNativeThreeWayRevision({
    report: session.baselineReport,
    stories: input.stories,
    conflictPolicy: input.conflictPolicy,
    structuralPolicy: input.structuralPolicy,
  });
  if (planned.blocked || planned.totalSelectiveEdits === 0) {
    return finishEarlyNativeRevision({ input, session, planned, timeoutMs });
  }
  const state: {
    afterReport?: NativeComposedInspectionReport;
    fitResult?: Awaited<ReturnType<typeof adjustStoryFit>>;
    tocResult?: Awaited<ReturnType<typeof updateTocAndFolios>>;
    reMeasurement?: NativeThreeWayRemeasurementSummary;
    reconciliations: ThreeWayRevisionReconciliationReport[];
  } = { reconciliations: [] };
  try {
    return await executeAndSaveNativeRevision({ input, session, storyPlans: planned.storyPlans, timeoutMs, state });
  } catch (error) {
    return rollbackNativeRevision({ input, session, storyPlans: planned.storyPlans, timeoutMs, error, state });
  }
}
