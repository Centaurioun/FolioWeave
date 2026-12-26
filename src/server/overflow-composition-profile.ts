import crypto from 'node:crypto';
import { buildDocxContentLedger } from '../../packages/docx-core/src/content-ledger.ts';
import {
  composeMultiFrameIdmlFromOverflowLayout,
  extractStoryParagraphsFromXml,
} from '../../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { analyzeStoryFlows, DEFAULT_TURKISH_TYPOGRAPHY_LOCK, solveOverflowLayout, type EditorialFlowBlock } from '../../packages/story-flow/src/index.ts';
import { canonicalizeIssueCompositionProposal, type CompositionProfileRef, type IssueCompositionRequest } from '../../packages/contracts/src/index.ts';
import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import JSZip from 'jszip';

const sha256 = (value: Buffer | string) => crypto.createHash('sha256').update(value).digest('hex');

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

export class CompositionRefusalError extends Error {
  readonly refusalCode: string;
  constructor(refusalCode: string) {
    super(refusalCode);
    this.name = 'CompositionRefusalError';
    this.refusalCode = refusalCode;
  }
}

export function resolveOverflowSafeProfile(reference: CompositionProfileRef): typeof OVERFLOW_SAFE_V1_PROFILE_CONTENT {
  if (reference.profileId !== OVERFLOW_SAFE_V1_PROFILE_REF.profileId ||
      reference.profileVersion !== OVERFLOW_SAFE_V1_PROFILE_REF.profileVersion ||
      reference.profileContentSha256 !== OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256) {
    throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
  }
  return OVERFLOW_SAFE_V1_PROFILE_CONTENT;
}

function mapLedgerBlock(block: Awaited<ReturnType<typeof buildDocxContentLedger>>['blocks'][number]): EditorialFlowBlock {
  const style = (block.styleName ?? '').toLowerCase();
  let role: EditorialFlowBlock['role'] = 'body';
  let headingLevel: number | null = null;
  if (block.kind !== 'paragraph' || block.classification === 'unsupported') role = 'unsupported';
  else if (style === 'title' || style === 'baslik' || style === 'headline') { role = 'headline'; headingLevel = 1; }
  else if (style === 'subtitle' || style === 'altbaslik' || style === 'deck') { role = 'subtitle'; headingLevel = 2; }
  else if (style.includes('byline') || style.includes('author') || style.includes('yazar')) role = 'byline';
  else if (style.includes('lead') || style.includes('spot')) role = 'lead';
  else if (style.includes('quote') || style.includes('alinti') || style.includes('pullquote')) role = 'pullQuote';
  else {
    const match = style.match(/heading\s*([1-6])/i) || style.match(/^h([1-6])$/i);
    if (match) { role = 'heading'; headingLevel = Number(match[1]); }
  }
  return { sourceBlockId: block.id, orderIndex: block.sourceOrder, role, text: block.text,
    styleName: block.styleName ?? null, headingLevel };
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

export function assertOverflowStoryTextAccounting(input: {
  blocks: ReadonlyArray<{ text: string; role: string }>;
  paragraphs: ReadonlyArray<{ text: string; paragraphStyleId?: string }>;
  expectedStyleForRole: (role: string) => string | undefined;
}): { paragraphCount: number; characterCount: number } {
  const { blocks, paragraphs, expectedStyleForRole } = input;
  const expectedParagraphTexts = blocks.map((block) => block.text.replace(/\r\n?|\n/g, '\u2028'));
  const expectedText = expectedParagraphTexts.join('');
  const actualText = paragraphs.map((paragraph) => paragraph.text).join('');
  const expectedStyles = blocks.map((block) => expectedStyleForRole(block.role));
  if (paragraphs.length !== blocks.length || actualText !== expectedText ||
      paragraphs.some((paragraph, index) =>
        paragraph.text !== expectedParagraphTexts[index] || paragraph.paragraphStyleId !== expectedStyles[index])) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED');
  }
  return { paragraphCount: paragraphs.length, characterCount: actualText.length };
}

export async function composeOverflowSafeV1(input: {
  request: IssueCompositionRequest;
  sourceIdmlBytes: Buffer;
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
}): Promise<OverflowSafeCompositionResult> {
  const { request, sourceIdmlBytes, article, sourceDocxBytes } = input;
  const reference = request.profileRef;
  if (request.producer !== 'overflow-safe-v1' || !reference) throw new CompositionRefusalError('COMPOSITION_PRODUCER_PROFILE_MISSING');
  const profile = resolveOverflowSafeProfile(reference);
  if (request.mode !== 'single' || request.articles.length !== 1) throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  const item = request.articles[0]!;
  if (item.articleId !== article.articleId || item.docxFileId !== article.sourceFileId || item.docxSha256 !== article.sourceSha256) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH');
  }
  const ledger = await buildDocxContentLedger(sourceDocxBytes, {
    articleId: article.articleId, sourceFileId: article.sourceFileId, fileName: 'composition-source.docx',
  });
  if (ledger.accounting.unsupportedConstructCount > 0) throw new CompositionRefusalError('OVERFLOW_UNSUPPORTED_DOCX_CONTENT');
  const blocks = ledger.blocks.map(mapLedgerBlock);
  if (blocks.length !== item.blocks.length || blocks.some((block, index) =>
    `block-${index + 1}` !== item.blocks[index]?.sourceBlockId || block.orderIndex !== item.blocks[index]?.orderIndex || block.role !== item.blocks[index]?.role)) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH');
  }

  const report = await inspectIdmlBuffer(sourceIdmlBytes, { fileId: request.idmlSourceFileId, fileName: 'composition-source.idml' });
  if (report.sha256 !== request.idmlSourceSha256) throw new CompositionRefusalError('OVERFLOW_SOURCE_IDML_HASH_MISMATCH');
  const story = report.stories.filter((candidate) => candidate.storyId === item.targetStoryId && candidate.isActive && candidate.storyContext === 'document-active' && candidate.editSafety === 'safe-editable');
  const activeFrames = report.textFrames.filter((frame) => frame.parentStoryId === item.targetStoryId && frame.isVisible && frame.spreadType === 'document-spread');
  if (story.length !== 1 || activeFrames.length !== 1) throw new CompositionRefusalError('OVERFLOW_REQUIRES_ONE_ACTIVE_SOURCE_FRAME');
  const initialFrame = activeFrames[0]!;
  if (!initialFrame.worldBounds || initialFrame.geometry?.geometryResolution !== 'resolved' ||
      initialFrame.geometry?.pageAssignment?.status !== 'resolved' ||
      !initialFrame.pageId || !initialFrame.spreadId) {
    throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  }
  const spread = report.spreads.find((candidate) => candidate.spreadId === initialFrame.spreadId);
  const page = spread?.pages.find((candidate) => candidate.pageId === initialFrame.pageId);
  if (!page?.worldBounds) throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  const topPt = Number((initialFrame.worldBounds.top - page.worldBounds.top).toFixed(4));
  const leftPt = Number((initialFrame.worldBounds.left - page.worldBounds.left).toFixed(4));
  const frameWidthPt = Number((initialFrame.worldBounds.right - initialFrame.worldBounds.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.worldBounds.bottom - initialFrame.worldBounds.top).toFixed(4));
  const pageWidthPt = Number((page.worldBounds.right - page.worldBounds.left).toFixed(4));
  const pageHeightPt = Number((page.worldBounds.bottom - page.worldBounds.top).toFixed(4));
  if (!(frameWidthPt > 0 && frameHeightPt > 0 && Number.isFinite(topPt) && Number.isFinite(leftPt))) {
    throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  }
  if (!(pageWidthPt > 0 && pageHeightPt > 0)) {
    throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  }
  const bottomInset = Number((page.worldBounds.bottom - initialFrame.worldBounds.bottom).toFixed(4));
  const rightInset = Number((page.worldBounds.right - initialFrame.worldBounds.right).toFixed(4));
  const hasValidInsets =
    Number.isFinite(topPt) && topPt >= 0 &&
    Number.isFinite(rightInset) && rightInset >= 0 &&
    Number.isFinite(bottomInset) && bottomInset >= 0 &&
    Number.isFinite(leftPt) && leftPt >= 0 &&
    leftPt + rightInset < pageWidthPt &&
    topPt + bottomInset < pageHeightPt;
  const derivedMarginsPt = hasValidInsets
    ? { top: topPt, right: rightInset, bottom: bottomInset, left: leftPt }
    : { ...profile.typography.marginsPt };
  const pageBoundsPt = { top: 0, left: 0, bottom: pageHeightPt, right: pageWidthPt };
  const typography = { ...profile.typography, marginsPt: derivedMarginsPt, insetPt: { ...profile.typography.insetPt } };
  const layout = solveOverflowLayout({
    storyId: item.targetStoryId, blocks,
    initialFrames: [{ frameId: initialFrame.frameId, pageIndex: 0, pageId: initialFrame.pageId, spreadId: initialFrame.spreadId,
      widthPt: frameWidthPt, heightPt: frameHeightPt, columnCount: initialFrame.columnCount ?? 1,
      columnGutterPt: profile.geometry.columnGutterPt, topPt, leftPt,
      pageBoundsPt }],
    typography, existingTotalPageCount: report.counts.pages, pageBoundsPt,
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
  const mappings = new Map<string, (typeof item.roleStyleMappings)[number]>(item.roleStyleMappings.map((mapping) => [mapping.role, mapping]));
  const paragraphStyleIds = new Set(report.styles.filter((style) => style.kind === 'paragraph').map((style) => style.styleId));
  const characterStyleIds = new Set(report.styles.filter((style) => style.kind === 'character').map((style) => style.styleId));
  for (const role of new Set(blocks.map((block) => block.role))) {
    const mapping = mappings.get(role);
    if (!mapping?.paragraphStyleId || !paragraphStyleIds.has(mapping.paragraphStyleId) ||
        (mapping.characterStyleId !== undefined && !characterStyleIds.has(mapping.characterStyleId))) {
      throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${role}`);
    }
  }
  const composed = await composeMultiFrameIdmlFromOverflowLayout(sourceIdmlBytes, layout, {
    expectedStoryId: item.targetStoryId, expectedSourceTextHash: layout.binding.sourceTextHash,
    expectedPlanRevision: request.planVersion, expectedSourceDocumentSha256: request.idmlSourceSha256,
    expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
    resolveBlockStyle: (block) => {
      const mapping = mappings.get(block.role);
      if (!mapping?.paragraphStyleId) throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_MISSING:${block.role}`);
      return { paragraphStyleId: mapping.paragraphStyleId, ...(mapping.characterStyleId ? { characterStyleId: mapping.characterStyleId } : {}) };
    },
  });
  const outputReport = await inspectIdmlBuffer(composed.buffer, { fileId: 'composition-output', fileName: 'composition-output.idml' });
  const outStory = outputReport.stories.filter((candidate) => candidate.storyId === item.targetStoryId && candidate.isActive && candidate.storyContext === 'document-active' && candidate.editSafety === 'safe-editable');
  const outputFlow = analyzeStoryFlows(outputReport).find((entry) => entry.storyId === item.targetStoryId);
  if (outStory.length !== 1 || !outputFlow || outputFlow.status !== 'verified-structural-chain' ||
      outputFlow.orderedFrameIds.length !== layout.totalFramesUsed || outputFlow.pageIds.length !== layout.totalPagesUsed) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_THREAD_QC_FAILED');
  }
  const [sourceZip, outputZip] = await Promise.all([JSZip.loadAsync(sourceIdmlBytes), JSZip.loadAsync(composed.buffer)]);
  const outputStoryXml = await outputZip.file(outStory[0]!.filePath)?.async('string');
  if (outputStoryXml === undefined) throw new CompositionRefusalError('OVERFLOW_OUTPUT_STORY_ENTRY_MISSING');
  const paragraphs = extractStoryParagraphsFromXml(outputStoryXml);
  const { paragraphCount, characterCount } = assertOverflowStoryTextAccounting({
    blocks,
    paragraphs,
    expectedStyleForRole: (role) => mappings.get(role)?.paragraphStyleId,
  });
  let unchangedEntryCount = 0;
  for (const [entryPath, sourceFile] of Object.entries(sourceZip.files)) {
    if (sourceFile.dir) continue;
    const outputFile = outputZip.file(entryPath);
    if (!outputFile) throw new CompositionRefusalError(`OVERFLOW_OUTPUT_SOURCE_ENTRY_MISSING:${entryPath}`);
    const [sourceBytes, outputBytes] = await Promise.all([sourceFile.async('nodebuffer'), outputFile.async('nodebuffer')]);
    if (sourceBytes.equals(outputBytes)) unchangedEntryCount += 1;
  }
  const overflowLayoutSha256 = sha256(JSON.stringify(layout));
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
}
