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
  type DocxContentLedger,
} from '../../docx-core/src/index.ts';
import {
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
} from '../../idml-core/src/composer/index.ts';
import {
  inspectIdmlBuffer,
  openValidatedZipArchive,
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

async function validateDocxParagraphLedger(
  docxBuffer: Buffer,
  docxStat: FileDigestAndStat,
  targetStoryId: string,
): Promise<DocxContentLedger['blocks']> {
  const contentLedger: DocxContentLedger = await buildDocxContentLedger(docxBuffer, {
    articleId: `art-${targetStoryId}`,
    sourceFileId: `file-${docxStat.sha256.slice(0, 12)}`,
    fileName: path.basename(docxStat.canonicalPath),
  });

  const unsupportedBlocks = contentLedger.blocks.filter((b) => b.classification === 'unsupported');
  if (
    unsupportedBlocks.length > 0 ||
    contentLedger.accounting.unsupportedBlocks > 0 ||
    contentLedger.accounting.unsupportedConstructCount > 0 ||
    contentLedger.unsupportedConstructs.length > 0
  ) {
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
  if (ledgerParagraphBlocks.every((b) => b.text.length === 0)) {
    throw new DocxPlacementError('BOS_METIN', 'DOCX contains only empty paragraph text.');
  }
  return ledgerParagraphBlocks;
}

function validateComposedIdmlOverflowLayout(input: {
  readonly overflowLayout: OverflowLayoutResult;
  readonly ledgerParagraphBlocks: DocxContentLedger['blocks'];
  readonly composedReport: IdmlInspectionReport;
  readonly targetStoryId: string;
  readonly expectedPlanRevision: number;
  readonly expectedFrameAssignmentsHash?: string;
  readonly orderedFrameIds: readonly string[];
}): void {
  const {
    overflowLayout,
    ledgerParagraphBlocks,
    composedReport,
    targetStoryId,
    expectedPlanRevision,
    expectedFrameAssignmentsHash,
    orderedFrameIds,
  } = input;

  const expectedSourceTextHash = computeOverflowSourceTextHash(
    ledgerParagraphBlocks.map((b) => ({
      sourceBlockId: b.id,
      orderIndex: b.sourceOrder,
      text: b.text,
    })),
  );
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
    if (assignment.boundsPt) {
      const pageOrigin = pageOriginById.get(assignment.pageId) ?? { top: 0, left: 0 };
      const polygon = idmlFrame.geometry?.polygon;
      const idmlLocalBounds =
        polygon && polygon.length >= 3
          ? {
              top: Math.min(...polygon.map((p) => p.y)) - pageOrigin.top,
              left: Math.min(...polygon.map((p) => p.x)) - pageOrigin.left,
              bottom: Math.max(...polygon.map((p) => p.y)) - pageOrigin.top,
              right: Math.max(...polygon.map((p) => p.x)) - pageOrigin.left,
            }
          : idmlFrame.worldBounds
          ? {
              top: idmlFrame.worldBounds.top - pageOrigin.top,
              left: idmlFrame.worldBounds.left - pageOrigin.left,
              bottom: idmlFrame.worldBounds.bottom - pageOrigin.top,
              right: idmlFrame.worldBounds.right - pageOrigin.left,
            }
          : idmlFrame.bounds;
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
  }
}

function resolveAndValidateExpectedStyleMetrics(input: {
  readonly composedReport: IdmlInspectionReport;
  readonly requestedMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly expectedBlocks: ReadonlyArray<{ readonly text: string; readonly styleName: string | null }>;
  readonly targetStoryId: string;
}): Readonly<Record<string, ExpectedStyleMetric>> {
  const { composedReport, requestedMetrics, expectedBlocks, targetStoryId } = input;
  let effectiveExpectedStyleMetrics = requestedMetrics;
  if (!effectiveExpectedStyleMetrics) {
    const derived: Record<string, ExpectedStyleMetric> = {};
    for (const st of composedReport.styles) {
      if (st.kind !== 'paragraph' || typeof st.pointSize !== 'number' || !Number.isFinite(st.pointSize) || st.pointSize <= 0) {
        continue;
      }
      const parsedLeading = st.leading !== null ? Number(st.leading) : NaN;
      if (!Number.isFinite(parsedLeading) || parsedLeading <= 0) {
        continue;
      }
      derived[st.styleId] = { pointSize: st.pointSize, leading: parsedLeading };
      if (st.name) {
        derived[st.name] = { pointSize: st.pointSize, leading: parsedLeading };
      }
    }
    if (Object.keys(derived).length > 0) {
      effectiveExpectedStyleMetrics = derived;
    }
  }

  if (!effectiveExpectedStyleMetrics || Object.keys(effectiveExpectedStyleMetrics).length === 0) {
    throw new Error(
      `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Composed IDML story "${targetStoryId}" has no resolved positive numeric pointSize/leading paragraph style metrics in Resources/Styles.xml.`,
    );
  }

  const stripParagraphStylePrefix = (styleName: string): string =>
    styleName.startsWith('ParagraphStyle/')
      ? styleName.slice('ParagraphStyle/'.length)
      : styleName;

  const normalizedStyleMetrics = new Map<string, ExpectedStyleMetric>();
  for (const [key, metric] of Object.entries(effectiveExpectedStyleMetrics)) {
    if (
      metric &&
      typeof metric.pointSize === 'number' &&
      Number.isFinite(metric.pointSize) &&
      metric.pointSize > 0 &&
      typeof metric.leading === 'number' &&
      Number.isFinite(metric.leading) &&
      metric.leading > 0
    ) {
      normalizedStyleMetrics.set(key, metric);
      normalizedStyleMetrics.set(stripParagraphStylePrefix(key), metric);
    }
  }

  for (let i = 0; i < expectedBlocks.length; i += 1) {
    const blockStyle = expectedBlocks[i]!.styleName;
    if (typeof blockStyle !== 'string' || blockStyle.trim().length === 0) {
      throw new Error(
        `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Paragraph ${i} in composed IDML story "${targetStoryId}" is missing a paragraphStyleId.`,
      );
    }
    const resolvedMetric =
      normalizedStyleMetrics.get(blockStyle) ??
      normalizedStyleMetrics.get(stripParagraphStylePrefix(blockStyle));
    if (
      !resolvedMetric ||
      typeof resolvedMetric.pointSize !== 'number' ||
      !Number.isFinite(resolvedMetric.pointSize) ||
      resolvedMetric.pointSize <= 0 ||
      typeof resolvedMetric.leading !== 'number' ||
      !Number.isFinite(resolvedMetric.leading) ||
      resolvedMetric.leading <= 0
    ) {
      throw new Error(
        `COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE: Paragraph ${i} style "${blockStyle}" lacks numeric positive pointSize/leading in source IDML Resources/Styles.xml.`,
      );
    }
  }

  return effectiveExpectedStyleMetrics;
}

interface ComposedIssueStory {
  position: number;
  storyId: string;
  frameIds: string[];
  blocks: Array<{ text: string; styleName: string | null }>;
  sourceSha256: string;
}

type IssueTextCheckItem = NonNullable<NativePublishingRequest['issueTextChecks']>[number];

async function verifyTargetStoryParagraphs(
  archive: ReturnType<typeof openValidatedZipArchive>,
  targetStoryFilePath: string,
  targetStoryId: string,
  ledgerParagraphBlocks: DocxContentLedger['blocks'],
): Promise<Array<{ text: string; styleName: string | null }>> {
  const storyXml = await archive.readText(targetStoryFilePath);
  if (storyXml === undefined) {
    throw new Error(`COMPOSED_IDML_STORY_MISSING: "${targetStoryFilePath}" not found in IDML archive.`);
  }
  const idmlParagraphs = extractStoryParagraphsFromXml(storyXml);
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
  return ledgerParagraphBlocks.map((b, idx) => ({
    text: b.text,
    styleName: idmlParagraphs[idx]!.paragraphStyleId || null,
  }));
}

function validateIssueTextChecksScope(
  checks: readonly IssueTextCheckItem[],
  targetStoryId: string,
  docxSha256: string,
): void {
  if (checks.length === 0) return;
  const hasMatchingTarget = checks.some(
    (c) => c.storyId === targetStoryId && c.sourceSha256 === docxSha256,
  );
  const hasUniqueStories = new Set(checks.map((c) => c.storyId)).size === checks.length;
  const hasUniquePositions = new Set(checks.map((c) => c.position)).size === checks.length;
  if (!hasMatchingTarget || !hasUniqueStories || !hasUniquePositions) {
    throw new Error('NATIVE_ISSUE_SCOPE_INVALID');
  }
}

async function verifySingleIssueStoryCheck(
  archive: ReturnType<typeof openValidatedZipArchive>,
  check: IssueTextCheckItem,
  composedReport: IdmlInspectionReport,
  storyFlows: ReturnType<typeof analyzeStoryFlows>,
): Promise<ComposedIssueStory> {
  const stories = composedReport.stories.filter((s) => s.storyId === check.storyId);
  const flow = storyFlows.find((f) => f.storyId === check.storyId);
  const story = stories.length === 1 ? stories[0] : undefined;
  const storyAvailable =
    story !== undefined &&
    story.isActive &&
    story.storyContext === 'document-active' &&
    story.editSafety === 'safe-editable';
  const flowAvailable =
    flow !== undefined &&
    flow.status === 'verified-structural-chain' &&
    flow.orderedFrameIds.length > 0;
  if (!storyAvailable || !flowAvailable) {
    throw new Error('NATIVE_ISSUE_STORY_UNAVAILABLE');
  }
  const checkStoryXml = await archive.readText(story.filePath);
  if (checkStoryXml === undefined) {
    throw new Error('NATIVE_ISSUE_STORY_MISSING');
  }
  const blocks = extractStoryParagraphsFromXml(checkStoryXml).map((p) => ({
    text: p.text,
    styleName: p.paragraphStyleId || null,
  }));
  const digest = createHash('sha256')
    .update(JSON.stringify(blocks.map((b) => b.text)))
    .digest('hex');
  if (blocks.length === 0 || digest !== check.paragraphsSha256) {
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

async function loadAndVerifyComposedStories(input: {
  readonly composedIdmlBuffer: Buffer;
  readonly targetStoryFilePath: string;
  readonly targetStoryId: string;
  readonly docxSha256: string;
  readonly ledgerParagraphBlocks: DocxContentLedger['blocks'];
  readonly checks: readonly IssueTextCheckItem[];
  readonly composedReport: IdmlInspectionReport;
  readonly storyFlows: ReturnType<typeof analyzeStoryFlows>;
}): Promise<{
  expectedBlocks: Array<{ text: string; styleName: string | null }>;
  issueStories: ComposedIssueStory[];
}> {
  const archive = openValidatedZipArchive(input.composedIdmlBuffer, {
    archiveLabel: 'IDML',
    maxCompressedBytes: 25 * 1024 * 1024,
    maxUncompressedBytes: 80 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
    maxEntries: 1500,
    maxCompressionRatio: 120,
  });
  try {
    const expectedBlocks = await verifyTargetStoryParagraphs(
      archive,
      input.targetStoryFilePath,
      input.targetStoryId,
      input.ledgerParagraphBlocks,
    );
    validateIssueTextChecksScope(input.checks, input.targetStoryId, input.docxSha256);
    const orderedChecks = [...input.checks].sort((a, b) => a.position - b.position);
    const issueStories: ComposedIssueStory[] = [];
    for (const check of orderedChecks) {
      issueStories.push(
        await verifySingleIssueStoryCheck(archive, check, input.composedReport, input.storyFlows),
      );
    }
    return { expectedBlocks, issueStories };
  } finally {
    archive.close();
  }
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
  const op: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: request.approvedOperationId ?? request.approval!.operationId,
    documentFingerprint: effectiveFingerprint,
    operation: 'replace_story_content',
    target: { storyId: request.targetStoryId },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: true,
  };
  validateStoryTarget(op, effectiveContext);

  const ledgerParagraphBlocks = await validateDocxParagraphLedger(docxBuffer, docxStat, request.targetStoryId);

  const composedReport = await inspectIdmlBuffer(composedIdmlBuffer, {
    fileId: `composed-${composedIdmlStat.sha256.slice(0, 12)}`,
    fileName: path.basename(composedIdmlStat.canonicalPath),
  });
  if (composedReport.documentFingerprint !== fingerprint) {
    throw new Error(
      `COMPOSED_IDML_FINGERPRINT_MISMATCH: expected "${fingerprint}", got "${composedReport.documentFingerprint}"`,
    );
  }
  const targetStory = composedReport.stories.find((s) => s.storyId === request.targetStoryId);
  if (
    !targetStory ||
    !targetStory.isActive ||
    targetStory.storyContext !== 'document-active' ||
    targetStory.editSafety !== 'safe-editable'
  ) {
    throw new Error(
      `COMPOSED_IDML_TARGET_INVALID: Story "${request.targetStoryId}" is not active and safe-editable in composed IDML.`,
    );
  }
  if (composedReport.counts.pages < 2) {
    throw new Error(
      `COMPOSED_IDML_INSUFFICIENT_PAGES: Composed IDML must contain >= 2 pages (got ${composedReport.counts.pages}).`,
    );
  }

  const storyFlows = analyzeStoryFlows(composedReport);
  const targetFlow = storyFlows.find((f) => f.storyId === request.targetStoryId);
  if (!targetFlow || targetFlow.status !== 'verified-structural-chain' || targetFlow.orderedFrameIds.length === 0) {
    throw new Error(
      `COMPOSED_IDML_THREAD_INVALID: Story "${request.targetStoryId}" thread chain is not valid (${targetFlow?.status ?? 'missing'}).`,
    );
  }

  if (guards.overflowLayout !== undefined) {
    validateComposedIdmlOverflowLayout({
      overflowLayout: guards.overflowLayout,
      ledgerParagraphBlocks,
      composedReport,
      targetStoryId: request.targetStoryId,
      expectedPlanRevision: guards.expectedOverflowPlanRevision ?? guards.currentPlanVersion,
      expectedFrameAssignmentsHash: guards.expectedOverflowFrameAssignmentsHash,
      orderedFrameIds: targetFlow.orderedFrameIds,
    });
  }

  const { expectedBlocks, issueStories } = await loadAndVerifyComposedStories({
    composedIdmlBuffer,
    targetStoryFilePath: targetStory.filePath,
    targetStoryId: request.targetStoryId,
    docxSha256: docxStat.sha256,
    ledgerParagraphBlocks,
    checks: request.issueTextChecks ?? [],
    composedReport,
    storyFlows,
  });
  const effectiveExpectedStyleMetrics = resolveAndValidateExpectedStyleMetrics({
    composedReport,
    requestedMetrics: request.expectedStyleMetrics,
    expectedBlocks: issueStories.length ? issueStories.flatMap(item => item.blocks) : expectedBlocks,
    targetStoryId: request.targetStoryId,
  });

  const effectiveExpectedFontFamilies =
    request.expectedFontFamilies ??
    (composedReport.fonts.length > 0 ? composedReport.fonts : undefined);

  return {
    composedReport,
    issueStories,
    expectedOrderedFrameIds: targetFlow.orderedFrameIds,
    expectedBlocks,
    effectiveExpectedStyleMetrics,
    effectiveExpectedFontFamilies,
  };
}
