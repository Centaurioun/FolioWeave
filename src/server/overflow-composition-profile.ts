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
  type ExistingFrameThreadLink,
  type LayoutFrameGeometry,
  type OverflowLayoutResult,
  type TypographyLockSpec,
} from '../../packages/story-flow/src/index.ts';
import {
  canonicalizeIssueCompositionProposal,
  resolveIssueCompositionStyleMapping,
  type CompositionProfileCatalogItem,
  type CompositionProfileRef,
  type IdmlInspectionReport,
  type IdmlStyleRecord,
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

/** Server-owned v2 policy deriving typography and gutters from the inspected IDML archive. */
export const OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT = Object.freeze({
  profileId: 'overflow-safe-idml-derived-v2',
  profileVersion: 2,
  policyVersion: 'folioweave-overflow-policy-v2',
  implementationId: 'story-flow-solver-v2+idml-multi-frame-composer-v1',
  typographySource: 'idml-derived',
  fallbackTypography: Object.freeze({
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    marginsPt: Object.freeze({ ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt }),
    insetPt: Object.freeze({ ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt }),
  }),
  geometry: Object.freeze({
    continuationPage: 'match-inspected-initial-page-v1',
    allowFrameExpansion: false,
    allowPageExpansion: true,
    maxContinuationFrames: 0,
    maxContinuationPages: 10,
    targetPageBudget: 64,
    deriveColumnGutterFromFrame: true,
    fallbackColumnGutterPt: 12,
  }),
  multiFrameSourceAllowed: true,
  multiArticleIssueAllowed: true,
} as const);

export const OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF: CompositionProfileRef = Object.freeze({
  profileId: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT.profileId,
  profileVersion: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT.profileVersion,
  profileContentSha256: sha256(canonicalizeIssueCompositionProposal(OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT)),
});

export type OverflowSafeProfileContent =
  | typeof OVERFLOW_SAFE_V1_PROFILE_CONTENT
  | typeof OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT;

export function isMultiArticleOverflowProfile(profile: OverflowSafeProfileContent): boolean {
  return profile.profileId === OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT.profileId;
}

export function listCompositionProfiles(): CompositionProfileCatalogItem[] {
  return [
    {
      profileRef: { ...OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF },
      producer: 'overflow-safe-v1',
      labelTr: 'Taşma güvenli (IDML tipografi türetimli · v2)',
      descriptionTr:
        'Gövde punto, satır aralığı ve sütun boşluğunu hedef IDML stillerinden ve çerçeve geometrisinden türetir; çok çerçeveli kaynak öyküleri ve çoklu makale sayılarını destekler. Tablo ve sonnot içeren DOCX blokları güvenlik gereği reddedilir.',
      typographySource: 'idml-derived',
      supportsMultiFrameSource: true,
      supportsMultiArticleIssue: true,
      supportedDocxPolicy: 'paragraphs-only-no-tables-or-endnotes',
    },
    {
      profileRef: { ...OVERFLOW_SAFE_V1_PROFILE_REF },
      producer: 'overflow-safe-v1',
      labelTr: 'Taşma güvenli (sabit 10pt/14pt · v1 uyumluluk)',
      descriptionTr:
        'Geriye dönük uyumluluk profili: tek makale ve tek kaynak çerçeve için sabit 10pt/14pt tipografi ve 0pt sütun boşluğu kullanır.',
      typographySource: 'fixed-v1',
      supportsMultiFrameSource: false,
      supportsMultiArticleIssue: false,
      supportedDocxPolicy: 'paragraphs-only-no-tables-or-endnotes',
    },
  ];
}

export function resolveOverflowSafeProfile(reference: CompositionProfileRef): OverflowSafeProfileContent {
  if (
    reference.profileId === OVERFLOW_SAFE_V1_PROFILE_REF.profileId &&
    reference.profileVersion === OVERFLOW_SAFE_V1_PROFILE_REF.profileVersion &&
    reference.profileContentSha256 === OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256
  ) {
    return OVERFLOW_SAFE_V1_PROFILE_CONTENT;
  }
  if (
    reference.profileId === OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF.profileId &&
    reference.profileVersion === OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF.profileVersion &&
    reference.profileContentSha256 === OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF.profileContentSha256
  ) {
    return OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT;
  }
  throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
}

export interface ResolvedIdmlDerivedTypography {
  typography: TypographyLockSpec;
  bodyStyleId: string | null;
  bodyStyleName: string | null;
  fontSizeSource: 'idml-style' | 'default-fallback';
  leadingSource: 'idml-style' | 'default-fallback';
  frameColumnGuttersPt: number[];
  warnings: string[];
}

function resolveStyleChainNumericValues(
  stylesById: ReadonlyMap<string, IdmlStyleRecord>,
  startStyleId: string | null,
): { styleName: string | null; pointSize: number | null; leadingPt: number | null } {
  if (!startStyleId) return { styleName: null, pointSize: null, leadingPt: null };
  const visited = new Set<string>();
  let currentId: string | null = startStyleId;
  let styleName: string | null = null;
  let pointSize: number | null = null;
  let leadingPt: number | null = null;

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const style = stylesById.get(currentId);
    if (!style) break;
    if (styleName === null) styleName = style.name;
    if (pointSize === null && typeof style.pointSize === 'number' && Number.isFinite(style.pointSize) && style.pointSize > 0) {
      pointSize = style.pointSize;
    }
    if (leadingPt === null && typeof style.leading === 'string') {
      const trimmed = style.leading.trim();
      if (trimmed.length > 0 && trimmed.toLowerCase() !== 'auto') {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) {
          leadingPt = parsed;
        }
      }
    }
    if (pointSize !== null && leadingPt !== null) break;
    currentId = style.basedOn;
  }
  return { styleName, pointSize, leadingPt };
}

export function resolveIdmlDerivedTypography(input: {
  report: IdmlInspectionReport;
  articleItem: IssueCompositionRequest['articles'][number];
  orderedFrames: readonly IdmlTextFrameRecord[];
  templatePageBounds: { top: number; left: number; bottom: number; right: number };
  templateFrameBounds: { top: number; left: number; bottom: number; right: number };
}): ResolvedIdmlDerivedTypography {
  const { report, articleItem, orderedFrames, templatePageBounds, templateFrameBounds } = input;
  const warnings: string[] = [];
  const paragraphStylesById = new Map<string, IdmlStyleRecord>(
    report.styles.filter((style) => style.kind === 'paragraph').map((style) => [style.styleId, style]),
  );

  const bodyMapping =
    articleItem.roleStyleMappings.find((mapping) => mapping.role === 'body') ??
    articleItem.roleStyleMappings[0];
  const bodyStyleId = bodyMapping?.paragraphStyleId ?? null;
  const resolvedStyle = resolveStyleChainNumericValues(paragraphStylesById, bodyStyleId);

  let fontSizePt = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt;
  let fontSizeSource: 'idml-style' | 'default-fallback' = 'default-fallback';
  if (resolvedStyle.pointSize !== null) {
    fontSizePt = resolvedStyle.pointSize;
    fontSizeSource = 'idml-style';
  } else {
    warnings.push(
      `IDML paragraph style "${bodyStyleId ?? 'unknown'}" omits numeric pointSize; falling back to DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt (${DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt}pt).`,
    );
  }

  let leadingPt = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt;
  let leadingSource: 'idml-style' | 'default-fallback' = 'default-fallback';
  if (resolvedStyle.leadingPt !== null) {
    leadingPt = resolvedStyle.leadingPt;
    leadingSource = 'idml-style';
  } else {
    warnings.push(
      `IDML paragraph style "${bodyStyleId ?? 'unknown'}" omits numeric leading; falling back to DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt (${DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt}pt).`,
    );
  }

  // Keep continuation safe-box margins compatible with the inspected template frame geometry.
  const pageWidthPt = templatePageBounds.right - templatePageBounds.left;
  const pageHeightPt = templatePageBounds.bottom - templatePageBounds.top;
  const frameWidthPt = templateFrameBounds.right - templateFrameBounds.left;
  const frameHeightPt = templateFrameBounds.bottom - templateFrameBounds.top;
  const maxHorizontalMargin = Math.max(0, Number(((pageWidthPt - frameWidthPt) / 2).toFixed(4)));
  const maxVerticalMargin = Math.max(0, Number(((pageHeightPt - frameHeightPt) / 2).toFixed(4)));
  const defaultMargins = DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt;
  const marginsPt = {
    top: Math.min(defaultMargins.top, maxVerticalMargin),
    right: Math.min(defaultMargins.right, maxHorizontalMargin),
    bottom: Math.min(defaultMargins.bottom, maxVerticalMargin),
    left: Math.min(defaultMargins.left, maxHorizontalMargin),
  };

  const fallbackGutter = OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT.geometry.fallbackColumnGutterPt;
  const frameColumnGuttersPt = orderedFrames.map((frame) => {
    const columns = frame.columnCount ?? 1;
    if (columns <= 1) return 0;
    if (typeof frame.columnGutterPt === 'number' && Number.isFinite(frame.columnGutterPt) && frame.columnGutterPt >= 0) {
      return frame.columnGutterPt;
    }
    warnings.push(
      `IDML TextFrame "${frame.frameId}" has ${columns} columns without TextColumnGutter; falling back to ${fallbackGutter}pt gutter.`,
    );
    return fallbackGutter;
  });

  const typography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    fontSizePt,
    leadingPt,
    marginsPt,
    insetPt: { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.insetPt },
  };

  return {
    typography,
    bodyStyleId,
    bodyStyleName: resolvedStyle.styleName,
    fontSizeSource,
    leadingSource,
    frameColumnGuttersPt,
    warnings,
  };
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

async function validateOverflowArticleSource(input: {
  request: IssueCompositionRequest;
  item: IssueCompositionRequest['articles'][number];
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
}) {
  const { request, item, article, sourceDocxBytes } = input;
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
  return { projection, compiled, blocks: projection.flowBlocks };
}

function validateArticleStyleMappingsAgainstReport(
  report: IdmlInspectionReport,
  item: IssueCompositionRequest['articles'][number],
  blocks: DocxLedgerProjectionResult['flowBlocks'],
  compiled: ValidatedCompiledArticle,
): void {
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
}

function buildDocumentPageIndexMap(report: IdmlInspectionReport): Map<string, number> {
  const pageIndexById = new Map<string, number>();
  let nextIndex = 0;
  for (const spread of report.spreads) {
    if (spread.spreadType !== 'document-spread') continue;
    for (const page of spread.pages) {
      if (!pageIndexById.has(page.pageId)) {
        pageIndexById.set(page.pageId, nextIndex);
        nextIndex += 1;
      }
    }
  }
  return pageIndexById;
}

function allocateCollisionFreePrefix(report: IdmlInspectionReport, articleIndex: number): string {
  const existingIds = new Set<string>([
    ...report.spreads.map((spread) => spread.spreadId),
    ...report.spreads.flatMap((spread) => spread.pages.map((page) => page.pageId)),
    ...report.textFrames.map((frame) => frame.frameId),
  ]);
  let attempt = 0;
  while (true) {
    const candidate = attempt === 0 ? `cont-a${articleIndex + 1}` : `cont-a${articleIndex + 1}-${attempt}`;
    const hasCollision = [...existingIds].some(
      (id) => id.startsWith(`${candidate}-page-`) || id.startsWith(`${candidate}-spread-`) || id.startsWith(`${candidate}-frame-`),
    );
    if (!hasCollision) return candidate;
    attempt += 1;
  }
}

export async function composeOverflowSafe(input: {
  request: IssueCompositionRequest;
  sourceIdmlBytes: Buffer;
  articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>;
}): Promise<OverflowSafeCompositionResult> {
  return withIdmlArchiveSessionScope(async () => {
    const { request, sourceIdmlBytes, articles } = input;
    const reference = request.profileRef;
    if (request.producer !== 'overflow-safe-v1' || !reference) {
      throw new CompositionRefusalError('COMPOSITION_PRODUCER_PROFILE_MISSING');
    }
    const profile = resolveOverflowSafeProfile(reference);
    const isV2 = isMultiArticleOverflowProfile(profile);

    if (!isV2) {
      if (request.mode !== 'single' || request.articles.length !== 1 || articles.length !== 1) {
        throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
      }
    } else {
      if (request.articles.length === 0 || articles.length !== request.articles.length) {
        throw new CompositionRefusalError('OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH');
      }
      const uniqueStories = new Set(request.articles.map((item) => item.targetStoryId));
      if (uniqueStories.size !== request.articles.length) {
        throw new CompositionRefusalError('OVERFLOW_DUPLICATE_TARGET_STORY');
      }
    }

    const validatedArticles: Array<{
      item: IssueCompositionRequest['articles'][number];
      article: StructuredArticle;
      projection: DocxLedgerProjectionResult;
      compiled: ValidatedCompiledArticle;
      blocks: DocxLedgerProjectionResult['flowBlocks'];
    }> = [];

    for (let index = 0; index < request.articles.length; index++) {
      const item = request.articles[index]!;
      const resolvedInput = articles[index];
      if (!resolvedInput) {
        throw new CompositionRefusalError('OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH');
      }
      const validated = await validateOverflowArticleSource({
        request,
        item,
        article: resolvedInput.article,
        sourceDocxBytes: resolvedInput.sourceDocxBytes,
      });
      validatedArticles.push({
        item,
        article: resolvedInput.article,
        ...validated,
      });
    }

    const sourceSession = await inspectIdmlArchiveSession(sourceIdmlBytes, {
      fileId: request.idmlSourceFileId,
      fileName: 'composition-source.idml',
    });
    const sourceReport = sourceSession.report;
    if (sourceReport.sha256 !== request.idmlSourceSha256) {
      throw new CompositionRefusalError('OVERFLOW_SOURCE_IDML_HASH_MISMATCH');
    }

    // Validate style mappings and source story chains for every article before mutating any IDML bytes.
    const sourceFlows = analyzeStoryFlows(sourceReport);
    for (const entry of validatedArticles) {
      validateArticleStyleMappingsAgainstReport(sourceReport, entry.item, entry.blocks, entry.compiled);
      const story = sourceReport.stories.filter(
        (candidate) =>
          candidate.storyId === entry.item.targetStoryId &&
          candidate.isActive &&
          candidate.storyContext === 'document-active' &&
          candidate.editSafety === 'safe-editable',
      );
      const activeFrames = sourceReport.textFrames.filter(
        (frame) =>
          frame.parentStoryId === entry.item.targetStoryId &&
          frame.isVisible &&
          frame.spreadType === 'document-spread',
      );
      if (!isV2) {
        if (story.length !== 1 || activeFrames.length !== 1) {
          throw new CompositionRefusalError('OVERFLOW_REQUIRES_ONE_ACTIVE_SOURCE_FRAME');
        }
      } else {
        if (story.length !== 1 || activeFrames.length === 0) {
          throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
        }
      }
      const sourceFlow = sourceFlows.find((candidate) => candidate.storyId === entry.item.targetStoryId);
      if (!isV2) {
        if (
          !sourceFlow ||
          sourceFlow.status !== 'verified-structural-chain' ||
          sourceFlow.orderedFrameIds.length !== 1 ||
          sourceFlow.pageIds.length !== 1
        ) {
          throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
        }
      } else {
        if (
          !sourceFlow ||
          sourceFlow.status !== 'verified-structural-chain' ||
          sourceFlow.orderedFrameIds.length === 0 ||
          sourceFlow.pageIds.length === 0
        ) {
          throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
        }
      }
    }

    let currentBytes = sourceIdmlBytes;
    let currentSession = sourceSession;
    const perArticleLayouts: OverflowLayoutResult[] = [];
    const collectedWarnings: string[] = [];

    for (let index = 0; index < validatedArticles.length; index++) {
      const entry = validatedArticles[index]!;
      const { item, blocks, compiled } = entry;
      const currentReport = currentSession.report;
      const currentFlow = analyzeStoryFlows(currentReport).find((candidate) => candidate.storyId === item.targetStoryId);
      if (!currentFlow || currentFlow.status !== 'verified-structural-chain' || currentFlow.orderedFrameIds.length === 0) {
        throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
      }
      const framesById = new Map(currentReport.textFrames.map((frame) => [frame.frameId, frame]));
      const orderedFrames = currentFlow.orderedFrameIds.map((frameId) => {
        const frame = framesById.get(frameId);
        if (!frame || frame.parentStoryId !== item.targetStoryId || !frame.isVisible || frame.spreadType !== 'document-spread') {
          throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
        }
        return frame;
      });

      const pageIndexById = buildDocumentPageIndexMap(currentReport);
      const frameGeometries: Array<{
        frame: IdmlTextFrameRecord;
        pageBounds: { top: number; left: number; bottom: number; right: number };
        frameBounds: { top: number; left: number; bottom: number; right: number };
        pageIndex: number;
      }> = [];

      for (const frame of orderedFrames) {
        if (!frame.bounds || !frame.pageId || !frame.spreadId) {
          throw new CompositionRefusalError('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
        }
        const spread = currentReport.spreads.find((candidate) => candidate.spreadId === frame.spreadId);
        const page = spread?.pages.find((candidate) => candidate.pageId === frame.pageId);
        if (!page?.rawBounds) {
          throw new CompositionRefusalError('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
        }
        const pageIndex = isV2 ? (pageIndexById.get(frame.pageId) ?? 0) : 0;
        frameGeometries.push({
          frame,
          pageBounds: page.rawBounds,
          frameBounds: frame.bounds,
          pageIndex,
        });
      }

      const templateGeom = frameGeometries[frameGeometries.length - 1]!;
      const frameWidthPt = Number((templateGeom.frameBounds.right - templateGeom.frameBounds.left).toFixed(4));
      const frameHeightPt = Number((templateGeom.frameBounds.bottom - templateGeom.frameBounds.top).toFixed(4));
      const pageWidthPt = Number((templateGeom.pageBounds.right - templateGeom.pageBounds.left).toFixed(4));
      const pageHeightPt = Number((templateGeom.pageBounds.bottom - templateGeom.pageBounds.top).toFixed(4));

      let typography: TypographyLockSpec;
      let frameGuttersPt: number[];
      if (!isV2) {
        const v1Profile = OVERFLOW_SAFE_V1_PROFILE_CONTENT;
        typography = {
          ...v1Profile.typography,
          marginsPt: { ...v1Profile.typography.marginsPt },
          insetPt: { ...v1Profile.typography.insetPt },
        };
        frameGuttersPt = orderedFrames.map(() => v1Profile.geometry.columnGutterPt);
      } else {
        const derived = resolveIdmlDerivedTypography({
          report: currentReport,
          articleItem: item,
          orderedFrames,
          templatePageBounds: templateGeom.pageBounds,
          templateFrameBounds: templateGeom.frameBounds,
        });
        typography = derived.typography;
        frameGuttersPt = derived.frameColumnGuttersPt;
        collectedWarnings.push(...derived.warnings);
      }

      const initialFrames: LayoutFrameGeometry[] = frameGeometries.map((fg, frameIdx) => ({
        frameId: fg.frame.frameId,
        pageIndex: fg.pageIndex,
        pageId: fg.frame.pageId!,
        spreadId: fg.frame.spreadId!,
        widthPt: Number((fg.frameBounds.right - fg.frameBounds.left).toFixed(4)),
        heightPt: Number((fg.frameBounds.bottom - fg.frameBounds.top).toFixed(4)),
        columnCount: fg.frame.columnCount ?? 1,
        columnGutterPt: frameGuttersPt[frameIdx] ?? 0,
        topPt: fg.frameBounds.top,
        leftPt: fg.frameBounds.left,
        pageBoundsPt: fg.pageBounds,
      }));

      const existingLinks: ExistingFrameThreadLink[] | undefined =
        initialFrames.length > 1
          ? initialFrames.map((frame, frameIdx) => ({
              frameId: frame.frameId,
              previousFrameId: frameIdx > 0 ? initialFrames[frameIdx - 1]!.frameId : null,
              nextFrameId: frameIdx < initialFrames.length - 1 ? initialFrames[frameIdx + 1]!.frameId : null,
            }))
          : undefined;

      const templateColumnCount = templateGeom.frame.columnCount ?? 1;
      const templateColumnGutterPt = frameGuttersPt[frameGuttersPt.length - 1] ?? 0;
      const generatedIdPrefix =
        isV2 && validatedArticles.length > 1 ? allocateCollisionFreePrefix(currentReport, index) : undefined;
      const targetPageBudget = isV2
        ? Math.max(profile.geometry.targetPageBudget, currentReport.counts.pages + profile.geometry.maxContinuationPages)
        : profile.geometry.targetPageBudget;

      const layout = solveOverflowLayout({
        storyId: item.targetStoryId,
        blocks,
        initialFrames,
        ...(existingLinks ? { existingLinks } : {}),
        typography,
        existingTotalPageCount: currentReport.counts.pages,
        pageBoundsPt: templateGeom.pageBounds,
        planRevision: request.planVersion,
        sourceDocumentSha256: currentReport.sha256,
        ...(generatedIdPrefix ? { generatedIdPrefix } : {}),
        policy: {
          allowFrameExpansion: profile.geometry.allowFrameExpansion,
          allowPageExpansion: profile.geometry.allowPageExpansion,
          maxContinuationFrames: profile.geometry.maxContinuationFrames,
          maxContinuationPages: profile.geometry.maxContinuationPages,
          targetPageBudget,
          templatePageGeometry: {
            pageWidthPt,
            pageHeightPt,
            frameWidthPt,
            frameHeightPt,
            columnCount: templateColumnCount,
            columnGutterPt: templateColumnGutterPt,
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
          `OVERFLOW_LAYOUT_REFUSED:${layout.diagnostics.map((diag) => diag.code).join(',') || layout.status}`,
        );
      }

      const composed = await composeMultiFrameIdmlFromOverflowLayout(currentBytes, layout, {
        expectedStoryId: item.targetStoryId,
        expectedSourceTextHash: layout.binding.sourceTextHash,
        expectedPlanRevision: request.planVersion,
        expectedSourceDocumentSha256: currentReport.sha256,
        expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
        resolveBlockStyle: (block) => {
          const resolvedParagraph = compiled.paragraphs[block.orderIndex];
          if (!resolvedParagraph) {
            throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_MISSING:${block.role}`);
          }
          return {
            paragraphStyleId: resolvedParagraph.paragraphStyleId,
            ...(resolvedParagraph.characterStyleId ? { characterStyleId: resolvedParagraph.characterStyleId } : {}),
            ...(resolvedParagraph.characterRuns ? { characterRuns: resolvedParagraph.characterRuns } : {}),
          };
        },
      });

      perArticleLayouts.push(layout);
      collectedWarnings.push(...composed.warnings);
      currentBytes = composed.buffer;

      if (index < validatedArticles.length - 1) {
        currentSession = await inspectIdmlArchiveSession(currentBytes, {
          fileId: `composition-step-${index + 1}`,
          fileName: `composition-step-${index + 1}.idml`,
        });
      }
    }

    const outputSha256 = sha256(currentBytes);
    const outputSession = await inspectIdmlArchiveSession(currentBytes, {
      fileId: 'composition-output',
      fileName: 'composition-output.idml',
    });
    const outputReport = outputSession.report;
    const outputFlows = analyzeStoryFlows(outputReport);

    let totalParagraphCount = 0;
    let totalCharacterCount = 0;

    for (let index = 0; index < validatedArticles.length; index++) {
      const { item, blocks, compiled } = validatedArticles[index]!;
      const layout = perArticleLayouts[index]!;
      const outStory = outputReport.stories.filter(
        (candidate) =>
          candidate.storyId === item.targetStoryId &&
          candidate.isActive &&
          candidate.storyContext === 'document-active' &&
          candidate.editSafety === 'safe-editable',
      );
      const outputFlow = outputFlows.find((candidate) => candidate.storyId === item.targetStoryId);
      if (
        outStory.length !== 1 ||
        !outputFlow ||
        outputFlow.status !== 'verified-structural-chain' ||
        outputFlow.orderedFrameIds.length !== layout.totalFramesUsed ||
        outputFlow.pageIds.length !== layout.totalPagesUsed
      ) {
        throw new CompositionRefusalError('OVERFLOW_OUTPUT_THREAD_QC_FAILED');
      }
      const outputStoryXml = outputSession.entries.get(outStory[0]!.filePath)?.buffer.toString('utf8');
      if (outputStoryXml === undefined) {
        throw new CompositionRefusalError('OVERFLOW_OUTPUT_STORY_ENTRY_MISSING');
      }
      const paragraphs = extractStoryParagraphsFromXml(outputStoryXml);
      const expectedText = blocks.map((block) => block.text.replace(/\r\n?|\n/g, '\u2028')).join('');
      const actualText = paragraphs.map((paragraph) => paragraph.text).join('');
      const expectedStyles = compiled.paragraphs.map((paragraph) => paragraph.paragraphStyleId);
      if (
        paragraphs.length !== blocks.length ||
        actualText !== expectedText ||
        paragraphs.some((paragraph, pIdx) => paragraph.paragraphStyleId !== expectedStyles[pIdx])
      ) {
        throw new CompositionRefusalError('OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED');
      }
      for (let pIdx = 0; pIdx < compiled.paragraphs.length; pIdx++) {
        const expectedParagraph = compiled.paragraphs[pIdx]!;
        const actualParagraph = paragraphs[pIdx]!;
        if (expectedParagraph.characterRuns && expectedParagraph.characterRuns.length > 0) {
          const expectedRuns = expectedParagraph.characterRuns.map((run) => ({
            text: run.text.replace(/\r\n?|\n/g, '\u2028'),
            characterStyleId: run.characterStyleId ?? expectedParagraph.characterStyleId,
          }));
          const actualRuns = (
            actualParagraph.characterRuns ?? [
              {
                text: actualParagraph.text,
                characterStyleId: actualParagraph.characterStyleId,
              },
            ]
          ).map((run) => ({
            text: run.text,
            characterStyleId: run.characterStyleId,
          }));
          if (JSON.stringify(actualRuns) !== JSON.stringify(expectedRuns)) {
            throw new CompositionRefusalError('OVERFLOW_OUTPUT_RUN_FIDELITY_FAILED');
          }
        }
      }
      totalParagraphCount += paragraphs.length;
      totalCharacterCount += actualText.length;
    }

    const qcReport = await validateIssueCompositionOutput(
      sourceIdmlBytes,
      currentBytes,
      validatedArticles.map(({ item, compiled }) => ({
        storyId: item.targetStoryId,
        paragraphs: compiled.paragraphs,
      })),
      { allowLayoutSpreadChanges: true, sourceSession, outputSession },
    );
    const unchangedEntryCount = qcReport.unchangedEntryCount;

    const isSingleLayout = perArticleLayouts.length === 1;
    const firstLayout = perArticleLayouts[0]!;
    const sourceTextHash = isSingleLayout
      ? firstLayout.binding.sourceTextHash
      : sha256(perArticleLayouts.map((layout) => layout.binding.sourceTextHash).join(':'));
    const frameAssignmentsHash = isSingleLayout
      ? firstLayout.binding.frameAssignmentsHash
      : sha256(perArticleLayouts.map((layout) => layout.binding.frameAssignmentsHash).join(':'));
    const typographyHash = isSingleLayout
      ? firstLayout.binding.typographyHash
      : sha256(perArticleLayouts.map((layout) => layout.binding.typographyHash).join(':'));
    const overflowLayoutSha256 = isSingleLayout
      ? sha256(JSON.stringify(firstLayout))
      : sha256(JSON.stringify(perArticleLayouts));
    const orderedFrameIds = perArticleLayouts.flatMap((layout) => layout.binding.orderedFrameIds);
    const totalPagesUsed = isSingleLayout ? firstLayout.totalPagesUsed : outputReport.counts.pages;
    const totalFramesUsed = perArticleLayouts.reduce((sum, layout) => sum + layout.totalFramesUsed, 0);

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
      paragraphCount: totalParagraphCount,
      characterCount: totalCharacterCount,
    };

    return {
      buffer: currentBytes,
      outputSha256,
      sourceTextHash,
      frameAssignmentsHash,
      typographyHash,
      overflowLayoutSha256,
      orderedFrameIds,
      totalPagesUsed,
      totalFramesUsed,
      paragraphCount: totalParagraphCount,
      characterCount: totalCharacterCount,
      producerBinding,
      warnings: [...collectedWarnings, 'Approximate structural output only; native layout and overset were not measured.'],
      structuralValidationReport: {
        status: 'passed',
        sourceSha256: request.idmlSourceSha256,
        outputSha256,
        sourceBytesPreserved: true,
        verifiedStories: validatedArticles.map(({ item }) => item.targetStoryId),
        unchangedEntryCount,
        nativeLayoutVerified: false,
      },
    };
  });
}

export async function composeOverflowSafeV1(input: {
  request: IssueCompositionRequest;
  sourceIdmlBytes: Buffer;
  article: StructuredArticle;
  sourceDocxBytes: Buffer;
}): Promise<OverflowSafeCompositionResult> {
  return composeOverflowSafe({
    request: input.request,
    sourceIdmlBytes: input.sourceIdmlBytes,
    articles: [{ article: input.article, sourceDocxBytes: input.sourceDocxBytes }],
  });
}
