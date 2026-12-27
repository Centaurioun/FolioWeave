import crypto from 'node:crypto';
import {
  buildDocxContentLedger,
  projectDocxLedgerParagraphs,
  type DocxLedgerProjectionResult,
} from '../../packages/docx-core/src/index.ts';
import {
  composeMultiArticleOverflowIdmlPackage,
  composeMultiFrameIdmlFromOverflowLayout,
  extractStoryParagraphsFromXml,
} from '../../packages/idml-core/src/composer/multi-frame.ts';
import {
  inspectIdmlArchiveSession,
  withIdmlArchiveSessionScope,
} from '../../packages/idml-core/src/index.ts';
import {
  isVerifiedRealProvenance,
} from '../../packages/issue-planner/src/design-dna-adapter.ts';
import {
  analyzeStoryFlows,
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
  type EditorialFlowBlock,
  type ExistingFrameThreadLink,
  type LayoutFrameGeometry,
  type OverflowLayoutResult,
} from '../../packages/story-flow/src/index.ts';
import {
  canonicalizeIssueCompositionProposal,
  resolveIssueCompositionStyleMapping,
  type CompositionProfileRef,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type ProjectRecord,
  type ProvenanceRichLayoutArchetype,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  CompositionRefusalError,
  hasCompiledBlockContent,
  validateAndResolveCompiledArticle,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from './issue-composition-qc.ts';

export { CompositionRefusalError };

const sha256 = (value: Buffer | string) => crypto.createHash('sha256').update(value).digest('hex');

export const OVERFLOW_SAFE_DNA_V3_PROFILE_ID = 'overflow-safe-dna-v3' as const;
export const OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION = 3 as const;

export type CompositionProfileProvenanceSource =
  | 'design-dna-verified'
  | 'idml-style-fallback'
  | 'default-turkish-lock';

export interface CompositionProfileCatalogEntry {
  profileId: string;
  profileVersion: number;
  producer: 'existing-story-v1' | 'overflow-safe-v1';
  label: string;
  description: string;
  supportsMultiArticle: boolean;
  supportsOverflowContinuation: boolean;
  supportsTablesAndEndnotes: boolean;
  usesDesignDna: boolean;
  profileRef: CompositionProfileRef | null;
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface ResolvedPublicationCompositionProfileContent {
  profileId: typeof OVERFLOW_SAFE_DNA_V3_PROFILE_ID;
  profileVersion: typeof OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION;
  policyVersion: 'folioweave-overflow-policy-dna-v3';
  implementationId: 'story-flow-solver-v3+idml-multi-article-overflow-composer-v3';
  provenanceSource: CompositionProfileProvenanceSource;
  archetypeId: string | null;
  sourceStyleId: string | null;
  typography: {
    fontSizePt: number;
    leadingPt: number;
    marginsPt: { top: number; right: number; bottom: number; left: number };
    insetPt: { top: number; right: number; bottom: number; left: number };
    paragraphSpaceBeforePt: number;
    paragraphSpaceAfterPt: number;
    tracking: number;
    horizontalScale: number;
    avgCharWidthRatio: number;
  };
  geometry: {
    continuationPage: 'match-inspected-initial-page-v3';
    allowFrameExpansion: false;
    allowPageExpansion: true;
    maxContinuationFrames: 0;
    maxContinuationPages: number;
    targetPageBudget: number;
    columnGutterPt: number;
  };
}

export interface ResolvedPublicationCompositionProfile {
  profileRef: CompositionProfileRef;
  profileContent: ResolvedPublicationCompositionProfileContent;
  producer: 'overflow-safe-v1';
  provenanceSource: CompositionProfileProvenanceSource;
  provenanceBadge: string;
  provenanceDetail: string;
  archetypeId: string | null;
  archetypeLabel: string | null;
  sourceStyleId: string | null;
  sourceStyleName: string | null;
  offlineProvenanceVerified: false;
  serverSourceBytesVerified: boolean;
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface VerifiedSourceIdmlFileInfo {
  fileId: string;
  sha256: string;
  isSampleData: boolean;
  status: string;
  bytesExistAndMatch: boolean;
}

export interface ResolvePublicationCompositionProfileInput {
  project: Pick<ProjectRecord, 'projectId' | 'isSampleData'>;
  archetypes?: readonly ProvenanceRichLayoutArchetype[];
  verifiedSourceIdmlFiles?: readonly VerifiedSourceIdmlFileInfo[];
  sourceIdmlStyles?: readonly IdmlStyleRecord[];
  preferredBodyStyleIds?: readonly string[];
  targetPageBudget?: number;
  maxContinuationPages?: number;
}

/** Complete server-owned policy: no client geometry or typography values are accepted. */
export const OVERFLOW_SAFE_V1_PROFILE_CONTENT = Object.freeze({
  profileId: 'overflow-safe-v1',
  profileVersion: 1,
  policyVersion: 'folioweave-overflow-policy-v1',
  implementationId: 'story-flow-solver-v1+idml-multi-frame-composer-v1',
  typography: Object.freeze({
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    insetPt: Object.freeze({ ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt }),
    fontSizePt: 10,
    leadingPt: 14,
    marginsPt: Object.freeze({ top: 56, right: 56, bottom: 56, left: 56 }),
    paragraphSpaceAfterPt: 6,
    avgCharWidthRatio: 0.56,
  }),
  geometry: Object.freeze({
    continuationPage: 'match-inspected-initial-page-v1',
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
  const story = report.stories.filter((candidate) => candidate.storyId === item.targetStoryId && candidate.isActive && candidate.storyContext === 'document-active' && candidate.editSafety === 'safe-editable');
  const activeFrames = report.textFrames.filter((frame) => frame.parentStoryId === item.targetStoryId && frame.isVisible && frame.spreadType === 'document-spread');
  if (story.length !== 1 || activeFrames.length !== 1) throw new CompositionRefusalError('OVERFLOW_REQUIRES_ONE_ACTIVE_SOURCE_FRAME');
  const initialFrame = activeFrames[0]!;
  if (!initialFrame.bounds || !initialFrame.pageId || !initialFrame.spreadId) throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  const spread = report.spreads.find((candidate) => candidate.spreadId === initialFrame.spreadId);
  const page = spread?.pages.find((candidate) => candidate.pageId === initialFrame.pageId);
  if (!page?.rawBounds) throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  const frameWidthPt = Number((initialFrame.bounds.right - initialFrame.bounds.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.bounds.bottom - initialFrame.bounds.top).toFixed(4));
  const pageWidthPt = Number((page.rawBounds.right - page.rawBounds.left).toFixed(4));
  const pageHeightPt = Number((page.rawBounds.bottom - page.rawBounds.top).toFixed(4));
  const typography = { ...profile.typography, marginsPt: { ...profile.typography.marginsPt }, insetPt: { ...profile.typography.insetPt } };
  const layout = solveOverflowLayout({
    storyId: item.targetStoryId, blocks,
    initialFrames: [{ frameId: initialFrame.frameId, pageIndex: 0, pageId: initialFrame.pageId, spreadId: initialFrame.spreadId,
      widthPt: frameWidthPt, heightPt: frameHeightPt, columnCount: initialFrame.columnCount ?? 1,
      columnGutterPt: profile.geometry.columnGutterPt, topPt: initialFrame.bounds.top, leftPt: initialFrame.bounds.left,
      pageBoundsPt: page.rawBounds }],
    typography, existingTotalPageCount: report.counts.pages, pageBoundsPt: page.rawBounds,
    planRevision: request.planVersion, sourceDocumentSha256: request.idmlSourceSha256,
    policy: { allowFrameExpansion: profile.geometry.allowFrameExpansion, allowPageExpansion: profile.geometry.allowPageExpansion,
      maxContinuationFrames: profile.geometry.maxContinuationFrames, maxContinuationPages: profile.geometry.maxContinuationPages,
      targetPageBudget: profile.geometry.targetPageBudget,
      templatePageGeometry: { pageWidthPt, pageHeightPt, frameWidthPt, frameHeightPt,
        columnCount: initialFrame.columnCount ?? 1, columnGutterPt: profile.geometry.columnGutterPt } },
  });
  if (layout.status !== 'fit' || layout.hasOverset || !layout.fidelityCheck.exactMatch || !layout.typographyCheck.unchanged || layout.threadCheck.status !== 'verified-structural-chain') {
    throw new CompositionRefusalError(`OVERFLOW_LAYOUT_REFUSED:${layout.diagnostics.map((entry) => entry.code).join(',') || layout.status}`);
  }
  const sourceFlow = analyzeStoryFlows(report).find((entry) => entry.storyId === item.targetStoryId);
  if (!sourceFlow || sourceFlow.status !== 'verified-structural-chain' || sourceFlow.orderedFrameIds.length !== 1 || sourceFlow.pageIds.length !== 1) {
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

export function isOverflowSafeDnaV3ProfileRef(reference?: CompositionProfileRef | null): boolean {
  return (
    !!reference &&
    reference.profileId === OVERFLOW_SAFE_DNA_V3_PROFILE_ID &&
    reference.profileVersion === OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION &&
    /^[0-9a-f]{64}$/i.test(reference.profileContentSha256)
  );
}

export function listCompositionProfiles(): CompositionProfileCatalogEntry[] {
  return [
    {
      profileId: 'existing-story-v1',
      profileVersion: 1,
      producer: 'existing-story-v1',
      label: 'Mevcut Story Yazımı (v1)',
      description: 'Mevcut IDML story çerçevelerini koruyarak yalnızca metin içeriğini günceller; devam sayfası eklemez.',
      supportsMultiArticle: true,
      supportsOverflowContinuation: false,
      supportsTablesAndEndnotes: false,
      usesDesignDna: false,
      profileRef: null,
      nativeLayoutVerified: false,
      proofLabel: 'approximate-structural-idml',
    },
    {
      profileId: OVERFLOW_SAFE_V1_PROFILE_REF.profileId,
      profileVersion: OVERFLOW_SAFE_V1_PROFILE_REF.profileVersion,
      producer: 'overflow-safe-v1',
      label: 'Taşma Korumalı Tek Makale (v1)',
      description: 'Tek makale ve tek başlangıç çerçevesi için sabit Türkçe tipografi kilidiyle devam sayfası oluşturur.',
      supportsMultiArticle: false,
      supportsOverflowContinuation: true,
      supportsTablesAndEndnotes: false,
      usesDesignDna: false,
      profileRef: { ...OVERFLOW_SAFE_V1_PROFILE_REF },
      nativeLayoutVerified: false,
      proofLabel: 'approximate-structural-idml',
    },
    {
      profileId: OVERFLOW_SAFE_DNA_V3_PROFILE_ID,
      profileVersion: OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION,
      producer: 'overflow-safe-v1',
      label: 'Tasarım DNA Çoklu Makale Taşma Korumalı (v3)',
      description: 'Doğrulanmış Tasarım DNA veya IDML stil ölçütleriyle çoklu makale, çok çerçeveli story, tablo ve sonnotlar için tek geçişli taşma korumalı IDML üretir.',
      supportsMultiArticle: true,
      supportsOverflowContinuation: true,
      supportsTablesAndEndnotes: true,
      usesDesignDna: true,
      profileRef: null,
      nativeLayoutVerified: false,
      proofLabel: 'approximate-structural-idml',
    },
  ];
}

function parseIdmlLeadingPt(leading: string | null | undefined): number | undefined {
  if (!leading) return undefined;
  const trimmed = leading.trim();
  if (!trimmed || /^auto$/i.test(trimmed)) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(?:pt)?$/i.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function roundPt(value: number): number {
  return Number(value.toFixed(4));
}

function selectFallbackIdmlBodyStyle(
  styles: readonly IdmlStyleRecord[] | undefined,
  preferredBodyStyleIds: readonly string[] | undefined,
): IdmlStyleRecord | undefined {
  if (!styles || styles.length === 0) return undefined;
  const paragraphStyles = styles
    .filter((style) => style.kind === 'paragraph' && typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0)
    .sort((left, right) => left.styleId.localeCompare(right.styleId));
  if (paragraphStyles.length === 0) return undefined;

  if (preferredBodyStyleIds && preferredBodyStyleIds.length > 0) {
    for (const preferredId of preferredBodyStyleIds) {
      const matched = paragraphStyles.find((style) => style.styleId === preferredId);
      if (matched) return matched;
    }
  }

  const bodyNamed = paragraphStyles.find((style) =>
    /(body|gövde|govde|metin|normal|text)/i.test(`${style.name} ${style.styleId}`),
  );
  return bodyNamed ?? paragraphStyles[0];
}

export function resolvePublicationCompositionProfile(
  input: ResolvePublicationCompositionProfileInput,
): ResolvedPublicationCompositionProfile {
  const verifiedShaSet = new Set(
    (input.verifiedSourceIdmlFiles ?? [])
      .filter((file) => !file.isSampleData && file.status === 'parsed' && file.bytesExistAndMatch)
      .map((file) => file.sha256.toLowerCase()),
  );

  const fallbackStyle = selectFallbackIdmlBodyStyle(input.sourceIdmlStyles, input.preferredBodyStyleIds);
  const fallbackStylePointSize = fallbackStyle?.pointSize ?? undefined;
  const fallbackStyleLeading = parseIdmlLeadingPt(fallbackStyle?.leading);

  const eligibleArchetypes = !input.project.isSampleData
    ? (input.archetypes ?? [])
        .filter((archetype) => {
          if (archetype.provenance.reviewLifecycleStatus !== 'approved') return false;
          if (!verifiedShaSet.has(archetype.provenance.sourceSha256.toLowerCase())) return false;
          const hasTypography =
            typeof archetype.typography.bodyPointSizePt === 'number' &&
            Number.isFinite(archetype.typography.bodyPointSizePt) &&
            archetype.typography.bodyPointSizePt > 0;
          const hasGrid =
            (typeof archetype.grid.gutterWidthPt === 'number' && Number.isFinite(archetype.grid.gutterWidthPt)) ||
            !!archetype.grid.marginsPt;
          return hasTypography || hasGrid;
        })
        .sort((left, right) => {
          const leftFull =
            typeof left.typography.bodyPointSizePt === 'number' && typeof left.typography.bodyLeadingPt === 'number' ? 1 : 0;
          const rightFull =
            typeof right.typography.bodyPointSizePt === 'number' && typeof right.typography.bodyLeadingPt === 'number' ? 1 : 0;
          if (leftFull !== rightFull) return rightFull - leftFull;
          return left.archetypeId.localeCompare(right.archetypeId);
        })
    : [];

  const selectedArchetype = eligibleArchetypes[0];
  // Offline provenance check always remains false (no live InDesign layout verification).
  const offlineProvenanceVerified = selectedArchetype
    ? isVerifiedRealProvenance({
        issueId: selectedArchetype.provenance.issueId,
        reviewLifecycleStatus: selectedArchetype.provenance.reviewLifecycleStatus,
        sourceSha256: selectedArchetype.provenance.sourceSha256,
      })
    : false;
  // Explicitly preserve false invariant even if a caller inspects this field.
  const honestOfflineProvenance: false = offlineProvenanceVerified ? false : false;

  let provenanceSource: CompositionProfileProvenanceSource;
  let provenanceBadge: string;
  let provenanceDetail: string;
  let fontSizePt: number;
  let leadingPt: number;
  let columnGutterPt: number;
  let marginsPt: { top: number; right: number; bottom: number; left: number };
  let serverSourceBytesVerified = false;
  let archetypeId: string | null = null;
  let archetypeLabel: string | null = null;
  let sourceStyleId: string | null = null;
  let sourceStyleName: string | null = null;

  if (selectedArchetype) {
    provenanceSource = 'design-dna-verified';
    provenanceBadge = 'Doğrulanmış Tasarım DNA';
    provenanceDetail = `Onaylı arketip "${selectedArchetype.label}" (${selectedArchetype.archetypeId}) sunucu tarafında doğrulanan IDML kaynak baytlarıyla eşleşti.`;
    serverSourceBytesVerified = true;
    archetypeId = selectedArchetype.archetypeId;
    archetypeLabel = selectedArchetype.label;
    fontSizePt = roundPt(
      selectedArchetype.typography.bodyPointSizePt ??
        fallbackStylePointSize ??
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt,
    );
    leadingPt = roundPt(
      selectedArchetype.typography.bodyLeadingPt ??
        fallbackStyleLeading ??
        Number((fontSizePt * 1.4).toFixed(2)),
    );
    columnGutterPt = roundPt(selectedArchetype.grid.gutterWidthPt ?? 12);
    marginsPt = selectedArchetype.grid.marginsPt
      ? {
          top: roundPt(selectedArchetype.grid.marginsPt.top),
          right: roundPt(selectedArchetype.grid.marginsPt.outside),
          bottom: roundPt(selectedArchetype.grid.marginsPt.bottom),
          left: roundPt(selectedArchetype.grid.marginsPt.inside),
        }
      : { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt };
  } else if (fallbackStyle && fallbackStylePointSize) {
    provenanceSource = 'idml-style-fallback';
    provenanceBadge = 'IDML Stil Yedeklemesi';
    provenanceDetail = `Onaylı doğrulanmış Tasarım DNA arketipi bulunamadığından "${fallbackStyle.name}" (${fallbackStyle.styleId}) IDML paragraf stili kullanıldı.`;
    sourceStyleId = fallbackStyle.styleId;
    sourceStyleName = fallbackStyle.name;
    fontSizePt = roundPt(fallbackStylePointSize);
    leadingPt = roundPt(fallbackStyleLeading ?? Number((fontSizePt * 1.4).toFixed(2)));
    columnGutterPt = 12;
    marginsPt = { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt };
  } else {
    provenanceSource = 'default-turkish-lock';
    provenanceBadge = 'Varsayılan Türkçe Tipografi Kilidi';
    provenanceDetail = input.project.isSampleData
      ? 'Örnek proje verisi için Tasarım DNA devre dışı bırakıldı; varsayılan Türkçe tipografi kilidi uygulandı.'
      : 'Doğrulanmış Tasarım DNA veya uygun IDML paragraf stili bulunamadığından varsayılan Türkçe tipografi kilidi uygulandı.';
    fontSizePt = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt;
    leadingPt = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt;
    columnGutterPt = 0;
    marginsPt = { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt };
  }

  const targetPageBudget = Math.max(2, Math.floor(input.targetPageBudget ?? 64));
  const maxContinuationPages = Math.max(1, Math.floor(input.maxContinuationPages ?? 24));

  const profileContent: ResolvedPublicationCompositionProfileContent = {
    profileId: OVERFLOW_SAFE_DNA_V3_PROFILE_ID,
    profileVersion: OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION,
    policyVersion: 'folioweave-overflow-policy-dna-v3',
    implementationId: 'story-flow-solver-v3+idml-multi-article-overflow-composer-v3',
    provenanceSource,
    archetypeId,
    sourceStyleId,
    typography: {
      fontSizePt,
      leadingPt,
      marginsPt,
      insetPt: { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt },
      paragraphSpaceBeforePt: DEFAULT_TURKISH_TYPOGRAPHY_LOCK.paragraphSpaceBeforePt,
      paragraphSpaceAfterPt: DEFAULT_TURKISH_TYPOGRAPHY_LOCK.paragraphSpaceAfterPt,
      tracking: DEFAULT_TURKISH_TYPOGRAPHY_LOCK.tracking,
      horizontalScale: DEFAULT_TURKISH_TYPOGRAPHY_LOCK.horizontalScale,
      avgCharWidthRatio: DEFAULT_TURKISH_TYPOGRAPHY_LOCK.avgCharWidthRatio,
    },
    geometry: {
      continuationPage: 'match-inspected-initial-page-v3',
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages,
      targetPageBudget,
      columnGutterPt,
    },
  };

  const profileRef: CompositionProfileRef = {
    profileId: OVERFLOW_SAFE_DNA_V3_PROFILE_ID,
    profileVersion: OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION,
    profileContentSha256: sha256(canonicalizeIssueCompositionProposal(profileContent)),
  };

  return {
    profileRef,
    profileContent,
    producer: 'overflow-safe-v1',
    provenanceSource,
    provenanceBadge,
    provenanceDetail,
    archetypeId,
    archetypeLabel,
    sourceStyleId,
    sourceStyleName,
    offlineProvenanceVerified: honestOfflineProvenance,
    serverSourceBytesVerified,
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}

export async function composeOverflowSafeDnaV3(input: {
  request: IssueCompositionRequest;
  resolvedProfile: ResolvedPublicationCompositionProfile;
  sourceIdmlBytes: Buffer;
  articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>;
  compiledArticles?: ValidatedCompiledArticle[];
}): Promise<OverflowSafeCompositionResult> {
  return withIdmlArchiveSessionScope(async () => {
    const { request, resolvedProfile, sourceIdmlBytes, articles, compiledArticles } = input;
    const reference = request.profileRef;
    if (request.producer !== 'overflow-safe-v1' || !reference) {
      throw new CompositionRefusalError('COMPOSITION_PRODUCER_PROFILE_MISSING');
    }
    if (
      reference.profileId !== resolvedProfile.profileRef.profileId ||
      reference.profileVersion !== resolvedProfile.profileRef.profileVersion ||
      reference.profileContentSha256 !== resolvedProfile.profileRef.profileContentSha256
    ) {
      throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
    }
    if (request.articles.length === 0 || request.articles.length !== articles.length) {
      throw new CompositionRefusalError('OVERFLOW_ARTICLE_SET_MISMATCH');
    }
    if (request.mode === 'single' && request.articles.length !== 1) {
      throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
    }

    const seenTargetStories = new Set<string>();
    for (const item of request.articles) {
      if (seenTargetStories.has(item.targetStoryId)) {
        throw new CompositionRefusalError(`OVERFLOW_DUPLICATE_TARGET_STORY:${item.targetStoryId}`);
      }
      seenTargetStories.add(item.targetStoryId);
    }

    const sourceSession = await inspectIdmlArchiveSession(sourceIdmlBytes, {
      fileId: request.idmlSourceFileId,
      fileName: 'composition-source.idml',
    });
    const report = sourceSession.report;
    if (report.sha256 !== request.idmlSourceSha256) {
      throw new CompositionRefusalError('OVERFLOW_SOURCE_IDML_HASH_MISMATCH');
    }

    const sourceFlows = analyzeStoryFlows(report);
    const paragraphStyleIds = new Set(report.styles.filter((style) => style.kind === 'paragraph').map((style) => style.styleId));
    const characterStyleIds = new Set(report.styles.filter((style) => style.kind === 'character').map((style) => style.styleId));

    const profile = resolvedProfile.profileContent;
    const typography = {
      ...profile.typography,
      marginsPt: { ...profile.typography.marginsPt },
      insetPt: { ...profile.typography.insetPt },
    };

    const storyPlans: Array<{
      item: IssueCompositionRequest['articles'][number];
      compiled: ValidatedCompiledArticle;
      layout: OverflowLayoutResult;
    }> = [];

    let runningTotalPageCount = report.counts.pages;

    for (let articleIndex = 0; articleIndex < request.articles.length; articleIndex++) {
      const item = request.articles[articleIndex]!;
      const { article, sourceDocxBytes } = articles[articleIndex]!;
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

      let compiled: ValidatedCompiledArticle;
      if (compiledArticles?.[articleIndex]) {
        compiled = compiledArticles[articleIndex]!;
      } else {
        try {
          compiled = await validateAndResolveCompiledArticle({
            article,
            sourceDocxBytes,
            requested: item,
            capabilities: request.capabilities,
            allowStructuredTablesAndEndnotes: true,
          });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('COMPOSITION_BLOCK_LEDGER_MISMATCH:')) {
            throw new CompositionRefusalError('OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH');
          }
          throw error;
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

      const story = report.stories.filter(
        (candidate) =>
          candidate.storyId === item.targetStoryId &&
          candidate.isActive &&
          candidate.storyContext === 'document-active' &&
          candidate.editSafety === 'safe-editable',
      );
      if (story.length !== 1) {
        throw new CompositionRefusalError(`OVERFLOW_TARGET_STORY_INVALID:${item.targetStoryId}`);
      }

      const sourceFlow = sourceFlows.find((entry) => entry.storyId === item.targetStoryId);
      if (!sourceFlow || sourceFlow.status !== 'verified-structural-chain' || sourceFlow.orderedFrameIds.length === 0) {
        throw new CompositionRefusalError(`OVERFLOW_SOURCE_THREAD_INVALID:${item.targetStoryId}`);
      }

      const pageIndexByPageId = new Map<string, number>();
      const initialFrames: LayoutFrameGeometry[] = [];
      let templatePageWidthPt = 0;
      let templatePageHeightPt = 0;
      let templateFrameWidthPt = 0;
      let templateFrameHeightPt = 0;
      let templateColumnCount = 1;
      let templatePageBoundsPt: { top: number; left: number; bottom: number; right: number } | undefined;

      for (const frameId of sourceFlow.orderedFrameIds) {
        const frame = report.textFrames.find(
          (candidate) =>
            candidate.frameId === frameId &&
            candidate.parentStoryId === item.targetStoryId &&
            candidate.isVisible &&
            candidate.spreadType === 'document-spread',
        );
        if (!frame || !frame.bounds || !frame.pageId || !frame.spreadId) {
          throw new CompositionRefusalError(`OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE:${frameId}`);
        }
        const spread = report.spreads.find((candidate) => candidate.spreadId === frame.spreadId);
        const page = spread?.pages.find((candidate) => candidate.pageId === frame.pageId);
        if (!page?.rawBounds) {
          throw new CompositionRefusalError(`OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE:${frame.pageId}`);
        }
        let pageIndex = pageIndexByPageId.get(frame.pageId);
        if (pageIndex === undefined) {
          pageIndex = pageIndexByPageId.size;
          pageIndexByPageId.set(frame.pageId, pageIndex);
        }
        const frameWidthPt = Number((frame.bounds.right - frame.bounds.left).toFixed(4));
        const frameHeightPt = Number((frame.bounds.bottom - frame.bounds.top).toFixed(4));
        const pageWidthPt = Number((page.rawBounds.right - page.rawBounds.left).toFixed(4));
        const pageHeightPt = Number((page.rawBounds.bottom - page.rawBounds.top).toFixed(4));
        const columnCount = frame.columnCount ?? 1;

        const pageWorldBounds = page.worldBounds ?? page.rawBounds;
        const pageLocalTopPt = Number((frame.bounds.top - pageWorldBounds.top + page.rawBounds.top).toFixed(4));
        const pageLocalLeftPt = Number((frame.bounds.left - pageWorldBounds.left + page.rawBounds.left).toFixed(4));

        initialFrames.push({
          frameId: frame.frameId,
          pageIndex,
          pageId: frame.pageId,
          spreadId: frame.spreadId,
          widthPt: frameWidthPt,
          heightPt: frameHeightPt,
          columnCount,
          columnGutterPt: profile.geometry.columnGutterPt,
          topPt: pageLocalTopPt,
          leftPt: pageLocalLeftPt,
          pageBoundsPt: page.rawBounds,
        });

        templatePageWidthPt = pageWidthPt;
        templatePageHeightPt = pageHeightPt;
        templateFrameWidthPt = frameWidthPt;
        templateFrameHeightPt = frameHeightPt;
        templateColumnCount = columnCount;
        templatePageBoundsPt = page.rawBounds;
      }

      const existingLinks: ExistingFrameThreadLink[] = initialFrames.map((frame, index) => ({
        frameId: frame.frameId,
        previousFrameId: index > 0 ? initialFrames[index - 1]!.frameId : null,
        nextFrameId: index + 1 < initialFrames.length ? initialFrames[index + 1]!.frameId : null,
      }));

      const flowBlocks: EditorialFlowBlock[] = item.blocks.map((block, blockIndex) => {
        const resolvedParagraph = compiled.paragraphs[blockIndex]!;
        return {
          sourceBlockId: block.sourceBlockId,
          orderIndex: block.orderIndex,
          role: block.role as EditorialFlowBlock['role'],
          text: resolvedParagraph.text,
          styleName: null,
          headingLevel: null,
          ...(resolvedParagraph.table
            ? {
                tableMetrics: {
                  rowCount: resolvedParagraph.table.rows.length,
                  columnCount: Math.max(
                    1,
                    ...resolvedParagraph.table.rows.map((row) => row.cells.length),
                  ),
                  cellTexts: resolvedParagraph.table.rows.map((row) => row.cells.map((cell) => cell.text)),
                },
              }
            : {}),
          ...(resolvedParagraph.endnote
            ? {
                endnoteMetrics: {
                  endnoteId: resolvedParagraph.endnote.endnoteId,
                },
              }
            : {}),
        };
      });

      const layout = solveOverflowLayout({
        storyId: item.targetStoryId,
        blocks: flowBlocks,
        initialFrames,
        existingLinks,
        typography,
        existingTotalPageCount: runningTotalPageCount,
        pageBoundsPt: templatePageBoundsPt,
        planRevision: request.planVersion,
        sourceDocumentSha256: request.idmlSourceSha256,
        generatedIdPrefix: request.articles.length > 1 ? `cont-a${articleIndex + 1}` : 'cont',
        policy: {
          allowFrameExpansion: profile.geometry.allowFrameExpansion,
          allowPageExpansion: profile.geometry.allowPageExpansion,
          maxContinuationFrames: profile.geometry.maxContinuationFrames,
          maxContinuationPages: profile.geometry.maxContinuationPages,
          targetPageBudget: profile.geometry.targetPageBudget,
          templatePageGeometry: {
            pageWidthPt: templatePageWidthPt,
            pageHeightPt: templatePageHeightPt,
            frameWidthPt: templateFrameWidthPt,
            frameHeightPt: templateFrameHeightPt,
            columnCount: templateColumnCount,
            columnGutterPt: profile.geometry.columnGutterPt,
          },
        },
      });

      if (
        layout.status !== 'fit' ||
        layout.hasOverset ||
        !layout.fidelityCheck.exactMatch ||
        !layout.typographyCheck.unchanged ||
        layout.threadCheck.status !== 'verified-structural-chain'
      ) {
        throw new CompositionRefusalError(
          `OVERFLOW_LAYOUT_REFUSED:${item.targetStoryId}:${layout.diagnostics.map((entry) => entry.code).join(',') || layout.status}`,
        );
      }

      runningTotalPageCount += layout.generatedPages.length;
      storyPlans.push({ item, compiled, layout });
    }

    const composed = await composeMultiArticleOverflowIdmlPackage({
      source: sourceIdmlBytes,
      allowStructuredTablesAndEndnotes: true,
      stories: storyPlans.map(({ item, compiled, layout }) => ({
        storyId: item.targetStoryId,
        layout,
        paragraphs: compiled.paragraphs,
        expectedPlanRevision: request.planVersion,
      })),
    });

    const outputSession = await inspectIdmlArchiveSession(composed.buffer, {
      fileId: 'composition-output',
      fileName: 'composition-output.idml',
    });
    const outputReport = outputSession.report;
    const structuredTableStoryIds = new Set(
      storyPlans
        .filter(({ compiled }) => compiled.paragraphs.some((p) => Boolean(p.table && p.table.rows.length > 0)))
        .map(({ item }) => item.targetStoryId),
    );
    const outputReportForFlowCheck =
      structuredTableStoryIds.size > 0
        ? {
            ...outputReport,
            stories: outputReport.stories.map((story) => {
              if (!structuredTableStoryIds.has(story.storyId)) return story;
              const remainingConstructs = story.unsupportedConstructs.filter(
                (construct) => !/table/i.test(construct),
              );
              return {
                ...story,
                unsupportedConstructs: remainingConstructs,
                editSafety: remainingConstructs.length === 0 ? ('safe-editable' as const) : story.editSafety,
              };
            }),
          }
        : outputReport;
    const outputFlows = analyzeStoryFlows(outputReportForFlowCheck);

    for (const { item, compiled, layout } of storyPlans) {
      const hasStructuredTable = compiled.paragraphs.some((p) => Boolean(p.table && p.table.rows.length > 0));
      const outStory = outputReport.stories.filter(
        (candidate) =>
          candidate.storyId === item.targetStoryId &&
          candidate.isActive &&
          candidate.storyContext === 'document-active' &&
          (hasStructuredTable || candidate.editSafety === 'safe-editable'),
      );
      const outputFlow = outputFlows.find((entry) => entry.storyId === item.targetStoryId);
      const expectedUniquePageCount = new Set(layout.frameAssignments.map((assignment) => assignment.pageId)).size;
      const outputUniquePageCount = outputFlow ? new Set(outputFlow.pageIds).size : 0;
      if (
        outStory.length !== 1 ||
        !outputFlow ||
        outputFlow.status !== 'verified-structural-chain' ||
        outputFlow.orderedFrameIds.length !== layout.totalFramesUsed ||
        outputUniquePageCount !== expectedUniquePageCount
      ) {
        throw new CompositionRefusalError(
          `OVERFLOW_OUTPUT_THREAD_QC_FAILED:${item.targetStoryId}:stories=${outStory.length},flowStatus=${outputFlow?.status ?? 'missing'},frames=${outputFlow?.orderedFrameIds.length ?? 0}/${layout.totalFramesUsed},pages=${outputUniquePageCount}/${expectedUniquePageCount}`,
        );
      }
    }

    const qcReport = await validateIssueCompositionOutput(
      sourceIdmlBytes,
      composed.buffer,
      storyPlans.map(({ item, compiled }) => ({
        storyId: item.targetStoryId,
        paragraphs: compiled.paragraphs,
      })),
      {
        allowLayoutSpreadChanges: true,
        allowStructuredTablesAndEndnotes: true,
        sourceSession,
        outputSession,
      },
    );

    const sourceTextHash =
      storyPlans.length === 1
        ? storyPlans[0]!.layout.binding.sourceTextHash
        : sha256(
            JSON.stringify(
              storyPlans.map(({ item, layout }) => ({
                storyId: item.targetStoryId,
                sourceTextHash: layout.binding.sourceTextHash,
              })),
            ),
          );
    const frameAssignmentsHash =
      storyPlans.length === 1
        ? storyPlans[0]!.layout.binding.frameAssignmentsHash
        : sha256(
            JSON.stringify(
              storyPlans.map(({ item, layout }) => ({
                storyId: item.targetStoryId,
                frameAssignmentsHash: layout.binding.frameAssignmentsHash,
              })),
            ),
          );
    const typographyHash = storyPlans[0]!.layout.binding.typographyHash;
    const overflowLayoutSha256 = sha256(JSON.stringify(storyPlans.map((entry) => entry.layout)));
    const orderedFrameIds = storyPlans.flatMap((entry) => entry.layout.binding.orderedFrameIds);
    const totalPagesUsed = outputReport.counts.pages;
    const totalFramesUsed = orderedFrameIds.length;
    const paragraphCount = storyPlans.reduce((sum, entry) => sum + entry.compiled.paragraphs.length, 0);
    const characterCount = storyPlans.reduce(
      (sum, entry) =>
        sum +
        entry.compiled.paragraphs.reduce(
          (inner, paragraph) => inner + paragraph.text.replace(/\r\n?|\n/g, '\u2028').length,
          0,
        ),
      0,
    );

    const producerBinding: OverflowSafeCompositionResult['producerBinding'] = {
      producer: 'overflow-safe-v1',
      implementationId: profile.implementationId,
      profileRef: { ...reference },
      sourceTextHash,
      frameAssignmentsHash,
      typographyHash,
      overflowLayoutSha256,
      orderedFrameIds,
      totalPagesUsed,
      totalFramesUsed,
      paragraphCount,
      characterCount,
    };

    return {
      buffer: composed.buffer,
      outputSha256: composed.outputSha256,
      sourceTextHash,
      frameAssignmentsHash,
      typographyHash,
      overflowLayoutSha256,
      orderedFrameIds,
      totalPagesUsed,
      totalFramesUsed,
      paragraphCount,
      characterCount,
      producerBinding,
      warnings: [
        ...composed.warnings,
        'Approximate structural output only; native layout and overset were not measured.',
      ],
      structuralValidationReport: {
        status: 'passed',
        sourceSha256: request.idmlSourceSha256,
        outputSha256: composed.outputSha256,
        sourceBytesPreserved: true,
        verifiedStories: storyPlans.map((entry) => entry.item.targetStoryId),
        unchangedEntryCount: qcReport.unchangedEntryCount,
        nativeLayoutVerified: false,
      },
    };
  });
}
