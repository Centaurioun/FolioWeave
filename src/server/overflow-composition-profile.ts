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
  inspectIdmlArchiveSession,
  withIdmlArchiveSessionScope,
} from '../../packages/idml-core/src/index.ts';
import {
  analyzeStoryFlows,
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
} from '../../packages/story-flow/src/index.ts';
import {
  canonicalizeIssueCompositionProposal,
  resolveIssueCompositionStyleMapping,
  type CompositionProfileRef,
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

export interface OverflowSafeProfileContent {
  readonly profileId: string;
  readonly profileVersion: number;
  readonly policyVersion: 'folioweave-overflow-policy-v1';
  readonly implementationId: 'story-flow-solver-v1+idml-multi-frame-composer-v1';
  readonly typography: Readonly<
    typeof DEFAULT_TURKISH_TYPOGRAPHY_LOCK & {
      readonly insetPt: Readonly<typeof DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt>;
      readonly fontSizePt: number;
      readonly leadingPt: number;
      readonly marginsPt: Readonly<{
        readonly top: number;
        readonly right: number;
        readonly bottom: number;
        readonly left: number;
      }>;
      readonly paragraphSpaceAfterPt: number;
      readonly avgCharWidthRatio: number;
    }
  >;
  readonly geometry: Readonly<{
    readonly continuationPage: 'match-inspected-initial-page-v1';
    readonly allowFrameExpansion: false;
    readonly allowPageExpansion: true;
    readonly maxContinuationFrames: 0;
    readonly maxContinuationPages: number;
    readonly targetPageBudget: number;
    readonly columnGutterPt: number;
  }>;
}

export interface OverflowSafeProfileCatalogEntry {
  readonly profileRef: CompositionProfileRef;
  readonly label: string;
  readonly description: string;
  readonly isLegacyDefault: boolean;
  readonly policyVersion: OverflowSafeProfileContent['policyVersion'];
  readonly implementationId: OverflowSafeProfileContent['implementationId'];
  readonly typography: {
    readonly fontSizePt: number;
    readonly leadingPt: number;
    readonly paragraphSpaceAfterPt: number;
    readonly avgCharWidthRatio: number;
    readonly marginsPt: {
      readonly top: number;
      readonly right: number;
      readonly bottom: number;
      readonly left: number;
    };
  };
  readonly geometry: {
    readonly continuationPage: OverflowSafeProfileContent['geometry']['continuationPage'];
    readonly allowFrameExpansion: false;
    readonly allowPageExpansion: true;
    readonly maxContinuationFrames: 0;
    readonly maxContinuationPages: number;
    readonly targetPageBudget: number;
    readonly columnGutterPt: number;
  };
  readonly nativeLayoutVerified: false;
  readonly overset: 'not-measured';
  readonly outputClassification: 'approximate-structural-idml';
}

function freezeOverflowSafeProfileContent(input: {
  profileId: string;
  profileVersion: number;
  fontSizePt: number;
  leadingPt: number;
  marginsPt: { top: number; right: number; bottom: number; left: number };
  paragraphSpaceAfterPt: number;
  avgCharWidthRatio: number;
  maxContinuationPages: number;
  targetPageBudget: number;
  columnGutterPt: number;
}): OverflowSafeProfileContent {
  return Object.freeze({
    profileId: input.profileId,
    profileVersion: input.profileVersion,
    policyVersion: 'folioweave-overflow-policy-v1',
    implementationId: 'story-flow-solver-v1+idml-multi-frame-composer-v1',
    typography: Object.freeze({
      ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      insetPt: Object.freeze({ ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt }),
      fontSizePt: input.fontSizePt,
      leadingPt: input.leadingPt,
      marginsPt: Object.freeze({ ...input.marginsPt }),
      paragraphSpaceAfterPt: input.paragraphSpaceAfterPt,
      avgCharWidthRatio: input.avgCharWidthRatio,
    }),
    geometry: Object.freeze({
      continuationPage: 'match-inspected-initial-page-v1',
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: input.maxContinuationPages,
      targetPageBudget: input.targetPageBudget,
      columnGutterPt: input.columnGutterPt,
    }),
  });
}

function createProfileRef(content: OverflowSafeProfileContent): CompositionProfileRef {
  return Object.freeze({
    profileId: content.profileId,
    profileVersion: content.profileVersion,
    profileContentSha256: sha256(canonicalizeIssueCompositionProposal(content)),
  });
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

export const OVERFLOW_SAFE_V1_PROFILE_REF: CompositionProfileRef = createProfileRef(OVERFLOW_SAFE_V1_PROFILE_CONTENT);

interface InternalOverflowProfileRecord {
  readonly content: OverflowSafeProfileContent;
  readonly catalogEntry: OverflowSafeProfileCatalogEntry;
}

function buildCatalogRecord(input: {
  content: OverflowSafeProfileContent;
  profileRef?: CompositionProfileRef;
  label: string;
  description: string;
  isLegacyDefault: boolean;
}): InternalOverflowProfileRecord {
  const profileRef = input.profileRef ?? createProfileRef(input.content);
  const catalogEntry: OverflowSafeProfileCatalogEntry = Object.freeze({
    profileRef,
    label: input.label,
    description: input.description,
    isLegacyDefault: input.isLegacyDefault,
    policyVersion: input.content.policyVersion,
    implementationId: input.content.implementationId,
    typography: Object.freeze({
      fontSizePt: input.content.typography.fontSizePt,
      leadingPt: input.content.typography.leadingPt,
      paragraphSpaceAfterPt: input.content.typography.paragraphSpaceAfterPt,
      avgCharWidthRatio: input.content.typography.avgCharWidthRatio,
      marginsPt: Object.freeze({ ...input.content.typography.marginsPt }),
    }),
    geometry: Object.freeze({ ...input.content.geometry }),
    nativeLayoutVerified: false,
    overset: 'not-measured',
    outputClassification: 'approximate-structural-idml',
  });
  return Object.freeze({ content: input.content, catalogEntry });
}

const CURATED_OVERFLOW_PROFILE_RECORDS: readonly InternalOverflowProfileRecord[] = Object.freeze([
  buildCatalogRecord({
    content: OVERFLOW_SAFE_V1_PROFILE_CONTENT,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    label: 'Standart 10pt / 14pt (0pt sütun boşluğu · varsayılan)',
    description: 'Geriye dönük uyumlu temel taşma profili: 10pt gövde, 14pt satır aralığı, 56pt kenar boşluğu, en fazla 6 sayfa.',
    isLegacyDefault: true,
  }),
  buildCatalogRecord({
    content: freezeOverflowSafeProfileContent({
      profileId: 'overflow-safe-magazine-9pt-v1',
      profileVersion: 1,
      fontSizePt: 9,
      leadingPt: 12,
      marginsPt: { top: 48, right: 48, bottom: 48, left: 48 },
      paragraphSpaceAfterPt: 5,
      avgCharWidthRatio: 0.56,
      maxContinuationPages: 6,
      targetPageBudget: 8,
      columnGutterPt: 12,
    }),
    label: 'Dergi 2 Sütun 9pt / 12pt (12pt sütun boşluğu)',
    description: 'Uzun dergi yazıları için dengeli iki sütun düzeni: 9pt gövde, 12pt satır aralığı, 12pt sütun boşluğu, en fazla 8 sayfa.',
    isLegacyDefault: false,
  }),
  buildCatalogRecord({
    content: freezeOverflowSafeProfileContent({
      profileId: 'overflow-safe-feature-10pt-v1',
      profileVersion: 1,
      fontSizePt: 10,
      leadingPt: 13.5,
      marginsPt: { top: 52, right: 52, bottom: 52, left: 52 },
      paragraphSpaceAfterPt: 6,
      avgCharWidthRatio: 0.56,
      maxContinuationPages: 8,
      targetPageBudget: 10,
      columnGutterPt: 12,
    }),
    label: 'Dosya Yazısı 10pt / 13.5pt (12pt sütun boşluğu)',
    description: 'Geniş kapsamlı dosya yazıları için 10pt gövde, 13.5pt satır aralığı, 12pt sütun boşluğu ve en fazla 10 sayfa bütçesi.',
    isLegacyDefault: false,
  }),
  buildCatalogRecord({
    content: freezeOverflowSafeProfileContent({
      profileId: 'overflow-safe-compact-8_5pt-v1',
      profileVersion: 1,
      fontSizePt: 8.5,
      leadingPt: 11.5,
      marginsPt: { top: 44, right: 44, bottom: 44, left: 44 },
      paragraphSpaceAfterPt: 4,
      avgCharWidthRatio: 0.56,
      maxContinuationPages: 6,
      targetPageBudget: 8,
      columnGutterPt: 10,
    }),
    label: 'Sıkı Bülten 8.5pt / 11.5pt (10pt sütun boşluğu)',
    description: 'Yoğun metin ve inceleme sayfaları için 8.5pt gövde, 11.5pt satır aralığı, 10pt sütun boşluğu, en fazla 8 sayfa.',
    isLegacyDefault: false,
  }),
  buildCatalogRecord({
    content: freezeOverflowSafeProfileContent({
      profileId: 'overflow-safe-editorial-11pt-v1',
      profileVersion: 1,
      fontSizePt: 11,
      leadingPt: 15,
      marginsPt: { top: 60, right: 60, bottom: 60, left: 60 },
      paragraphSpaceAfterPt: 7,
      avgCharWidthRatio: 0.56,
      maxContinuationPages: 6,
      targetPageBudget: 8,
      columnGutterPt: 14,
    }),
    label: 'Geniş Editoryal 11pt / 15pt (14pt sütun boşluğu)',
    description: 'Ferah editoryal makaleler için 11pt gövde, 15pt satır aralığı, 14pt sütun boşluğu ve 60pt kenar boşluğu.',
    isLegacyDefault: false,
  }),
]);

export const OVERFLOW_SAFE_PROFILE_CATALOG: readonly OverflowSafeProfileCatalogEntry[] = Object.freeze(
  CURATED_OVERFLOW_PROFILE_RECORDS.map((record) => record.catalogEntry),
);

const OVERFLOW_SAFE_PROFILE_BY_KEY = new Map<string, InternalOverflowProfileRecord>(
  CURATED_OVERFLOW_PROFILE_RECORDS.map((record) => [
    `${record.catalogEntry.profileRef.profileId}@${record.catalogEntry.profileRef.profileVersion}`,
    record,
  ]),
);

export function listOverflowSafeProfiles(): readonly OverflowSafeProfileCatalogEntry[] {
  return OVERFLOW_SAFE_PROFILE_CATALOG;
}

export function buildCompositionProfilesCatalogResponse() {
  return {
    producer: 'overflow-safe-v1' as const,
    nativeLayoutVerified: false as const,
    overset: 'not-measured' as const,
    outputClassification: 'approximate-structural-idml' as const,
    constraints: {
      singleArticleOnly: true as const,
      singleActiveSourceFrameOnly: true as const,
      paragraphOnlyDocx: true as const,
    },
    profiles: listOverflowSafeProfiles(),
  };
}

export function getInvalidCompositionProfileRefError(
  reference: CompositionProfileRef | null | undefined,
): { error: 'INVALID_COMPOSITION_PROFILE_REF'; refusalCode: string } | null {
  if (!reference) return null;
  try {
    resolveOverflowSafeProfile(reference);
    return null;
  } catch (error) {
    return { error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: (error as Error).message };
  }
}

export function resolveOverflowSafeProfile(reference: CompositionProfileRef): OverflowSafeProfileContent {
  const key = `${reference.profileId}@${reference.profileVersion}`;
  const record = OVERFLOW_SAFE_PROFILE_BY_KEY.get(key);
  if (
    !record ||
    reference.profileId !== record.catalogEntry.profileRef.profileId ||
    reference.profileVersion !== record.catalogEntry.profileRef.profileVersion ||
    reference.profileContentSha256 !== record.catalogEntry.profileRef.profileContentSha256
  ) {
    throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
  }
  return record.content;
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
  const sourceChain = analyzeStoryFlows(report).find(f => f.storyId === item.targetStoryId);
  if (story.length !== 1 || !sourceChain || sourceChain.status !== 'verified-structural-chain' ||
      !activeFrames.length || activeFrames.length !== sourceChain.orderedFrameIds.length ||
      activeFrames.length !== story[0].referencedByFrameIds.length) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  const mapXml = sourceSession.entries.get('designmap.xml');
  if (!mapXml) throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
  const doc = parseSafeXml<Array<{ Document?: Array<{ 'idPkg:Spread'?: unknown; ':@'?: Record<string,string> }> }>>(
    mapXml.buffer, 'designmap.xml', { preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_' });
  const registered = doc.flatMap(root => root.Document ?? []).filter(n => n['idPkg:Spread'] !== undefined)
    .map(n => n[':@']?.['@_src']);
  const spreads = report.spreads.filter(s => s.spreadType === 'document-spread');
  if (!registered.length || registered.length !== spreads.length || new Set(registered).size !== registered.length) {
    throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
  }
  const pages = registered.flatMap(path => {
    const spread = spreads.find(s => s.filePath === path);
    if (!spread) throw new CompositionRefusalError('OVERFLOW_SPREAD_ORDER_UNAVAILABLE');
    return spread.pages.map(page => ({ page, spreadId: spread.spreadId }));
  });
  if (pages.length !== report.counts.pages || new Set(pages.map(entry => entry.page.pageId)).size !== pages.length) {
    throw new CompositionRefusalError('OVERFLOW_PAGE_ORDER_UNAVAILABLE');
  }
  let previousPage = -1;
  const initialFrames = sourceChain.orderedFrameIds.map(frameId => {
    const frame = activeFrames.find(f => f.frameId === frameId);
    const pageIndex = pages.findIndex(p => p.page.pageId === frame?.pageId && p.spreadId === frame?.spreadId);
    const page = pages[pageIndex]?.page;
    const box = frame?.worldBounds, origin = page?.worldBounds;
    if (!frame?.pageId || !frame.parentStoryResolved || frame.nestingDepth || frame.resolutionConfidence !== 'exact' ||
        pageIndex < previousPage || !page || !box || !origin || box.bottom <= box.top || box.right <= box.left ||
        origin.bottom <= origin.top || origin.right <= origin.left) {
      throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
    }
    previousPage = pageIndex;
    return { frameId, pageIndex, pageId: frame.pageId, spreadId: frame.spreadId,
      widthPt: box.right - box.left, heightPt: box.bottom - box.top, columnCount: frame.columnCount ?? 1,
      columnGutterPt: profile.geometry.columnGutterPt, topPt: box.top - origin.top, leftPt: box.left - origin.left,
      pageBoundsPt: { top: 0, left: 0, bottom: origin.bottom - origin.top, right: origin.right - origin.left } };
  });
  const initialFrame = initialFrames[0]!;
  const frameWidthPt = initialFrame.widthPt, frameHeightPt = initialFrame.heightPt;
  const pageWidthPt = initialFrame.pageBoundsPt.right, pageHeightPt = initialFrame.pageBoundsPt.bottom;
  const typography = { ...profile.typography, marginsPt: { ...profile.typography.marginsPt }, insetPt: { ...profile.typography.insetPt } };
  const layout = solveOverflowLayout({
    storyId: item.targetStoryId, blocks,
    initialFrames, typography, existingTotalPageCount: report.counts.pages, pageBoundsPt: initialFrame.pageBoundsPt,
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
