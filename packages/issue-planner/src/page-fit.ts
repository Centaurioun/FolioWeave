import {
  type ArticleClassificationReport,
  type DesignDnaRecommendation,
  type EditorialContentRole,
  type HeuristicOversetRisk,
  type LayoutArchetype,
  type ManuscriptMetrics,
  type OfflinePageFitEvidenceClassification,
  type PageFitMeasurementRecord,
  PageFitMeasurementRecordSchema,
  type PageRangeEstimate,
  SCHEMA_VERSION,
  type StructuredArticle,
} from '../../contracts/src/index.ts';
import { classifyArticleStructure } from './article-classification.ts';
import {
  solveOverflowLayout,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OverflowExpansionPolicy,
  type OverflowLayoutResult,
  type TypographyLockSpec,
  type ExistingFrameThreadLink,
} from '../../story-flow/src/overflow-layout.ts';

export interface PageFitMeasurementInput {
  articleId: string;
  contentRole: EditorialContentRole;
  metrics: ManuscriptMetrics;
  archetype?: LayoutArchetype;
  designDnaRecommendation?: DesignDnaRecommendation;
  /**
   * If a caller attempts to pass unverified Design DNA confidence or geometry
   * as calibrated native measurement, the engine must reject it.
   */
  claimCalibratedFromDesignDna?: boolean;
  /**
   * If a caller attempts to claim native-app-verified offline without authorized
   * Adobe InDesign host evidence, the engine must reject it.
   */
  claimedEvidenceClassification?: string;
}

export interface PageFitMeasurementAdapter {
  readonly mode: 'offline-heuristic';
  measureArticleFit(input: PageFitMeasurementInput): PageFitMeasurementRecord;
  estimateFromStructuredArticle(
    article: StructuredArticle,
    options?: {
      classification?: ArticleClassificationReport;
      archetype?: LayoutArchetype;
      designDnaRecommendation?: DesignDnaRecommendation;
    }
  ): PageFitMeasurementRecord;
}

/**
 * Guardrail for Roadmap #33 & AGENTS.md Invariant #4:
 * Offline page-fit adapters must NEVER fabricate `native-app-verified` proofs
 * or treat inferred Design DNA confidence/geometry/supportCount as calibrated
 * native InDesign measurements.
 */
export function assertOfflinePageFitHonesty(options: {
  claimedEvidenceClassification?: string;
  claimCalibratedFromDesignDna?: boolean;
  nativeLayoutVerified?: boolean;
  estimatedPages?: { min: number; max: number; source?: string };
}): void {
  if (options.claimedEvidenceClassification === 'native-app-verified') {
    throw new Error(
      'FABRICATED_NATIVE_FIT_REJECTED: Offline issue planning cannot claim "native-app-verified" page-fit evidence without an authorized Adobe InDesign host measurement.'
    );
  }
  if (options.nativeLayoutVerified === true) {
    throw new Error(
      'FABRICATED_NATIVE_FIT_REJECTED: Offline issue planning cannot set nativeLayoutVerified=true.'
    );
  }
  if (options.claimCalibratedFromDesignDna === true) {
    throw new Error(
      'UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED: Inferred Design DNA geometry, support counts, and confidence scores are uncalibrated heuristics and cannot be treated as native page-fit measurements.'
    );
  }
  if (options.estimatedPages) {
    if (
      options.estimatedPages.source !== undefined &&
      options.estimatedPages.source !== 'heuristic-unmeasured'
    ) {
      throw new Error(
        `FABRICATED_NATIVE_FIT_REJECTED: PageRangeEstimate.source must be "heuristic-unmeasured" in offline mode (got "${options.estimatedPages.source}").`
      );
    }
    if (
      !Number.isInteger(options.estimatedPages.min) ||
      !Number.isInteger(options.estimatedPages.max) ||
      options.estimatedPages.min < 1 ||
      options.estimatedPages.min > options.estimatedPages.max
    ) {
      throw new Error(
        `GECERSIZ_SAYFA_ARALIGI: Geçersiz sayfa aralığı (min=${options.estimatedPages.min}, max=${options.estimatedPages.max}).`
      );
    }
  }
}

export function computeHeuristicPageRangeFromMetrics(
  metrics: ManuscriptMetrics,
  contentRole: EditorialContentRole,
  archetype?: LayoutArchetype,
  designDnaRecommendation?: DesignDnaRecommendation
): {
  estimatedPages: PageRangeEstimate;
  evidenceClassification: OfflinePageFitEvidenceClassification;
  oversetRisk: HeuristicOversetRisk;
  warnings: string[];
} {
  const words = Math.max(0, metrics.wordCount);
  const imageCount = Math.max(0, metrics.imageCount);
  const tableCount = Math.max(0, metrics.tableCount);
  const footnoteCount = Math.max(0, metrics.footnoteCount);
  const warnings: string[] = [];

  const effectiveRole = archetype?.contentRole && archetype.contentRole !== 'other'
    ? archetype.contentRole
    : contentRole;

  // Base heuristic density model (~290-460 words/page depending on role and visual apparatus)
  let baseMin: number;
  let baseMax: number;

  if (effectiveRole === 'poetry') {
    baseMin = Math.max(1, Math.ceil(words / 220) + (imageCount > 0 ? 1 : 0));
    baseMax = Math.max(baseMin, Math.ceil(words / 140) + imageCount + tableCount);
  } else {
    baseMin = Math.max(1, Math.ceil(words / 460) + (imageCount > 0 ? 1 : 0));
    baseMax = Math.max(
      baseMin + 1,
      Math.ceil(words / 290) + Math.ceil(imageCount * 0.6) + tableCount + (footnoteCount > 6 ? 1 : 0) + 1
    );
  }

  let evidenceClassification: OfflinePageFitEvidenceClassification = 'heuristic-unmeasured';
  let oversetRisk: HeuristicOversetRisk = 'unknown-unmeasured';

  if (designDnaRecommendation) {
    evidenceClassification = 'approximate-structural-idml';
    const targetArchetypePages = designDnaRecommendation.pageCount;
    if (baseMin > targetArchetypePages) {
      oversetRisk = 'high-heuristic';
      warnings.push(
        `Sezgisel en düşük sayfa ihtiyacı (${baseMin} s.), seçilen Design DNA arketipinin sayfa kapasitesini (${targetArchetypePages} s.) aşıyor (yüksek taşma riski).`
      );
      baseMax = Math.max(baseMax, baseMin);
    } else if (baseMax > targetArchetypePages + 1) {
      oversetRisk = 'moderate-heuristic';
      warnings.push(
        `Sezgisel üst sayfa tahmini (${baseMax} s.), Design DNA arketipinin sayfa sayısını (${targetArchetypePages} s.) aşabilir.`
      );
      baseMin = Math.min(baseMin, targetArchetypePages);
      baseMax = Math.max(targetArchetypePages, baseMax);
    } else {
      oversetRisk = 'low-heuristic';
      baseMin = targetArchetypePages;
      baseMax = Math.max(targetArchetypePages, Math.min(baseMax, targetArchetypePages + 1));
    }
  } else if (archetype) {
    evidenceClassification = 'approximate-structural-idml';
    oversetRisk = words > 1800 ? 'moderate-heuristic' : 'low-heuristic';
  } else {
    evidenceClassification = 'heuristic-unmeasured';
    oversetRisk = words > 2200 ? 'high-heuristic' : words > 1200 ? 'moderate-heuristic' : 'low-heuristic';
  }

  const roleNote =
    effectiveRole === 'poetry'
      ? 'Şiir/kısa metin geniş boşluklu tek sütun sezgisel tahmini'
      : effectiveRole === 'interview'
      ? 'Söyleşi açılış görseli ve soru-cevap akışı sezgisel tahmini'
      : 'Kelime sayısı, görsel ve tablo yoğunluğuna dayalı sezgisel (ölçülmemiş) tahmin';

  const dnaNote = designDnaRecommendation
    ? ` Design DNA adayı (${designDnaRecommendation.archetypeId}, ${designDnaRecommendation.pageCount} s., kalibre edilmemiş sezgisel uyum=${designDnaRecommendation.heuristicAffinityScore}).`
    : '';

  const estimatedPages: PageRangeEstimate = {
    min: baseMin,
    max: Math.max(baseMin, baseMax),
    source: 'heuristic-unmeasured',
    rationale: `${words} kelime, ${imageCount} görsel, ${tableCount} tablo, ${footnoteCount} dipnot (${roleNote}).${dnaNote} Gerçek sayfa sığdırma ölçümü yerel InDesign dizgi motoru gerektirir.`,
  };

  return {
    estimatedPages,
    evidenceClassification,
    oversetRisk,
    warnings,
  };
}

export class OfflineHeuristicPageFitAdapter implements PageFitMeasurementAdapter {
  public readonly mode = 'offline-heuristic' as const;

  public measureArticleFit(input: PageFitMeasurementInput): PageFitMeasurementRecord {
    assertOfflinePageFitHonesty({
      claimedEvidenceClassification: input.claimedEvidenceClassification,
      claimCalibratedFromDesignDna: input.claimCalibratedFromDesignDna,
    });

    const { estimatedPages, evidenceClassification, oversetRisk, warnings } =
      computeHeuristicPageRangeFromMetrics(
        input.metrics,
        input.contentRole,
        input.archetype,
        input.designDnaRecommendation
      );

    const record: PageFitMeasurementRecord = {
      schemaVersion: SCHEMA_VERSION,
      articleId: input.articleId,
      ...(input.designDnaRecommendation?.archetypeId
        ? { archetypeId: input.designDnaRecommendation.archetypeId }
        : input.archetype?.archetypeId
        ? { archetypeId: input.archetype.archetypeId }
        : {}),
      estimatedPages,
      evidenceClassification,
      oversetRisk,
      wordCount: input.metrics.wordCount,
      imageCount: input.metrics.imageCount,
      tableCount: input.metrics.tableCount,
      footnoteCount: input.metrics.footnoteCount,
      uncalibratedDesignDnaAffinity: input.designDnaRecommendation
        ? input.designDnaRecommendation.heuristicAffinityScore
        : null,
      nativeLayoutVerified: false,
      rationale: estimatedPages.rationale ?? 'Sezgisel (ölçülmemiş) sayfa sığdırma tahmini.',
      warnings,
    };

    return PageFitMeasurementRecordSchema.parse(record);
  }

  public estimateFromStructuredArticle(
    article: StructuredArticle,
    options?: {
      classification?: ArticleClassificationReport;
      archetype?: LayoutArchetype;
      designDnaRecommendation?: DesignDnaRecommendation;
    }
  ): PageFitMeasurementRecord {
    const classification = options?.classification ?? classifyArticleStructure(article);
    const resolvedRole = (
      classification.articleType.status === 'classified' && classification.articleType.value
        ? classification.articleType.value
        : article.editorialType
    ) as EditorialContentRole;

    return this.measureArticleFit({
      articleId: article.articleId,
      contentRole: resolvedRole,
      metrics: classification.manuscriptMetrics,
      archetype: options?.archetype,
      designDnaRecommendation: options?.designDnaRecommendation,
    });
  }
}

export interface FrameAwarePageFitInput {
  readonly storyId: string;
  readonly articleId: string;
  readonly contentRole: EditorialContentRole;
  readonly metrics: ManuscriptMetrics;
  readonly blocks: readonly EditorialFlowBlock[];
  readonly initialFrames: readonly LayoutFrameGeometry[];
  readonly typography: TypographyLockSpec;
  readonly proposedTypography?: TypographyLockSpec;
  readonly policy: OverflowExpansionPolicy;
  readonly existingLinks?: readonly ExistingFrameThreadLink[];
  readonly existingTotalPageCount?: number;
  readonly reservedFrameIds?: ReadonlySet<string> | readonly string[];
  readonly reservedPageIds?: ReadonlySet<string> | readonly string[];
  readonly reservedSpreadIds?: ReadonlySet<string> | readonly string[];
  readonly archetype?: LayoutArchetype;
  readonly designDnaRecommendation?: DesignDnaRecommendation;
  readonly claimedEvidenceClassification?: string;
  readonly claimCalibratedFromDesignDna?: boolean;
}

export interface FrameAwarePageFitResult {
  readonly pageFitRecord: PageFitMeasurementRecord;
  readonly overflowLayout: OverflowLayoutResult;
  readonly hasOverset: boolean;
  readonly nativeLayoutVerified: false;
  readonly proofLabel: 'approximate-structural-idml';
}

/**
 * Browser-safe bridge combining the existing offline heuristic page-fit adapter
 * with the layout-aware, typography-preserving overflow solver.
 * Always preserves honest offline classification (`nativeLayoutVerified: false`,
 * `proofLabel: 'approximate-structural-idml'`).
 */
export function estimateFrameAwarePageFit(input: FrameAwarePageFitInput): FrameAwarePageFitResult {
  const adapter = new OfflineHeuristicPageFitAdapter();
  const pageFitRecord = adapter.measureArticleFit({
    articleId: input.articleId,
    contentRole: input.contentRole,
    metrics: input.metrics,
    archetype: input.archetype,
    designDnaRecommendation: input.designDnaRecommendation,
    claimedEvidenceClassification: input.claimedEvidenceClassification,
    claimCalibratedFromDesignDna: input.claimCalibratedFromDesignDna,
  });

  const overflowLayout = solveOverflowLayout({
    storyId: input.storyId,
    blocks: input.blocks,
    initialFrames: input.initialFrames,
    typography: input.typography,
    proposedTypography: input.proposedTypography,
    policy: input.policy,
    existingLinks: input.existingLinks,
    existingTotalPageCount: input.existingTotalPageCount,
    reservedFrameIds: input.reservedFrameIds,
    reservedPageIds: input.reservedPageIds,
    reservedSpreadIds: input.reservedSpreadIds,
  });

  return {
    pageFitRecord,
    overflowLayout,
    hasOverset: overflowLayout.hasOverset,
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}
