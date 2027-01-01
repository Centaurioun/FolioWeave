import { reconcileEditorialContent } from './editorial-reconciliation.ts';
import crypto from 'node:crypto';
import {
  buildDocxContentLedger,
  projectDocxLedgerParagraphs,
  type DocxLedgerProjectionResult,
} from '../../packages/docx-core/src/index.ts';
import {
  inspectIdmlArchiveSession,
  withIdmlArchiveSessionScope,
} from '../../packages/idml-core/src/index.ts';
import {
  analyzeStoryFlows,
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  type OverflowLayoutResult,
} from '../../packages/story-flow/src/index.ts';
import {
  canonicalizeIssueCompositionProposal,
  type CompositionProfileCatalogItem,
  type CompositionProfileRef,
  type IssueCompositionRequest,
} from '../../packages/contracts/src/index.ts';
import type {
  IdmlSpreadRecord,
  IdmlTextFrameRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  CompositionRefusalError,
  hasCompiledBlockContent,
  validateAndResolveCompiledArticle,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from './issue-composition-qc.ts';
import {
  resolveIdmlDerivedTypography,
  type ResolvedIdmlDerivedTypography,
} from './overflow-profile-geometry.ts';
import {
  aggregateOverflowLayoutSummary,
  assertRequestArticleCardinality,
  assertSourceStoryChainValid,
  composeSingleArticleOverflowStep,
  validateArticleStyleMappingsAgainstReport,
  verifyComposedArticleOutput,
  type ValidatedOverflowArticle,
} from './overflow-composition-steps.ts';

export { CompositionRefusalError, resolveIdmlDerivedTypography, type ResolvedIdmlDerivedTypography };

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
    marginsPt: Object.freeze({ ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK.marginsPt }),
    paragraphSpaceAfterPt: 6,
    avgCharWidthRatio: 0.56,
  }),
  geometry: Object.freeze({
    continuationPage: 'match-inspected-initial-page-v1',
    marginPolicy: 'idml-margin-preference-with-36pt-fallback-v1',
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

async function validateAllOverflowArticleSources(
  request: IssueCompositionRequest,
  articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>,
): Promise<ValidatedOverflowArticle[]> {
  const validatedArticles: ValidatedOverflowArticle[] = [];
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
    validatedArticles.push({ item, article: resolvedInput.article, ...validated });
  }
  return validatedArticles;
}

async function runOverflowArticleSteps(input: {
  validatedArticles: readonly ValidatedOverflowArticle[];
  isV2: boolean;
  profile: OverflowSafeProfileContent;
  planVersion: number;
  sourceIdmlBytes: Buffer;
  sourceSession: Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
}) {
  let currentBytes = input.sourceIdmlBytes;
  let currentSession = input.sourceSession;
  const perArticleLayouts: OverflowLayoutResult[] = [];
  const perArticleInitialFrameIds: string[][] = [];
  const collectedWarnings: string[] = [];

  for (let index = 0; index < input.validatedArticles.length; index++) {
    const step = await composeSingleArticleOverflowStep({
      entry: input.validatedArticles[index]!,
      articleIndex: index,
      totalArticles: input.validatedArticles.length,
      isV2: input.isV2,
      v1Typography: OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography,
      v1ColumnGutterPt: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.columnGutterPt,
      v2FallbackColumnGutterPt: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_CONTENT.geometry.fallbackColumnGutterPt,
      geometry: input.profile.geometry,
      planVersion: input.planVersion,
      currentBytes,
      currentSession,
    });
    perArticleLayouts.push(step.layout);
    perArticleInitialFrameIds.push(step.initialFrameIds);
    collectedWarnings.push(...step.warnings);
    currentBytes = step.buffer;
    if (index < input.validatedArticles.length - 1) {
      currentSession = await inspectIdmlArchiveSession(currentBytes, {
        fileId: `composition-step-${index + 1}`,
        fileName: `composition-step-${index + 1}.idml`,
      });
    }
  }
  return { currentBytes, perArticleLayouts, perArticleInitialFrameIds, collectedWarnings };
}

function buildOverflowCompositionResult(input: {
  request: IssueCompositionRequest;
  reference: CompositionProfileRef;
  profile: OverflowSafeProfileContent;
  validatedArticles: readonly ValidatedOverflowArticle[];
  currentBytes: Buffer;
  outputSha256: string;
  outputSession: Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
  perArticleLayouts: readonly OverflowLayoutResult[];
  totalParagraphCount: number;
  totalCharacterCount: number;
  unchangedEntryCount: number;
  collectedWarnings: readonly string[];
}): OverflowSafeCompositionResult {
  const summary = aggregateOverflowLayoutSummary(input.perArticleLayouts, input.outputSession.report.counts.pages);
  const producerBinding: OverflowSafeCompositionResult['producerBinding'] = {
    producer: 'overflow-safe-v1',
    implementationId: input.profile.implementationId,
    profileRef: { ...input.reference },
    sourceTextHash: summary.sourceTextHash,
    frameAssignmentsHash: summary.frameAssignmentsHash,
    typographyHash: summary.typographyHash,
    overflowLayoutSha256: summary.overflowLayoutSha256,
    orderedFrameIds: summary.orderedFrameIds,
    totalPagesUsed: summary.totalPagesUsed,
    totalFramesUsed: summary.totalFramesUsed,
    paragraphCount: input.totalParagraphCount,
    characterCount: input.totalCharacterCount,
  };
  return {
    editorialReconciliation: reconcileEditorialContent(
      input.validatedArticles.map((entry) => entry.compiled),
      input.outputSession,
    ),
    overflowLayoutJson: summary.overflowLayoutJson,
    buffer: input.currentBytes,
    outputSha256: input.outputSha256,
    sourceTextHash: summary.sourceTextHash,
    frameAssignmentsHash: summary.frameAssignmentsHash,
    typographyHash: summary.typographyHash,
    overflowLayoutSha256: summary.overflowLayoutSha256,
    orderedFrameIds: summary.orderedFrameIds,
    totalPagesUsed: summary.totalPagesUsed,
    totalFramesUsed: summary.totalFramesUsed,
    paragraphCount: input.totalParagraphCount,
    characterCount: input.totalCharacterCount,
    producerBinding,
    warnings: [...input.collectedWarnings, 'Approximate structural output only; native layout and overset were not measured.'],
    structuralValidationReport: {
      status: 'passed',
      sourceSha256: input.request.idmlSourceSha256,
      outputSha256: input.outputSha256,
      sourceBytesPreserved: true,
      verifiedStories: input.validatedArticles.map(({ item }) => item.targetStoryId),
      unchangedEntryCount: input.unchangedEntryCount,
      nativeLayoutVerified: false,
    },
  };
}

function verifyAllComposedArticleOutputs(input: {
  validatedArticles: readonly ValidatedOverflowArticle[];
  perArticleLayouts: readonly OverflowLayoutResult[];
  perArticleInitialFrameIds: readonly string[][];
  outputSession: Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
}): { totalParagraphCount: number; totalCharacterCount: number } {
  const outputFlows = analyzeStoryFlows(input.outputSession.report);
  let totalParagraphCount = 0;
  let totalCharacterCount = 0;
  for (let index = 0; index < input.validatedArticles.length; index++) {
    const counts = verifyComposedArticleOutput({
      entry: input.validatedArticles[index]!,
      layout: input.perArticleLayouts[index]!,
      initialFrameIds: input.perArticleInitialFrameIds[index] ?? [],
      outputSession: input.outputSession,
      outputFlows,
    });
    totalParagraphCount += counts.paragraphCount;
    totalCharacterCount += counts.characterCount;
  }
  return { totalParagraphCount, totalCharacterCount };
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
    assertRequestArticleCardinality(request, articles, isV2);

    const validatedArticles = await validateAllOverflowArticleSources(request, articles);
    const sourceSession = await inspectIdmlArchiveSession(sourceIdmlBytes, {
      fileId: request.idmlSourceFileId,
      fileName: 'composition-source.idml',
    });
    const sourceReport = sourceSession.report;
    if (sourceReport.sha256 !== request.idmlSourceSha256) {
      throw new CompositionRefusalError('OVERFLOW_SOURCE_IDML_HASH_MISMATCH');
    }

    const sourceFlows = analyzeStoryFlows(sourceReport);
    for (const entry of validatedArticles) {
      validateArticleStyleMappingsAgainstReport(sourceReport, entry.item, entry.blocks, entry.compiled);
      assertSourceStoryChainValid(sourceReport, sourceFlows, entry.item.targetStoryId);
    }

    const { currentBytes, perArticleLayouts, perArticleInitialFrameIds, collectedWarnings } =
      await runOverflowArticleSteps({
        validatedArticles,
        isV2,
        profile,
        planVersion: request.planVersion,
        sourceIdmlBytes,
        sourceSession,
      });

    const outputSha256 = sha256(currentBytes);
    const outputSession = await inspectIdmlArchiveSession(currentBytes, {
      fileId: 'composition-output',
      fileName: 'composition-output.idml',
    });
    const { totalParagraphCount, totalCharacterCount } = verifyAllComposedArticleOutputs({
      validatedArticles,
      perArticleLayouts,
      perArticleInitialFrameIds,
      outputSession,
    });
    const qcReport = await validateIssueCompositionOutput(
      sourceIdmlBytes,
      currentBytes,
      validatedArticles.map(({ item, compiled }) => ({ storyId: item.targetStoryId, paragraphs: compiled.paragraphs })),
      { allowLayoutSpreadChanges: true, sourceSession, outputSession },
    );

    return buildOverflowCompositionResult({
      request,
      reference,
      profile,
      validatedArticles,
      currentBytes,
      outputSha256,
      outputSession,
      perArticleLayouts,
      totalParagraphCount,
      totalCharacterCount,
      unchangedEntryCount: qcReport.unchangedEntryCount,
      collectedWarnings,
    });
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
