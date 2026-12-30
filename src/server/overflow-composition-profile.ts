import { parseSafeXml } from '../../packages/idml-core/src/xml-security-gate.ts';
import { reconcileEditorialContent } from './editorial-reconciliation.ts';
import crypto from 'node:crypto';
import {
  buildDocxContentLedger,
  projectDocxLedgerParagraphs,
  type DocxLedgerProjectionResult,
} from '../../packages/docx-core/src/index.ts';
import {
  composeMultiFrameIdmlFromOverflowLayout,
  extractStoryParagraphsFromXml,
} from '../../packages/idml-core/src/composer/multi-frame.ts';
import {
  adaptSpreadBoundsToPageLocal,
  assertPageLocalBounds,
  inspectIdmlArchiveSession,
  isAxisAlignedTransform,
  parseAffineTransform,
  tagBounds,
  withIdmlArchiveSessionScope,
  type PageLocalBounds,
} from '../../packages/idml-core/src/index.ts';
import {
  analyzeStoryFlows,
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
  type TypographyLockSpec,
} from '../../packages/story-flow/src/index.ts';
import {
  canonicalizeIssueCompositionProposal,
  resolveIssueCompositionStyleMapping,
  type CompositionProfileRef,
  type IdmlInspectionReport,
  type IdmlTextFrameRecord,
  type IssueCompositionRequest,
} from '../../packages/contracts/src/index.ts';
import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import {
  CompositionRefusalError,
  hasCompiledBlockContent,
  validateAndResolveCompiledArticle,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from './issue-composition-qc.ts';

export { CompositionRefusalError };

const sha256 = (value: Buffer | string) => crypto.createHash('sha256').update(value).digest('hex');

const { marginsPt: _defaultMarginsPt, ...DEFAULT_OVERFLOW_TYPOGRAPHY_BASE } = DEFAULT_TURKISH_TYPOGRAPHY_LOCK;

/** Complete server-owned policy: no client geometry or typography values are accepted. */
export const OVERFLOW_SAFE_V1_PROFILE_CONTENT = Object.freeze({
  profileId: 'overflow-safe-v1',
  profileVersion: 1,
  policyVersion: 'folioweave-overflow-policy-v1',
  implementationId: 'story-flow-solver-v1+idml-multi-frame-composer-v1',
  typography: Object.freeze({
    ...DEFAULT_OVERFLOW_TYPOGRAPHY_BASE,
    insetPt: Object.freeze({ ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt }),
    fontSizePt: 10,
    leadingPt: 14,
    marginPolicy: 'template-margin-preference-required-v1',
    paragraphSpaceAfterPt: 6,
    avgCharWidthRatio: 0.56,
  }),
  geometry: Object.freeze({
    continuationPage: 'match-inspected-initial-page-v1',
    coordinateSpace: 'page-local-via-invert-transform-v1',
    existingFramePolicy: 'link-only-preserve-transform-v1',
    allowFrameExpansion: false,
    allowPageExpansion: true,
    maxContinuationFrames: 0,
    maxContinuationPages: 5,
    targetPageBudget: 6,
    columnGutterPt: 0,
  }),
} as const);

export const OVERFLOW_SAFE_V1_PROFILE_REF: CompositionProfileRef = Object.freeze({
  profileId: OVERFLOW_SAFE_V1_PROFILE_CONTENT.profileId,
  profileVersion: OVERFLOW_SAFE_V1_PROFILE_CONTENT.profileVersion,
  profileContentSha256: sha256(canonicalizeIssueCompositionProposal(OVERFLOW_SAFE_V1_PROFILE_CONTENT)),
});

export function resolveOverflowSafeProfile(reference: CompositionProfileRef): typeof OVERFLOW_SAFE_V1_PROFILE_CONTENT {
  if (reference.profileId !== OVERFLOW_SAFE_V1_PROFILE_REF.profileId ||
      reference.profileVersion !== OVERFLOW_SAFE_V1_PROFILE_REF.profileVersion ||
      reference.profileContentSha256 !== OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256) {
    throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
  }
  return OVERFLOW_SAFE_V1_PROFILE_CONTENT;
}

export function assertCompiledBlocksMatchProjection(
  compiled: Pick<ValidatedCompiledArticle, 'compilation' | 'contract' | 'paragraphs'>,
  projection: DocxLedgerProjectionResult,
): void {
  const projectedIrBlocks = compiled.compilation.ir.blocks.filter(hasCompiledBlockContent);
  if (
    projectedIrBlocks.length !== projection.blocks.length ||
    compiled.contract.blocks.length !== projection.blocks.length ||
    compiled.paragraphs.length !== projection.blocks.length
  ) {
    throw new CompositionRefusalError('OVERFLOW_COMPILED_PROJECTION_MISMATCH');
  }
  for (let index = 0; index < projection.blocks.length; index++) {
    const projected = projection.blocks[index]!;
    const irBlock = projectedIrBlocks[index];
    const contractBlock = compiled.contract.blocks[index];
    const resolvedParagraph = compiled.paragraphs[index];
    if (
      !irBlock ||
      !contractBlock ||
      !resolvedParagraph ||
      irBlock.kind !== 'paragraph' ||
      irBlock.id !== projected.ledgerBlockId ||
      irBlock.sourceOrder !== projected.ledgerSourceOrder ||
      irBlock.text !== projected.text ||
      contractBlock.sourceBlockId !== projected.segmentBlockId ||
      contractBlock.orderIndex !== projected.orderIndex ||
      contractBlock.role !== projected.role ||
      contractBlock.text !== projected.text ||
      resolvedParagraph.text !== projected.text
    ) {
      throw new CompositionRefusalError('OVERFLOW_COMPILED_PROJECTION_MISMATCH');
    }
  }
}

export interface OverflowSafeCompositionResult {
  editorialReconciliation: ReturnType<typeof reconcileEditorialContent>;
  overflowLayoutJson: string;
  buffer: Buffer;
  outputSha256: string;
  sourceTextHash: string;
  frameAssignmentsHash: string;
  typographyHash: string;
  overflowLayoutSha256: string;
  orderedFrameIds: string[];
  totalPagesUsed: number;
  totalFramesUsed: number;
  paragraphCount: number;
  characterCount: number;
  producerBinding: {
    producer: 'overflow-safe-v1';
    implementationId: string;
    profileRef: CompositionProfileRef;
    sourceTextHash: string;
    frameAssignmentsHash: string;
    typographyHash: string;
    overflowLayoutSha256: string;
    orderedFrameIds: string[];
    totalPagesUsed: number;
    totalFramesUsed: number;
    paragraphCount: number;
    characterCount: number;
  };
  warnings: string[];
  structuralValidationReport: {
    status: 'passed';
    sourceSha256: string;
    outputSha256: string;
    sourceBytesPreserved: true;
    verifiedStories: string[];
    unchangedEntryCount: number;
    nativeLayoutVerified: false;
  };
}

export function buildOverflowSolverInitialFrame(input: {
  frameId: string;
  pageIndex?: number;
  pageId: string;
  spreadId: string;
  columnCount: number;
  columnGutterPt: number;
  frameBounds: PageLocalBounds;
  pageBounds: PageLocalBounds;
}) {
  const verifiedFrame = assertPageLocalBounds(input.frameBounds);
  const verifiedPage = assertPageLocalBounds(input.pageBounds);
  const frameWidthPt = Number((verifiedFrame.bounds.right - verifiedFrame.bounds.left).toFixed(4));
  const frameHeightPt = Number((verifiedFrame.bounds.bottom - verifiedFrame.bounds.top).toFixed(4));
  const pageWidthPt = Number((verifiedPage.bounds.right - verifiedPage.bounds.left).toFixed(4));
  const pageHeightPt = Number((verifiedPage.bounds.bottom - verifiedPage.bounds.top).toFixed(4));
  return {
    initialFrame: {
      frameId: input.frameId,
      pageIndex: input.pageIndex ?? 0,
      pageId: input.pageId,
      spreadId: input.spreadId,
      widthPt: frameWidthPt,
      heightPt: frameHeightPt,
      columnCount: input.columnCount,
      columnGutterPt: input.columnGutterPt,
      topPt: verifiedFrame.bounds.top,
      leftPt: verifiedFrame.bounds.left,
      pageBoundsPt: { ...verifiedPage.bounds },
    },
    pageBoundsPt: { ...verifiedPage.bounds },
    templatePageGeometry: {
      pageWidthPt,
      pageHeightPt,
      frameWidthPt,
      frameHeightPt,
      columnCount: input.columnCount,
      columnGutterPt: input.columnGutterPt,
    },
  };
}

export function resolveOverflowSafeInitialGeometry(
  report: IdmlInspectionReport,
  initialFrame: IdmlTextFrameRecord,
): {
  frameBounds: PageLocalBounds;
  pageBounds: PageLocalBounds;
  marginsPt: TypographyLockSpec['marginsPt'];
} {
  if (initialFrame.itemTransform !== undefined) {
    const frameTransformCheck = parseAffineTransform(initialFrame.itemTransform);
    if (frameTransformCheck.status !== 'resolved' || !isAxisAlignedTransform(frameTransformCheck.transform)) {
      throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM');
    }
  }
  const spread = report.spreads.find((candidate) => candidate.spreadId === initialFrame.spreadId);
  if (!initialFrame.pageId && spread && spread.pages.length === 1) {
    const onlyPage = spread.pages[0]!;
    if (onlyPage.itemTransform !== undefined) {
      const pageTransformCheck = parseAffineTransform(onlyPage.itemTransform);
      if (pageTransformCheck.status !== 'resolved' || !isAxisAlignedTransform(pageTransformCheck.transform)) {
        throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM');
      }
    }
  }
  if (!initialFrame.worldBounds || !initialFrame.pageId || !initialFrame.spreadId) {
    throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  }
  const page = spread?.pages.find((candidate) => candidate.pageId === initialFrame.pageId);
  if (!page?.rawBounds) {
    throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  }
  const adaptedFrame = adaptSpreadBoundsToPageLocal({
    frameSpreadBounds: tagBounds('spread-world', initialFrame.worldBounds),
    pageTransform: page.itemTransform,
    frameTransform: initialFrame.itemTransform,
  });
  if (adaptedFrame.status !== 'resolved') {
    throw new CompositionRefusalError(
      adaptedFrame.code === 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM'
        ? 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM'
        : 'OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE'
    );
  }
  if (!page.marginPreference) {
    throw new CompositionRefusalError('OVERFLOW_TEMPLATE_MARGINS_MISSING');
  }
  return {
    frameBounds: assertPageLocalBounds(adaptedFrame.bounds),
    pageBounds: assertPageLocalBounds(tagBounds('page-local', page.rawBounds)),
    marginsPt: {
      top: page.marginPreference.top,
      right: page.marginPreference.right,
      bottom: page.marginPreference.bottom,
      left: page.marginPreference.left,
    },
  };
}

export async function composeOverflowSafeV1(input: {
  request: IssueCompositionRequest;
  sourceIdmlBytes: Buffer;
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
}): Promise<OverflowSafeCompositionResult> {
  return withIdmlArchiveSessionScope(async () => {
  const { request, sourceIdmlBytes, article, sourceDocxBytes } = input;
  const reference = request.profileRef;
  if (request.producer !== 'overflow-safe-v1' || !reference) throw new CompositionRefusalError('COMPOSITION_PRODUCER_PROFILE_MISSING');
  const profile = resolveOverflowSafeProfile(reference);
  if (request.mode !== 'single' || request.articles.length !== 1) throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  const item = request.articles[0]!;
  const sourceDocxSha256 = sha256(sourceDocxBytes);
  if (
    item.articleId !== article.articleId ||
    item.docxFileId !== article.sourceFileId ||
    item.docxSha256 !== article.sourceSha256 ||
    sourceDocxSha256 !== article.sourceSha256 ||
    sourceDocxSha256 !== item.docxSha256
  ) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH');
  }
  const ledger = await buildDocxContentLedger(sourceDocxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: 'composition-source.docx',
  });
  const hasEndnoteContent =
    ledger.notes.some((note) => note.kind === 'endnote') ||
    ledger.blocks.some((block) => block.noteReferences.some((ref) => ref.kind === 'endnote')) ||
    article.segments.some(
      (segment) =>
        segment.role === 'endnote' ||
        segment.noteKind === 'endnote' ||
        segment.inlineFormatting.hasEndnoteRefs ||
        (segment.referencedEndnoteIds?.length ?? 0) > 0
    ) ||
    (article.lossAccounting.endnotesDetected ?? 0) > 0 ||
    (article.lossAccounting.unlinkedEndnotesCount ?? 0) > 0;
  if (hasEndnoteContent) {
    throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_DOCX_CONTENT:endnote');
  }
  if (ledger.accounting.unsupportedConstructCount > 0 || ledger.blocks.some((block) => block.kind !== 'paragraph')) {
    throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_DOCX_CONTENT');
  }
  const projection = projectDocxLedgerParagraphs(ledger.blocks);
  if (
    projection.blocks.length !== article.segments.length ||
    projection.blocks.some((projected, index) => {
      const segment = article.segments[index];
      return (
        !segment ||
        projected.segmentBlockId !== segment.sourceBlockId ||
        projected.orderIndex !== segment.orderIndex ||
        projected.role !== segment.role ||
        projected.text !== segment.text
      );
    })
  ) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH');
  }
  if (
    projection.blocks.length !== item.blocks.length ||
    projection.blocks.some(
      (projected, index) =>
        projected.segmentBlockId !== item.blocks[index]?.sourceBlockId ||
        projected.orderIndex !== item.blocks[index]?.orderIndex ||
        projected.role !== item.blocks[index]?.role
    )
  ) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH');
  }
  let compiled: ValidatedCompiledArticle;
  try {
    compiled = await validateAndResolveCompiledArticle({
      article,
      sourceDocxBytes,
      requested: item,
      capabilities: request.capabilities,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('COMPOSITION_BLOCK_LEDGER_MISMATCH:')) {
      throw new CompositionRefusalError('OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH');
    }
    throw error;
  }
  assertCompiledBlocksMatchProjection(compiled, projection);
  const blocks = projection.flowBlocks;

  const sourceSession = await inspectIdmlArchiveSession(sourceIdmlBytes, { fileId: request.idmlSourceFileId, fileName: 'composition-source.idml' });
  const report = sourceSession.report;
  if (report.sha256 !== request.idmlSourceSha256) throw new CompositionRefusalError('OVERFLOW_SOURCE_IDML_HASH_MISMATCH');
  const activeStory = report.stories.filter((candidate) => candidate.storyId === item.targetStoryId && candidate.isActive && candidate.storyContext === 'document-active');
  const story = activeStory.filter((candidate) => candidate.editSafety === 'safe-editable');
  const activeFrames = report.textFrames.filter((frame) => frame.parentStoryId === item.targetStoryId && frame.isVisible && frame.spreadType === 'document-spread');
  if (activeStory.length === 1 && activeFrames.length > 0 && story.length !== 1) {
    for (const candidateFrame of activeFrames) {
      if (candidateFrame.itemTransform !== undefined) {
        const frameTransformCheck = parseAffineTransform(candidateFrame.itemTransform);
        if (frameTransformCheck.status !== 'resolved' || !isAxisAlignedTransform(frameTransformCheck.transform)) {
          throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM');
        }
      }
      const candidateSpread = report.spreads.find((candidate) => candidate.spreadId === candidateFrame.spreadId);
      const candidatePages = candidateFrame.pageId
        ? candidateSpread?.pages.filter((candidate) => candidate.pageId === candidateFrame.pageId) ?? []
        : candidateSpread?.pages ?? [];
      if (candidatePages.some((candidatePage) => {
        if (candidatePage.itemTransform === undefined) return false;
        const pageTransformCheck = parseAffineTransform(candidatePage.itemTransform);
        return pageTransformCheck.status !== 'resolved' || !isAxisAlignedTransform(pageTransformCheck.transform);
      })) {
        throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM');
      }
    }
  }
  const sourceChain = analyzeStoryFlows(report).find((f) => f.storyId === item.targetStoryId);
  if (story.length !== 1 || !sourceChain || sourceChain.status !== 'verified-structural-chain' ||
      !activeFrames.length || activeFrames.length !== sourceChain.orderedFrameIds.length ||
      activeFrames.length !== story[0].referencedByFrameIds.length) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  const mapXml = sourceSession.entries.get('designmap.xml');
  if (!mapXml) throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
  const doc = parseSafeXml<Array<{ Document?: Array<{ 'idPkg:Spread'?: unknown; ':@'?: Record<string, string> }> }>>(
    mapXml.buffer, 'designmap.xml', { preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_' });
  const registered = doc.flatMap((root) => root.Document ?? []).filter((n) => n['idPkg:Spread'] !== undefined)
    .map((n) => n[':@']?.['@_src']);
  const spreads = report.spreads.filter((s) => s.spreadType === 'document-spread');
  if (!registered.length || registered.length !== spreads.length || new Set(registered).size !== registered.length) {
    throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
  }
  const pages = registered.flatMap((path) => {
    const spread = spreads.find((s) => s.filePath === path);
    if (!spread) throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
    return spread.pages.map((page) => ({ page, spreadId: spread.spreadId }));
  });
  if (pages.length !== report.counts.pages || new Set(pages.map((entry) => entry.page.pageId)).size !== pages.length) {
    throw new CompositionRefusalError('OVERFLOW_PAGE_ORDER_UNAVAILABLE');
  }
  let previousPage = -1;
  const resolvedInitialFrames = sourceChain.orderedFrameIds.map((frameId) => {
    const frame = activeFrames.find((f) => f.frameId === frameId);
    if (!frame) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    const resolvedGeometry = resolveOverflowSafeInitialGeometry(report, frame);
    const pageIndex = pages.findIndex((p) => p.page.pageId === frame.pageId && p.spreadId === frame.spreadId);
    if (!frame.parentStoryResolved || frame.nestingDepth || frame.resolutionConfidence !== 'exact' ||
        pageIndex < previousPage) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    const solverGeometry = buildOverflowSolverInitialFrame({
      frameId: frame.frameId,
      pageIndex,
      pageId: frame.pageId!,
      spreadId: frame.spreadId,
      columnCount: frame.columnCount ?? 1,
      columnGutterPt: profile.geometry.columnGutterPt,
      frameBounds: resolvedGeometry.frameBounds,
      pageBounds: resolvedGeometry.pageBounds,
    });
    if (solverGeometry.initialFrame.widthPt <= 0 || solverGeometry.initialFrame.heightPt <= 0 ||
        solverGeometry.templatePageGeometry.pageWidthPt <= 0 || solverGeometry.templatePageGeometry.pageHeightPt <= 0) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    previousPage = pageIndex;
    return { resolvedGeometry, solverGeometry };
  });
  const initialFrames = resolvedInitialFrames.map((entry) => entry.solverGeometry.initialFrame);
  const firstResolved = resolvedInitialFrames[0]!;
  const { marginPolicy: _marginPolicy, ...profileTypography } = profile.typography;
  const typography: TypographyLockSpec = {
    ...profileTypography,
    marginsPt: { ...firstResolved.resolvedGeometry.marginsPt },
    insetPt: { ...profile.typography.insetPt },
  };
  const layout = solveOverflowLayout({
    storyId: item.targetStoryId, blocks,
    initialFrames,
    typography, existingTotalPageCount: report.counts.pages, pageBoundsPt: firstResolved.solverGeometry.pageBoundsPt,
    planRevision: request.planVersion, sourceDocumentSha256: request.idmlSourceSha256,
    policy: { allowFrameExpansion: profile.geometry.allowFrameExpansion, allowPageExpansion: profile.geometry.allowPageExpansion,
      maxContinuationFrames: profile.geometry.maxContinuationFrames, maxContinuationPages: profile.geometry.maxContinuationPages,
      targetPageBudget: profile.geometry.targetPageBudget,
      templatePageGeometry: firstResolved.solverGeometry.templatePageGeometry },
  });
  if (layout.status !== 'fit' || layout.hasOverset || !layout.fidelityCheck.exactMatch || !layout.typographyCheck.unchanged || layout.threadCheck.status !== 'verified-structural-chain') {
    throw new CompositionRefusalError(`OVERFLOW_LAYOUT_REFUSED:${layout.diagnostics.map((entry) => entry.code).join(',') || layout.status}`);
  }
  const sourceFlow = analyzeStoryFlows(report).find((entry) => entry.storyId === item.targetStoryId);
  if (!sourceFlow || sourceFlow.status !== 'verified-structural-chain' || sourceFlow.orderedFrameIds.length !== initialFrames.length ||
      initialFrames.some((frame, i) => layout.binding.orderedFrameIds[i] !== frame.frameId)) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  const paragraphStyleIds = new Set(report.styles.filter((style) => style.kind === 'paragraph').map((style) => style.styleId));
  const characterStyleIds = new Set(report.styles.filter((style) => style.kind === 'character').map((style) => style.styleId));
  for (const block of blocks) {
    const mapping = resolveIssueCompositionStyleMapping(item.roleStyleMappings, block);
    if (!mapping?.paragraphStyleId || !paragraphStyleIds.has(mapping.paragraphStyleId) ||
        (mapping.characterStyleId !== undefined && !characterStyleIds.has(mapping.characterStyleId))) {
      throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${block.role}`);
    }
  }
  for (const resolvedParagraph of compiled.paragraphs) {
    if (!paragraphStyleIds.has(resolvedParagraph.paragraphStyleId)) {
      throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${resolvedParagraph.paragraphStyleId}`);
    }
    if (resolvedParagraph.characterStyleId !== undefined && !characterStyleIds.has(resolvedParagraph.characterStyleId)) {
      throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${resolvedParagraph.characterStyleId}`);
    }
    for (const run of resolvedParagraph.characterRuns ?? []) {
      if (run.characterStyleId !== undefined && !characterStyleIds.has(run.characterStyleId)) {
        throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${run.characterStyleId}`);
      }
    }
  }
  const composed = await composeMultiFrameIdmlFromOverflowLayout(sourceIdmlBytes, layout, {
    expectedStoryId: item.targetStoryId, expectedSourceTextHash: layout.binding.sourceTextHash,
    expectedPlanRevision: request.planVersion, expectedSourceDocumentSha256: request.idmlSourceSha256,
    expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
    resolveBlockStyle: (block) => {
      const resolvedParagraph = compiled.paragraphs[block.orderIndex];
      if (!resolvedParagraph) throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_MISSING:${block.role}`);
      return {
        paragraphStyleId: resolvedParagraph.paragraphStyleId,
        ...(resolvedParagraph.characterStyleId ? { characterStyleId: resolvedParagraph.characterStyleId } : {}),
        ...(resolvedParagraph.characterRuns ? { characterRuns: resolvedParagraph.characterRuns } : {}),
      };
    },
  });
  const outputSession = await inspectIdmlArchiveSession(composed.buffer, { fileId: 'composition-output', fileName: 'composition-output.idml' });
  const outputReport = outputSession.report;
  const outStory = outputReport.stories.filter((candidate) => candidate.storyId === item.targetStoryId && candidate.isActive && candidate.storyContext === 'document-active' && candidate.editSafety === 'safe-editable');
  const outputFlow = analyzeStoryFlows(outputReport).find((entry) => entry.storyId === item.targetStoryId);
  if (outStory.length !== 1 || !outputFlow || outputFlow.status !== 'verified-structural-chain' ||
      initialFrames.some((frame, i) => outputFlow.orderedFrameIds[i] !== frame.frameId) ||
      outputFlow.orderedFrameIds.length !== layout.totalFramesUsed || outputFlow.pageIds.length !== layout.totalPagesUsed) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_THREAD_QC_FAILED');
  }
  const outputStoryXml = outputSession.entries.get(outStory[0]!.filePath)?.buffer.toString('utf8');
  if (outputStoryXml === undefined) throw new CompositionRefusalError('OVERFLOW_OUTPUT_STORY_ENTRY_MISSING');
  const paragraphs = extractStoryParagraphsFromXml(outputStoryXml);
  const expectedText = blocks.map((block) => block.text.replace(/\r\n?|\n/g, '\u2028')).join('');
  const actualText = paragraphs.map((paragraph) => paragraph.text).join('');
  const expectedStyles = compiled.paragraphs.map((paragraph) => paragraph.paragraphStyleId);
  if (paragraphs.length !== blocks.length || actualText !== expectedText ||
      paragraphs.some((paragraph, index) => paragraph.paragraphStyleId !== expectedStyles[index])) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED');
  }
  for (let index = 0; index < compiled.paragraphs.length; index++) {
    const expectedParagraph = compiled.paragraphs[index]!;
    const actualParagraph = paragraphs[index]!;
    if (expectedParagraph.characterRuns && expectedParagraph.characterRuns.length > 0) {
      const expectedRuns = expectedParagraph.characterRuns.map((run) => ({
        text: run.text.replace(/\r\n?|\n/g, '\u2028'),
        characterStyleId: run.characterStyleId ?? expectedParagraph.characterStyleId,
      }));
      const actualRuns = (actualParagraph.characterRuns ?? [{
        text: actualParagraph.text,
        characterStyleId: actualParagraph.characterStyleId,
      }]).map((run) => ({
        text: run.text,
        characterStyleId: run.characterStyleId,
      }));
      if (JSON.stringify(actualRuns) !== JSON.stringify(expectedRuns)) {
        throw new CompositionRefusalError('OVERFLOW_OUTPUT_RUN_FIDELITY_FAILED');
      }
    }
  }
  const qcReport = await validateIssueCompositionOutput(
    sourceIdmlBytes,
    composed.buffer,
    [{ storyId: item.targetStoryId, paragraphs: compiled.paragraphs }],
    { allowLayoutSpreadChanges: true, sourceSession, outputSession },
  );
  const unchangedEntryCount = qcReport.unchangedEntryCount;
  const overflowLayoutSha256 = sha256(JSON.stringify(layout));
  const paragraphCount = paragraphs.length;
  const characterCount = actualText.length;
  const producerBinding: OverflowSafeCompositionResult['producerBinding'] = {
    producer: 'overflow-safe-v1', implementationId: profile.implementationId, profileRef: { ...reference },
    sourceTextHash: layout.binding.sourceTextHash, frameAssignmentsHash: layout.binding.frameAssignmentsHash,
    typographyHash: layout.binding.typographyHash, overflowLayoutSha256, orderedFrameIds: [...layout.binding.orderedFrameIds],
    totalPagesUsed: layout.totalPagesUsed, totalFramesUsed: layout.totalFramesUsed, paragraphCount, characterCount,
  };
  return {
    editorialReconciliation: reconcileEditorialContent([compiled], outputSession),
    overflowLayoutJson: JSON.stringify(layout),
    buffer: composed.buffer, outputSha256: composed.outputSha256,
    sourceTextHash: layout.binding.sourceTextHash, frameAssignmentsHash: layout.binding.frameAssignmentsHash,
    typographyHash: layout.binding.typographyHash, overflowLayoutSha256,
    orderedFrameIds: [...layout.binding.orderedFrameIds], totalPagesUsed: layout.totalPagesUsed,
    totalFramesUsed: layout.totalFramesUsed, paragraphCount, characterCount, producerBinding,
    warnings: [...composed.warnings, 'Approximate structural output only; native layout and overset were not measured.'],
    structuralValidationReport: { status: 'passed', sourceSha256: request.idmlSourceSha256, outputSha256: composed.outputSha256,
      sourceBytesPreserved: true, verifiedStories: [item.targetStoryId], unchangedEntryCount,
      nativeLayoutVerified: false },
  };
  });
}
