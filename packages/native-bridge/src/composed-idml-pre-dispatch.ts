import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  validateStoryTarget,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import {
  buildDocxContentLedger,
  buildProjectedOverflowBlocksContract,
  type DocxContentLedger,
  type ProjectedDocxBlock,
  type ProjectedOverflowBlocksContract,
} from '../../docx-core/src/index.ts';
import {
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
} from '../../idml-core/src/composer/index.ts';
import {
  inspectIdmlBuffer,
  loadAndValidateZipArchive,
} from '../../idml-core/src/index.ts';
import {
  analyzeStoryFlows,
  computeOverflowSourceTextHash,
  type OverflowLayoutResult,
} from '../../story-flow/src/index.ts';
import type { FileDigestAndStat } from './appleevent-runner.ts';
import type { ExpectedStyleMetric } from './composed-idml-verification.ts';
import type { NativePublishingRequest } from './native-publishing-admission.ts';
import type { ExhaustivePlacementGuardFields } from './placement-guard-builder.ts';
import { DocxPlacementError } from './story-placement-service.ts';

export interface ComposedIdmlPreDispatchResult {
  readonly issueStories?: ReadonlyArray<{
    position: number; storyId: string; frameIds: readonly string[];
    blocks: ReadonlyArray<{ text: string; styleName: string | null }>;
    sourceSha256: string;
  }>;
  readonly composedReport: IdmlInspectionReport;
  readonly expectedOrderedFrameIds: readonly string[];
  readonly expectedBlocks: ReadonlyArray<{ readonly text: string; readonly styleName: string | null }>;
  readonly effectiveExpectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly effectiveExpectedFontFamilies?: readonly string[];
}

export function buildComposedIdmlPageLookup(idmlReport: IdmlInspectionReport): {
  readonly pageIndexById: Map<string, number>;
  readonly pageOriginById: Map<string, { readonly top: number; readonly left: number }>;
} {
  const docSpreads = idmlReport.spreads.filter((s) => s.spreadType === 'document-spread');
  const docPages = docSpreads.flatMap((s) => s.pages);
  const pageOriginById = new Map<string, { readonly top: number; readonly left: number }>();
  for (const page of docPages) {
    const origin = page.worldBounds ?? page.geometricBounds;
    pageOriginById.set(page.pageId, {
      top: origin ? origin.top : 0,
      left: origin ? origin.left : 0,
    });
  }
  const pageNumbers = docPages.map((p) => (/^[1-9]\d*$/.test(p.name) ? Number(p.name) : NaN));
  const allUniquePositiveIntegers =
    docPages.length > 0 &&
    pageNumbers.every((n) => Number.isSafeInteger(n) && n >= 1) &&
    new Set(pageNumbers).size === pageNumbers.length;
  const orderedPages = allUniquePositiveIntegers
    ? [...docPages].sort((a, b) => Number(a.name) - Number(b.name))
    : docPages;
  const pageIndexById = new Map<string, number>();
  for (let idx = 0; idx < orderedPages.length; idx += 1) {
    pageIndexById.set(orderedPages[idx]!.pageId, idx);
  }
  return { pageIndexById, pageOriginById };
}

function hasUnsupportedLedgerContent(contentLedger: DocxContentLedger): boolean {
  return (
    contentLedger.blocks.some((b) => b.classification === 'unsupported') ||
    contentLedger.accounting.unsupportedBlocks > 0 ||
    contentLedger.accounting.unsupportedConstructCount > 0 ||
    contentLedger.unsupportedConstructs.length > 0
  );
}

async function validateDocxParagraphLedger(
  docxBuffer: Buffer,
  docxStat: FileDigestAndStat,
  targetStoryId: string,
): Promise<ProjectedOverflowBlocksContract> {
  const contentLedger: DocxContentLedger = await buildDocxContentLedger(docxBuffer, {
    articleId: `art-${targetStoryId}`,
    sourceFileId: `file-${docxStat.sha256.slice(0, 12)}`,
    fileName: path.basename(docxStat.canonicalPath),
  });

  if (hasUnsupportedLedgerContent(contentLedger)) {
    throw new DocxPlacementError(
      'DESTEKLENMEYEN_ICERIK',
      'DOCX contains unsupported block(s) or constructs. Cannot qualify composed IDML without content loss.',
    );
  }

  const ledgerParagraphBlocks = contentLedger.blocks.filter((b) => b.kind === 'paragraph');
  if (ledgerParagraphBlocks.length === 0) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains zero text blocks.');
  }
  if (ledgerParagraphBlocks.length !== contentLedger.blocks.length) {
    throw new DocxPlacementError(
      'DESTEKLENMEYEN_ICERIK',
      `DOCX contains non-paragraph blocks (${contentLedger.blocks.length - ledgerParagraphBlocks.length}); composed IDML qualification requires pure paragraph blocks.`,
    );
  }
  const contract = buildProjectedOverflowBlocksContract(contentLedger.blocks);
  if (contract.blocks.length + contract.omittedEmptyParagraphCount !== contract.rawBlockCount) {
    throw new DocxPlacementError(
      'ICERIK_KAYBI',
      `Projected paragraph contract accounting mismatch: ${contract.blocks.length} projected + ${contract.omittedEmptyParagraphCount} omitted !== ${contract.rawBlockCount} raw blocks.`,
    );
  }
  if (contract.blocks.length === 0 || contract.blocks.every((b) => b.text.length === 0)) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains only empty paragraph text.');
  }
  return contract;
}

function computeIdmlFrameLocalBounds(
  idmlFrame: IdmlInspectionReport['textFrames'][number],
  pageOrigin: { readonly top: number; readonly left: number },
) {
  const polygon = idmlFrame.geometry?.polygon;
  if (polygon && polygon.length >= 3) {
    return {
      top: Math.min(...polygon.map((p) => p.y)) - pageOrigin.top,
      left: Math.min(...polygon.map((p) => p.x)) - pageOrigin.left,
      bottom: Math.max(...polygon.map((p) => p.y)) - pageOrigin.top,
      right: Math.max(...polygon.map((p) => p.x)) - pageOrigin.left,
    };
  }
  if (idmlFrame.worldBounds) {
    return {
      top: idmlFrame.worldBounds.top - pageOrigin.top,
      left: idmlFrame.worldBounds.left - pageOrigin.left,
      bottom: idmlFrame.worldBounds.bottom - pageOrigin.top,
      right: idmlFrame.worldBounds.right - pageOrigin.left,
    };
  }
  return idmlFrame.bounds;
}

function assertSingleFrameAssignmentMatches(
  assignment: OverflowLayoutResult['frameAssignments'][number],
  frameById: ReadonlyMap<string, IdmlInspectionReport['textFrames'][number]>,
  pageIndexById: ReadonlyMap<string, number>,
  pageOriginById: ReadonlyMap<string, { readonly top: number; readonly left: number }>,
): void {
  const idmlFrame = frameById.get(assignment.frameId);
  if (!idmlFrame || idmlFrame.pageId !== assignment.pageId || idmlFrame.spreadId !== assignment.spreadId) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" page/spread assignment (${String(idmlFrame?.pageId)}/${String(idmlFrame?.spreadId)}) does not match overflowLayout (${assignment.pageId}/${assignment.spreadId}).`,
    );
  }
  const actualPageIndex = idmlFrame.pageId ? pageIndexById.get(idmlFrame.pageId) : undefined;
  if (actualPageIndex !== assignment.pageIndex) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" pageIndex (${String(actualPageIndex)}) does not match overflowLayout (${assignment.pageIndex}).`,
    );
  }
  if (!assignment.boundsPt) return;
  const pageOrigin = pageOriginById.get(assignment.pageId) ?? { top: 0, left: 0 };
  const idmlLocalBounds = computeIdmlFrameLocalBounds(idmlFrame, pageOrigin);
  if (!idmlLocalBounds) {
    throw new Error(`COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" lacks geometry bounds.`);
  }
  const delta = Math.max(
    Math.abs(idmlLocalBounds.top - assignment.boundsPt.top),
    Math.abs(idmlLocalBounds.left - assignment.boundsPt.left),
    Math.abs(idmlLocalBounds.bottom - assignment.boundsPt.bottom),
    Math.abs(idmlLocalBounds.right - assignment.boundsPt.right),
  );
  if (delta > 1.0) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML frame "${assignment.frameId}" bounds delta (${delta.toFixed(3)} pt) exceeds 1.0 pt against overflowLayout.`,
    );
  }
}

function assertOverflowProjectionBindingMatches(
  overflowLayout: OverflowLayoutResult,
  projectedContract: ProjectedOverflowBlocksContract,
): void {
  const bindingProjectionVersion = overflowLayout?.binding?.projectionVersion;
  if (
    typeof bindingProjectionVersion === 'string' &&
    bindingProjectionVersion.length > 0 &&
    bindingProjectionVersion !== projectedContract.projectionVersion
  ) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_PROJECTION_VERSION_MISMATCH: Expected projectionVersion "${projectedContract.projectionVersion}", got "${bindingProjectionVersion}".`,
    );
  }
  const bindingOmittedCount = overflowLayout?.binding?.omittedEmptyParagraphCount;
  if (
    typeof bindingOmittedCount === 'number' &&
    Number.isInteger(bindingOmittedCount) &&
    bindingOmittedCount >= 0 &&
    bindingOmittedCount !== projectedContract.omittedEmptyParagraphCount
  ) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_PROJECTION_OMITTED_COUNT_MISMATCH: Expected omittedEmptyParagraphCount ${projectedContract.omittedEmptyParagraphCount}, got ${bindingOmittedCount}.`,
    );
  }
}

function validateComposedIdmlOverflowLayout(input: {
  readonly overflowLayout: OverflowLayoutResult;
  readonly projectedContract: ProjectedOverflowBlocksContract;
  readonly composedReport: IdmlInspectionReport;
  readonly targetStoryId: string;
  readonly expectedPlanRevision: number;
  readonly expectedFrameAssignmentsHash?: string;
  readonly orderedFrameIds: readonly string[];
}): void {
  const {
    overflowLayout,
    projectedContract,
    composedReport,
    targetStoryId,
    expectedPlanRevision,
    expectedFrameAssignmentsHash,
    orderedFrameIds,
  } = input;

  assertOverflowProjectionBindingMatches(overflowLayout, projectedContract);
  const expectedSourceTextHash = computeOverflowSourceTextHash(projectedContract.flowBlocks);
  const validated = validateOverflowLayoutBinding(overflowLayout, {
    expectedStoryId: targetStoryId,
    expectedSourceTextHash,
    expectedPlanRevision,
    ...(expectedFrameAssignmentsHash !== undefined
      ? { expectedFrameAssignmentsHash }
      : {}),
  });
  const assignments = validated.layout.frameAssignments;
  if (
    orderedFrameIds.length !== assignments.length ||
    orderedFrameIds.some((id, idx) => id !== assignments[idx]!.frameId)
  ) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_MISMATCH: IDML ordered frames [${orderedFrameIds.join(', ')}] do not match overflowLayout frameAssignments [${assignments.map((a) => a.frameId).join(', ')}].`,
    );
  }
  if (composedReport.counts.pages < validated.layout.totalPagesUsed) {
    throw new Error(
      `COMPOSED_IDML_OVERFLOW_MISMATCH: composed IDML page count (${composedReport.counts.pages}) < overflowLayout totalPagesUsed (${validated.layout.totalPagesUsed}).`,
    );
  }
  const frameById = new Map(composedReport.textFrames.map((f) => [f.frameId, f]));
  const { pageIndexById, pageOriginById } = buildComposedIdmlPageLookup(composedReport);
  for (const assignment of assignments) {
    assertSingleFrameAssignmentMatches(assignment, frameById, pageIndexById, pageOriginById);
  }
}

function isPositiveMetric(metric: ExpectedStyleMetric | undefined): metric is ExpectedStyleMetric {
  return Boolean(
    metric &&
    typeof metric.pointSize === 'number' &&
    Number.isFinite(metric.pointSize) &&
    metric.pointSize > 0 &&
    typeof metric.leading === 'number' &&
    Number.isFinite(metric.leading) &&
    metric.leading > 0,
  );
}

function stripParagraphStylePrefix(styleName: string): string {
  return styleName.startsWith('ParagraphStyle/') ? styleName.slice('ParagraphStyle/'.length) : styleName;
}

function deriveStyleMetricsFromReport(composedReport: IdmlInspectionReport): Readonly<Record<string, ExpectedStyleMetric>> | undefined {
  const derived: Record<string, ExpectedStyleMetric> = {};
  for (const st of composedReport.styles) {
    if (st.kind !== 'paragraph' || typeof st.pointSize !== 'number' || !Number.isFinite(st.pointSize) || st.pointSize <= 0) {
      continue;
    }
    const parsedLeading = st.leading !== null ? Number(st.leading) : NaN;
    if (!Number.isFinite(parsedLeading) || parsedLeading <= 0) continue;
    derived[st.styleId] = { pointSize: st.pointSize, leading: parsedLeading };
    if (st.name) derived[st.name] = { pointSize: st.pointSize, leading: parsedLeading };
  }
  return Object.keys(derived).length > 0 ? derived : undefined;
}

function buildNormalizedStyleMetricsMap(
  metrics: Readonly<Record<string, ExpectedStyleMetric>>,
): Map<string, ExpectedStyleMetric> {
  const normalized = new Map<string, ExpectedStyleMetric>();
  for (const [key, metric] of Object.entries(metrics)) {
    if (isPositiveMetric(metric)) {
      normalized.set(key, metric);
      normalized.set(stripParagraphStylePrefix(key), metric);
    }
  }
  return normalized;
}

function assertAllParagraphsHavePositiveMetrics(
  expectedBlocks: ReadonlyArray<{ readonly text: string; readonly styleName: string | null }>,
  normalizedStyleMetrics: ReadonlyMap<string, ExpectedStyleMetric>,
  targetStoryId: string,
): void {
  for (let i = 0; i < expectedBlocks.length; i += 1) {
    const blockStyle = expectedBlocks[i]!.styleName;
    if (typeof blockStyle !== 'string' || blockStyle.trim().length === 0) {
      throw new Error(
        `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Paragraph ${i} in composed IDML story "${targetStoryId}" is missing a paragraphStyleId.`,
      );
    }
    const metric =
      normalizedStyleMetrics.get(blockStyle) ??
      normalizedStyleMetrics.get(stripParagraphStylePrefix(blockStyle));
    if (!isPositiveMetric(metric)) {
      throw new Error(
        `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Paragraph ${i} style "${blockStyle}" lacks numeric positive pointSize/leading in source IDML Resources/Styles.xml.`,
      );
    }
  }
}

function resolveAndValidateExpectedStyleMetrics(input: {
  readonly composedReport: IdmlInspectionReport;
  readonly requestedMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly expectedBlocks: ReadonlyArray<{ readonly text: string; readonly styleName: string | null }>;
  readonly targetStoryId: string;
}): Readonly<Record<string, ExpectedStyleMetric>> {
  const { composedReport, requestedMetrics, expectedBlocks, targetStoryId } = input;
  const effectiveMetrics = requestedMetrics ?? deriveStyleMetricsFromReport(composedReport);
  if (!effectiveMetrics || Object.keys(effectiveMetrics).length === 0) {
    throw new Error(
      `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Composed IDML story "${targetStoryId}" has no resolved positive numeric pointSize/leading paragraph style metrics in Resources/Styles.xml.`,
    );
  }
  const normalizedMap = buildNormalizedStyleMetricsMap(effectiveMetrics);
  assertAllParagraphsHavePositiveMetrics(expectedBlocks, normalizedMap, targetStoryId);
  return effectiveMetrics;
}

function isSafeEditableActiveStory(story: IdmlInspectionReport['stories'][number] | undefined): story is IdmlInspectionReport['stories'][number] {
  return Boolean(
    story &&
      story.isActive &&
      story.storyContext === 'document-active' &&
      story.editSafety === 'safe-editable',
  );
}

function isVerifiedNonEmptyFlow(flow: ReturnType<typeof analyzeStoryFlows>[number] | undefined): flow is ReturnType<typeof analyzeStoryFlows>[number] {
  return Boolean(flow && flow.status === 'verified-structural-chain' && flow.orderedFrameIds.length > 0);
}

function assertComposedTargetStoryAndFlow(
  composedReport: IdmlInspectionReport,
  targetStoryId: string,
  fingerprint: string,
) {
  if (composedReport.documentFingerprint !== fingerprint) {
    throw new Error(
      `COMPOSED_IDML_FINGERPRINT_MISMATCH: expected "${fingerprint}", got "${composedReport.documentFingerprint}"`,
    );
  }
  const targetStory = composedReport.stories.find((s) => s.storyId === targetStoryId);
  if (!isSafeEditableActiveStory(targetStory)) {
    throw new Error(
      `COMPOSED_IDML_TARGET_INVALID: Story "${targetStoryId}" is not active and safe-editable in composed IDML.`,
    );
  }
  if (composedReport.counts.pages < 2) {
    throw new Error(
      `COMPOSED_IDML_INSUFFICIENT_PAGES: Composed IDML must contain >= 2 pages (got ${composedReport.counts.pages}).`,
    );
  }
  const storyFlows = analyzeStoryFlows(composedReport);
  const targetFlow = storyFlows.find((f) => f.storyId === targetStoryId);
  const targetFlowStatus = targetFlow?.status ?? 'missing';
  if (!isVerifiedNonEmptyFlow(targetFlow)) {
    throw new Error(
      `COMPOSED_IDML_THREAD_INVALID: Story "${targetStoryId}" thread chain is not valid (${targetFlowStatus}).`,
    );
  }
  return { targetStory, storyFlows, targetFlow };
}

function assertIdmlParagraphsMatchLedger(
  idmlParagraphs: ReturnType<typeof extractStoryParagraphsFromXml>,
  ledgerParagraphBlocks: readonly ProjectedDocxBlock[],
  targetStoryId: string,
): void {
  if (idmlParagraphs.length !== ledgerParagraphBlocks.length) {
    throw new DocxPlacementError(
      'METIN_UYUSMAZLIGI',
      `Composed IDML story "${targetStoryId}" paragraph count (${idmlParagraphs.length}) does not match DOCX Content Ledger (${ledgerParagraphBlocks.length}).`,
    );
  }
  for (let i = 0; i < ledgerParagraphBlocks.length; i += 1) {
    const expectedNormalized = ledgerParagraphBlocks[i]!.text.replace(/\r\n?|\n/g, '\u2028');
    if (idmlParagraphs[i]!.text !== expectedNormalized) {
      throw new DocxPlacementError(
        'METIN_UYUSMAZLIGI',
        `Composed IDML story "${targetStoryId}" text mismatch against DOCX Content Ledger at paragraph ${i}.`,
      );
    }
  }
}

function hasValidIssueScope(
  checks: NonNullable<NativePublishingRequest['issueTextChecks']>,
  targetStoryId: string,
  docxSha256: string,
): boolean {
  if (checks.length === 0) return true;
  const hasPrimary = checks.some((c) => c.storyId === targetStoryId && c.sourceSha256 === docxSha256);
  const uniqueStories = new Set(checks.map((c) => c.storyId)).size === checks.length;
  const uniquePositions = new Set(checks.map((c) => c.position)).size === checks.length;
  return hasPrimary && uniqueStories && uniquePositions;
}

function verifySingleIssueStoryCheck(
  check: NonNullable<NativePublishingRequest['issueTextChecks']>[number],
  composedReport: IdmlInspectionReport,
  storyFlows: ReturnType<typeof analyzeStoryFlows>,
  entries: Awaited<ReturnType<typeof loadAndValidateZipArchive>>['entries'],
) {
  const stories = composedReport.stories.filter((s) => s.storyId === check.storyId);
  const flow = storyFlows.find((f) => f.storyId === check.storyId);
  if (stories.length !== 1 || !isSafeEditableActiveStory(stories[0]) || !isVerifiedNonEmptyFlow(flow)) {
    throw new Error('NATIVE_ISSUE_STORY_UNAVAILABLE');
  }
  const entry = entries.get(stories[0].filePath);
  if (!entry) throw new Error('NATIVE_ISSUE_STORY_MISSING');
  const blocks = extractStoryParagraphsFromXml(entry.buffer.toString('utf8')).map((p) => ({
    text: p.text,
    styleName: p.paragraphStyleId || null,
  }));
  const blocksHash = createHash('sha256').update(JSON.stringify(blocks.map((b) => b.text))).digest('hex');
  if (!blocks.length || blocksHash !== check.paragraphsSha256) {
    throw new Error('NATIVE_ISSUE_SOURCE_TEXT_MISMATCH');
  }
  return {
    position: check.position,
    storyId: check.storyId,
    frameIds: flow.orderedFrameIds,
    blocks,
    sourceSha256: check.sourceSha256,
  };
}

function resolveIssueStoryVerifications(params: {
  checks: NonNullable<NativePublishingRequest['issueTextChecks']>;
  targetStoryId: string;
  docxSha256: string;
  composedReport: IdmlInspectionReport;
  storyFlows: ReturnType<typeof analyzeStoryFlows>;
  entries: Awaited<ReturnType<typeof loadAndValidateZipArchive>>['entries'];
}) {
  const { checks, targetStoryId, docxSha256, composedReport, storyFlows, entries } = params;
  if (!hasValidIssueScope(checks, targetStoryId, docxSha256)) {
    throw new Error('NATIVE_ISSUE_SCOPE_INVALID');
  }
  return [...checks]
    .sort((a, b) => a.position - b.position)
    .map((check) => verifySingleIssueStoryCheck(check, composedReport, storyFlows, entries));
}

export async function runComposedIdmlPreDispatchGate(input: {
  readonly request: NativePublishingRequest;
  readonly guards: ExhaustivePlacementGuardFields;
  readonly docxBuffer: Buffer;
  readonly docxStat: FileDigestAndStat;
  readonly composedIdmlBuffer: Buffer;
  readonly composedIdmlStat: FileDigestAndStat;
  readonly fingerprint: string;
  readonly effectiveContext: SemanticDocumentContext;
}): Promise<ComposedIdmlPreDispatchResult> {
  const { request, guards, docxBuffer, docxStat, composedIdmlBuffer, composedIdmlStat, fingerprint, effectiveContext } = input;

  if (guards.expectedVersion !== guards.currentPlanVersion) {
    throw new DocxPlacementError(
      'SURUM_CAKISMASI',
      `Plan version conflict (expected: v${guards.expectedVersion}, current: v${guards.currentPlanVersion})`,
    );
  }

  const effectiveFingerprint = guards.expectedDocumentFingerprint ?? fingerprint;
  validateStoryTarget({
    schemaVersion: SCHEMA_VERSION,
    operationId: request.approvedOperationId ?? request.approval!.operationId,
    documentFingerprint: effectiveFingerprint,
    operation: 'replace_story_content',
    target: { storyId: request.targetStoryId },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: true,
  }, effectiveContext);

  const projectedContract = await validateDocxParagraphLedger(docxBuffer, docxStat, request.targetStoryId);
  const composedReport = await inspectIdmlBuffer(composedIdmlBuffer, {
    fileId: `composed-${composedIdmlStat.sha256.slice(0, 12)}`,
    fileName: path.basename(composedIdmlStat.canonicalPath),
  });
  const { targetStory, storyFlows, targetFlow } = assertComposedTargetStoryAndFlow(
    composedReport,
    request.targetStoryId,
    fingerprint,
  );

  if (guards.overflowLayout !== undefined) {
    validateComposedIdmlOverflowLayout({
      overflowLayout: guards.overflowLayout,
      projectedContract,
      composedReport,
      targetStoryId: request.targetStoryId,
      expectedPlanRevision: guards.expectedOverflowPlanRevision ?? guards.currentPlanVersion,
      expectedFrameAssignmentsHash: guards.expectedOverflowFrameAssignmentsHash,
      orderedFrameIds: targetFlow.orderedFrameIds,
    });
  }

  const { entries } = await loadAndValidateZipArchive(composedIdmlBuffer, {
    archiveLabel: 'IDML',
    maxCompressedBytes: 25 * 1024 * 1024,
    maxUncompressedBytes: 80 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
    maxEntries: 1500,
    maxCompressionRatio: 120,
  });
  const storyEntry = entries.get(targetStory.filePath);
  if (!storyEntry) throw new Error(`COMPOSED_IDML_STORY_MISSING: "${targetStory.filePath}" not found in IDML archive.`);
  const idmlParagraphs = extractStoryParagraphsFromXml(storyEntry.buffer.toString('utf8'));
  assertIdmlParagraphsMatchLedger(idmlParagraphs, projectedContract.blocks, request.targetStoryId);

  const expectedBlocks = projectedContract.blocks.map((b, idx) => ({
    text: b.text,
    styleName: idmlParagraphs[idx]!.paragraphStyleId || null,
  }));
  const issueStories = resolveIssueStoryVerifications({
    checks: request.issueTextChecks ?? [],
    targetStoryId: request.targetStoryId,
    docxSha256: docxStat.sha256,
    composedReport,
    storyFlows,
    entries,
  });
  const effectiveExpectedStyleMetrics = resolveAndValidateExpectedStyleMetrics({
    composedReport,
    requestedMetrics: request.expectedStyleMetrics,
    expectedBlocks: issueStories.length ? issueStories.flatMap((item) => item.blocks) : expectedBlocks,
    targetStoryId: request.targetStoryId,
  });

  return {
    composedReport,
    issueStories,
    expectedOrderedFrameIds: targetFlow.orderedFrameIds,
    expectedBlocks,
    effectiveExpectedStyleMetrics,
    effectiveExpectedFontFamilies:
      request.expectedFontFamilies ?? (composedReport.fonts.length > 0 ? composedReport.fonts : undefined),
  };
}
