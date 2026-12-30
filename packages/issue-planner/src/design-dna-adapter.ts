import {
  type DesignDnaDiagnosticReason,
  type DesignDnaLifecycleStatus,
  type DesignDnaRecommendation,
  type DesignDnaRetrievalResult,
  DesignDnaRetrievalResultSchema,
  type EditorialContentRole,
  type IssuePlanArticleItem,
  type ManuscriptMetrics,
} from '../../contracts/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from './index.ts';
import { computeHeuristicPageRangeFromMetrics } from './page-fit.ts';

/**
 * Duck-typed interface matching PR #41 `ProvenanceRichLayoutArchetype` without
 * creating a compile-time dependency on the unmerged `packages/design-dna` package.
 */
export interface DesignDnaArchetypeLike {
  archetypeId: string;
  designEraId: string;
  label: string;
  description?: string;
  pageCount: number;
  contentRole: EditorialContentRole;
  provenance: {
    issueId: string;
    issueFileName?: string;
    sourceSha256?: string;
    spreadId?: string;
    pageId?: string;
    pageNumber?: number;
    measurementConfidence?: number;
    reviewLifecycleStatus: DesignDnaLifecycleStatus;
    reviewedBy?: string;
  };
  hardConstraints?: {
    minWords?: number;
    maxWords?: number;
    minImages?: number;
    maxImages?: number;
    requiresOpener?: boolean;
    supportsTables?: boolean;
    supportsFootnotes?: boolean;
  };
  softConstraints?: {
    optimalWords?: number;
    targetWhitespaceRatio?: number;
  };
  supportCount?: number;
  status?: 'unverified' | 'inferred-candidate' | 'sample-only' | 'verified' | 'rejected';
  /**
   * Any attempt to pass an archetype claiming calibrated native measurements
   * from static Design DNA extraction must be rejected.
   */
  calibratedNativeMeasurement?: boolean;
}

export interface DesignDnaLibraryLike {
  archetypes?: ReadonlyArray<DesignDnaArchetypeLike>;
  getArchetype?: (archetypeId: string) => DesignDnaArchetypeLike | undefined;
  queryArchetypes?: (request: unknown) => {
    status: 'matched' | 'no-match';
    candidates?: ReadonlyArray<{
      archetypeId: string;
      label: string;
      overallScore: number;
      confidence?: number;
      factorBreakdown?: Record<string, { score?: number; rationale?: string } | number>;
      provenance: DesignDnaArchetypeLike['provenance'];
    }>;
    diagnosticReasons?: ReadonlyArray<DesignDnaDiagnosticReason>;
    recommendedAction?: string;
  };
}

export interface DesignDnaRetrievalOptions {
  targetPageBudget?: number;
  minimumAffinityThreshold?: number;
  requireExactRoleMatch?: boolean;
  treatInferredConfidenceAsCalibrated?: boolean;
}

export interface DesignDnaProvider {
  isAvailable(): boolean;
  retrieveArchetypes(
    eraId: string,
    role: EditorialContentRole,
    metrics: ManuscriptMetrics,
    options?: DesignDnaRetrievalOptions
  ): DesignDnaRetrievalResult;
  assertEraCompatibility(eraId: string, archetypeIds: readonly string[]): void;
  getArchetype(archetypeId: string): DesignDnaArchetypeLike | undefined;
}

export function isVerifiedRealProvenance(
  provenance?: {
    issueId?: string;
    sourceSha256?: string;
    reviewLifecycleStatus?: DesignDnaLifecycleStatus;
  },
  status?: string
): boolean {
  // This offline boundary receives declarations, not source bytes or an authenticated
  // artifact receipt. Neither an approved label nor a SHA-shaped string verifies
  // source identity or confirms an article-to-Story binding. Keep review required.
  void provenance;
  void status;
  return false;
}

export class OfflineFallbackDesignDnaProvider implements DesignDnaProvider {
  public isAvailable(): boolean {
    return false;
  }

  public retrieveArchetypes(
    eraId: string,
    _role: EditorialContentRole,
    _metrics: ManuscriptMetrics,
    options?: DesignDnaRetrievalOptions
  ): DesignDnaRetrievalResult {
    if (options?.treatInferredConfidenceAsCalibrated) {
      throw new Error(
        'UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED: Offline Design DNA confidence cannot be treated as calibrated native measurement.'
      );
    }
    return DesignDnaRetrievalResultSchema.parse({
      status: 'no-match',
      targetDesignEraId: eraId,
      recommendations: [],
      diagnosticReasons: [
        {
          code: 'DESIGN_DNA_ENGINE_OFFLINE',
          message:
            'Design DNA motoru bu çalışma ortamında aktif değil; temel şablon kuralları ve sezgisel sayfa tahmini devrede.',
        },
      ],
      recommendedAction:
        'Mizanpaj arketipi manuel olarak atanmalı veya onaylı Design DNA kütüphanesi bağlanmalıdır.',
    });
  }

  public assertEraCompatibility(_eraId: string, _archetypeIds: readonly string[]): void {
    // No era registry loaded in offline fallback mode
  }

  public getArchetype(_archetypeId: string): DesignDnaArchetypeLike | undefined {
    return undefined;
  }
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

function isRejectedArchetype(arch: DesignDnaArchetypeLike): boolean {
  return arch.provenance.reviewLifecycleStatus === 'rejected' || arch.status === 'rejected';
}

function checkArchetypeEligibility(
  arch: DesignDnaArchetypeLike,
  role: EditorialContentRole,
  metrics: ManuscriptMetrics
): DesignDnaDiagnosticReason | null {
  const hard = arch.hardConstraints ?? {};

  if (arch.contentRole !== role && arch.contentRole !== 'other') {
    return {
      code: 'ROLE_MISMATCH_ALL',
      message: `"${arch.archetypeId}" arketipi "${arch.contentRole}" rolü içindir ("${role}" ile uyuşmuyor).`,
      candidateArchetypeId: arch.archetypeId,
    };
  }

  if (metrics.tableCount > 0 && hard.supportsTables === false) {
    return {
      code: 'TABLES_UNSUPPORTED_IN_ERA',
      message: `"${arch.archetypeId}" tablo içeren makaleleri (${metrics.tableCount} tablo) desteklemiyor.`,
      candidateArchetypeId: arch.archetypeId,
    };
  }

  if (metrics.footnoteCount > 0 && hard.supportsFootnotes === false) {
    return {
      code: 'FOOTNOTES_UNSUPPORTED_IN_ERA',
      message: `"${arch.archetypeId}" dipnot içeren makaleleri (${metrics.footnoteCount} dipnot) desteklemiyor.`,
      candidateArchetypeId: arch.archetypeId,
    };
  }

  // Allow up to 25% heuristic tolerance before hard disqualification.
  if (hard.maxWords !== undefined && metrics.wordCount > hard.maxWords * 1.25) {
    return {
      code: 'WORD_OVERSET_EXCESSIVE',
      message: `Makale kelime sayısı (${metrics.wordCount}), "${arch.archetypeId}" üst sınırını (${hard.maxWords}) aşırı aşıyor.`,
      candidateArchetypeId: arch.archetypeId,
    };
  }

  if (hard.minWords !== undefined && metrics.wordCount < hard.minWords * 0.5) {
    return {
      code: 'WORD_UNDERSET_EXCESSIVE',
      message: `Makale kelime sayısı (${metrics.wordCount}), "${arch.archetypeId}" alt sınırının (${hard.minWords}) çok altında.`,
      candidateArchetypeId: arch.archetypeId,
    };
  }

  if (
    (hard.minImages !== undefined && metrics.imageCount < hard.minImages) ||
    (hard.maxImages !== undefined && metrics.imageCount > hard.maxImages)
  ) {
    return {
      code: 'IMAGE_SLOT_DEFICIT',
      message: `Makale görsel sayısı (${metrics.imageCount}), "${arch.archetypeId}" görsel yuvası sınırlarıyla (${hard.minImages ?? 0}..${hard.maxImages ?? '∞'}) uyuşmuyor.`,
      candidateArchetypeId: arch.archetypeId,
    };
  }

  return null;
}

function scoreArchetypeAffinity(
  arch: DesignDnaArchetypeLike,
  role: EditorialContentRole,
  metrics: ManuscriptMetrics,
  options?: DesignDnaRetrievalOptions
): {
  heuristicAffinityScore: number;
  roleFit: number;
  wordCountFit: number;
  optimalWords: number;
} {
  const hard = arch.hardConstraints ?? {};
  const roleFit = arch.contentRole === role ? 1.0 : 0.65;
  const optimalWords =
    arch.softConstraints?.optimalWords ??
    (hard.minWords !== undefined && hard.maxWords !== undefined
      ? Math.round((hard.minWords + hard.maxWords) / 2)
      : arch.pageCount * 400);
  const wordDiffRatio = Math.abs(metrics.wordCount - optimalWords) / Math.max(100, optimalWords);
  const wordCountFit = Math.max(0.1, Math.min(1.0, 1.0 - wordDiffRatio * 0.6));

  const imageFit =
    hard.minImages !== undefined || hard.maxImages !== undefined
      ? 1.0
      : metrics.imageCount > 0
        ? 0.85
        : 0.95;

  const structuralFit =
    (metrics.tableCount === 0 || hard.supportsTables !== false) &&
    (metrics.footnoteCount === 0 || hard.supportsFootnotes !== false)
      ? 1.0
      : 0.5;

  const targetBudget = options?.targetPageBudget ?? arch.pageCount;
  const pageBudgetFit =
    arch.pageCount <= targetBudget
      ? 1.0
      : Math.max(0.3, 1.0 - (arch.pageCount - targetBudget) * 0.35);

  // Note: supportCount is deliberately excluded from inflating heuristicAffinityScore (G-DNA-06).
  const rawAffinity =
    roleFit * 0.3 +
    wordCountFit * 0.25 +
    imageFit * 0.2 +
    structuralFit * 0.15 +
    pageBudgetFit * 0.1;

  const heuristicAffinityScore = Number(Math.max(0, Math.min(1, rawAffinity)).toFixed(3));
  return { heuristicAffinityScore, roleFit, wordCountFit, optimalWords };
}

function toDesignDnaRecommendation(
  arch: DesignDnaArchetypeLike,
  pageCount: number,
  heuristicAffinityScore: number,
  factorRationales: string[]
): DesignDnaRecommendation {
  return {
    archetypeId: arch.archetypeId,
    label: arch.label,
    pageCount,
    heuristicAffinityScore,
    sourceIssueId: arch.provenance.issueId,
    ...(arch.provenance.sourceSha256 && SHA256_HEX_REGEX.test(arch.provenance.sourceSha256)
      ? { sourceSha256: arch.provenance.sourceSha256 }
      : {}),
    designEraId: arch.designEraId,
    reviewLifecycleStatus: arch.provenance.reviewLifecycleStatus,
    ...(arch.supportCount !== undefined ? { supportCount: arch.supportCount } : {}),
    factorRationales,
  };
}

export class LiveDesignDnaAdapter implements DesignDnaProvider {
  private readonly archetypeMap = new Map<string, DesignDnaArchetypeLike>();
  private readonly library?: DesignDnaLibraryLike;

  public constructor(library?: DesignDnaLibraryLike) {
    this.library = library;
    if (library?.archetypes) {
      for (const arch of library.archetypes) {
        if (arch.calibratedNativeMeasurement === true) {
          throw new Error(
            `UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED: Archetype "${arch.archetypeId}" claims calibratedNativeMeasurement=true, which is forbidden for Design DNA heuristics.`
          );
        }
        this.archetypeMap.set(arch.archetypeId, arch);
      }
    }
  }

  public isAvailable(): boolean {
    return Boolean(this.library && (this.archetypeMap.size > 0 || this.library.queryArchetypes));
  }

  public getArchetype(archetypeId: string): DesignDnaArchetypeLike | undefined {
    return this.archetypeMap.get(archetypeId) ?? this.library?.getArchetype?.(archetypeId);
  }

  public assertEraCompatibility(eraId: string, archetypeIds: readonly string[]): void {
    for (const archId of archetypeIds) {
      if (archId === UNASSIGNED_ARCHETYPE_ID) continue;
      const arch = this.getArchetype(archId);
      if (!arch) {
        throw new Error(
          `MISSING_OR_UNSUPPORTED_ARCHETYPE: "${archId}" arketipi Design DNA kütüphanesinde bulunamadı.`
        );
      }
      if (isRejectedArchetype(arch)) {
        throw new Error(
          `MISSING_OR_UNSUPPORTED_ARCHETYPE: "${archId}" arketipi reddedilmiş (rejected) durumda olduğu için sayı planında kullanılamaz.`
        );
      }
      if (arch.designEraId !== eraId) {
        throw new Error(
          `CROSS_ERA_CONTAMINATION_PREVENTED: "${archId}" arketipi "${arch.designEraId}" tasarım dönemine aittir; hedef sayı dönemi ("${eraId}") ile karıştırılamaz.`
        );
      }
    }
  }

  private retrieveFromLibraryQuery(
    eraId: string,
    role: EditorialContentRole,
    metrics: ManuscriptMetrics,
    minThreshold: number,
    options?: DesignDnaRetrievalOptions
  ): DesignDnaRetrievalResult {
    const raw = this.library!.queryArchetypes!({
      schemaVersion: '1.0.0',
      requestId: `req-${eraId}-${role}-${metrics.wordCount}`,
      targetDesignEraId: eraId,
      editorialContentRole: role,
      manuscriptMetrics: metrics,
      editorialPreferences: {
        targetPageBudget: options?.targetPageBudget ?? 2,
        allowPageBudgetFlexibility: true,
        minimumConfidenceThreshold: minThreshold,
      },
    });

    if (raw.status === 'no-match' || !raw.candidates || raw.candidates.length === 0) {
      return DesignDnaRetrievalResultSchema.parse({
        status: 'no-match',
        targetDesignEraId: eraId,
        recommendations: [],
        diagnosticReasons:
          raw.diagnosticReasons && raw.diagnosticReasons.length > 0
            ? [...raw.diagnosticReasons]
            : [{ code: 'NO_ARCHETYPES_IN_ERA', message: `"${eraId}" döneminde uygun arketip bulunamadı.` }],
        recommendedAction:
          raw.recommendedAction ?? 'Manuel mizanpaj arketipi seçimi veya editör incelemesi gerekiyor.',
      });
    }

    const queryDiagnostics: DesignDnaDiagnosticReason[] = [...(raw.diagnosticReasons ?? [])];
    const recommendations: DesignDnaRecommendation[] = [];
    for (const candidate of raw.candidates) {
      const arch = this.getArchetype(candidate.archetypeId);
      if (!arch) {
        queryDiagnostics.push({
          code: 'MISSING_OR_UNSUPPORTED_ARCHETYPE',
          message: `"${candidate.archetypeId}" sorgu adayı için Design DNA kütüphanesinde kaynak arketip kaydı bulunamadı.`,
          candidateArchetypeId: candidate.archetypeId,
        });
        continue;
      }
      if (arch.designEraId !== eraId) {
        queryDiagnostics.push({
          code: 'CROSS_ERA_CONTAMINATION_PREVENTED',
          message: `"${candidate.archetypeId}" arketipi "${arch.designEraId}" dönemine ait; hedef "${eraId}" dönemi için kullanılamaz.`,
          candidateArchetypeId: candidate.archetypeId,
        });
        continue;
      }
      if (isRejectedArchetype(arch) || candidate.provenance.reviewLifecycleStatus === 'rejected') {
        continue;
      }
      if (!Number.isInteger(arch.pageCount) || arch.pageCount < 1 || arch.pageCount > 16) {
        queryDiagnostics.push({
          code: 'INVALID_ARCHETYPE_MEASUREMENT',
          message: `"${candidate.archetypeId}" arketipinin kayıtlı sayfa sayısı geçersiz; öneri oluşturulmadı.`,
          candidateArchetypeId: candidate.archetypeId,
        });
        continue;
      }
      recommendations.push(
        toDesignDnaRecommendation(
          arch,
          arch.pageCount,
          Number(Math.max(0, Math.min(1, candidate.overallScore)).toFixed(3)),
          [
            `Sezgisel yapısal uyum skoru: ${Number(candidate.overallScore.toFixed(3))} (kalibre edilmiş InDesign ölçümü değildir).`,
          ]
        )
      );
    }

    return DesignDnaRetrievalResultSchema.parse({
      status: recommendations.length > 0 ? 'matched' : 'no-match',
      targetDesignEraId: eraId,
      recommendations,
      diagnosticReasons:
        queryDiagnostics.length > 0
          ? queryDiagnostics
          : recommendations.length > 0
            ? []
            : [{ code: 'NO_ARCHETYPES_IN_ERA', message: 'Uygun aday kalmadı.' }],
    });
  }

  public retrieveArchetypes(
    eraId: string,
    role: EditorialContentRole,
    metrics: ManuscriptMetrics,
    options?: DesignDnaRetrievalOptions
  ): DesignDnaRetrievalResult {
    if (options?.treatInferredConfidenceAsCalibrated) {
      throw new Error(
        'UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED: Design DNA confidence, inferred geometry, and rule supportCount cannot be treated as calibrated native measurements.'
      );
    }

    if (!this.isAvailable()) {
      return new OfflineFallbackDesignDnaProvider().retrieveArchetypes(eraId, role, metrics, options);
    }

    const minThreshold = options?.minimumAffinityThreshold ?? 0.4;

    // Always delegate to library.queryArchetypes when provided (e.g., toOfflinePlanningLibrary),
    // then sanitize returned candidates against authoritative archetype metadata and era barriers.
    if (this.library?.queryArchetypes) {
      return this.retrieveFromLibraryQuery(eraId, role, metrics, minThreshold, options);
    }

    // Deterministic built-in evaluation over registered archetypes
    const eraArchetypes = Array.from(this.archetypeMap.values()).filter(
      (a) => !isRejectedArchetype(a) && a.designEraId === eraId
    );

    if (eraArchetypes.length === 0) {
      return DesignDnaRetrievalResultSchema.parse({
        status: 'no-match',
        targetDesignEraId: eraId,
        recommendations: [],
        diagnosticReasons: [
          {
            code: 'NO_ARCHETYPES_IN_ERA',
            message: `"${eraId}" tasarım döneminde kayıtlı/aktif hiçbir mizanpaj arketipi bulunamadı.`,
          },
        ],
        recommendedAction: 'Hedef tasarım dönemini kontrol edin veya manuel şablon atayın.',
      });
    }

    const diagnostics: DesignDnaDiagnosticReason[] = [];
    const scoredRecommendations: DesignDnaRecommendation[] = [];

    const hasRoleMatch = eraArchetypes.some((a) => a.contentRole === role || a.contentRole === 'other');
    if (!hasRoleMatch && options?.requireExactRoleMatch !== false) {
      diagnostics.push({
        code: 'ROLE_MISMATCH_ALL',
        message: `"${eraId}" dönemindeki hiçbir arketip "${role}" içerik rolünü desteklemiyor.`,
      });
      return DesignDnaRetrievalResultSchema.parse({
        status: 'no-match',
        targetDesignEraId: eraId,
        recommendations: [],
        diagnosticReasons: diagnostics,
        recommendedAction: `"${role}" rolü için yeni bir arketip onaylayın veya manuel atama yapın.`,
      });
    }

    for (const arch of eraArchetypes) {
      const disqualification = checkArchetypeEligibility(arch, role, metrics);
      if (disqualification) {
        diagnostics.push(disqualification);
        continue;
      }

      const { heuristicAffinityScore, roleFit, wordCountFit, optimalWords } =
        scoreArchetypeAffinity(arch, role, metrics, options);

      if (heuristicAffinityScore < minThreshold) {
        diagnostics.push({
          code: 'SCORE_BELOW_CONFIDENCE_THRESHOLD',
          message: `"${arch.archetypeId}" sezgisel uyum skoru (${heuristicAffinityScore}), eşik değerin (${minThreshold}) altında kaldı.`,
          candidateArchetypeId: arch.archetypeId,
        });
        continue;
      }

      scoredRecommendations.push(
        toDesignDnaRecommendation(
          arch,
          Math.max(1, Math.min(16, arch.pageCount)),
          heuristicAffinityScore,
          [
            `Rol uyumu=${roleFit.toFixed(2)}, kelime uyumu=${wordCountFit.toFixed(2)} (hedef ~${optimalWords} kelime, mevcut ${metrics.wordCount}).`,
            `Sezgisel uyum skoru=${heuristicAffinityScore} (IDML görülme sıklığı=${arch.supportCount ?? 1}; kalibre edilmiş yerel InDesign ölçümü değildir).`,
          ]
        )
      );
    }

    scoredRecommendations.sort(
      (a, b) =>
        b.heuristicAffinityScore - a.heuristicAffinityScore ||
        a.pageCount - b.pageCount ||
        a.archetypeId.localeCompare(b.archetypeId)
    );

    if (scoredRecommendations.length === 0) {
      return DesignDnaRetrievalResultSchema.parse({
        status: 'no-match',
        targetDesignEraId: eraId,
        recommendations: [],
        diagnosticReasons:
          diagnostics.length > 0
            ? diagnostics
            : [
                {
                  code: 'HARD_CONSTRAINT_VIOLATION',
                  message: 'Hiçbir arketip makale kısıtlarını sağlayamadı.',
                },
              ],
        recommendedAction:
          'Makale kısıtlarına uygun onaylı arketip bulunamadı; editör/tasarımcı incelemesiyle manuel şablon atanmalıdır.',
      });
    }

    return DesignDnaRetrievalResultSchema.parse({
      status: 'matched',
      targetDesignEraId: eraId,
      recommendations: scoredRecommendations,
      diagnosticReasons: [],
    });
  }
}

export function convertRecommendationToPlanItem(params: {
  recommendations: readonly DesignDnaRecommendation[];
  diagnosticReasons?: readonly DesignDnaDiagnosticReason[];
  articleId: string;
  position: number;
  sectionLabel: string;
  contentRole: EditorialContentRole;
  metrics: ManuscriptMetrics;
  articleReviewRequired: boolean;
  locked?: boolean;
  targetIssueFileId?: string | null;
  targetStoryId?: string | null;
}): {
  item: IssuePlanArticleItem;
  provenanceVerified: boolean;
} {
  const primary = params.recommendations[0];
  if (!primary) {
    const { estimatedPages } = computeHeuristicPageRangeFromMetrics(
      params.metrics,
      params.contentRole
    );
    const reasonCodes = (params.diagnosticReasons ?? []).map((d) => d.code).join(', ');
    return {
      provenanceVerified: false,
      item: {
        articleId: params.articleId,
        position: params.position,
        sectionLabel: params.sectionLabel,
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages,
        ...(params.targetIssueFileId !== undefined ? { targetIssueFileId: params.targetIssueFileId } : {}),
        ...(params.targetStoryId !== undefined ? { targetStoryId: params.targetStoryId } : {}),
        bindingStatus: 'unassigned',
        locked: Boolean(params.locked),
        reviewRequired: true,
        notes: reasonCodes
          ? `Arketip eşleşmesi bulunamadı (no-match: ${reasonCodes}). Tasarımcı incelemesi gerekiyor.`
          : 'Mizanpaj arketipi atanmadı; tasarımcı incelemesi gerekiyor.',
      },
    };
  }

  const provenanceVerified = isVerifiedRealProvenance({
    issueId: primary.sourceIssueId,
    sourceSha256: primary.sourceSha256,
    reviewLifecycleStatus: primary.reviewLifecycleStatus,
  });

  const { estimatedPages } = computeHeuristicPageRangeFromMetrics(
    params.metrics,
    params.contentRole,
    undefined,
    primary
  );

  // HARD GUARD (G-DNA-03): Only 'approved' archetypes with verified real provenance
  // can become 'confirmed', and if article classification or overset requires review,
  // reviewRequired stays true.
  const isApproved = primary.reviewLifecycleStatus === 'approved' && provenanceVerified;
  const bindingStatus = isApproved ? 'confirmed' : 'inferred';
  const reviewRequired = !isApproved || params.articleReviewRequired || estimatedPages.max > primary.pageCount;

  return {
    provenanceVerified,
    item: {
      articleId: params.articleId,
      position: params.position,
      sectionLabel: params.sectionLabel,
      archetypeCandidates: params.recommendations.slice(0, 3).map((r) => r.archetypeId),
      estimatedPages,
      ...(params.targetIssueFileId !== undefined ? { targetIssueFileId: params.targetIssueFileId } : {}),
      ...(params.targetStoryId !== undefined ? { targetStoryId: params.targetStoryId } : {}),
      bindingStatus,
      locked: Boolean(params.locked),
      reviewRequired,
      notes: `Design DNA arketipi (${primary.archetypeId}, durum=${primary.reviewLifecycleStatus}). Kalibre edilmemiş sezgisel uyum skoru=${primary.heuristicAffinityScore}.`,
    },
  };
}
