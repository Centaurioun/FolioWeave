import {
  type ArticleClassificationReport,
  type DesignDnaDiagnosticReason,
  type DesignDnaRecommendation,
  type EditorialContentRole,
  type IssuePlanDesignDnaPolicy,
  type IssueSectionConstraint,
  type LayoutArchetype,
  type LockedArticleConstraint,
  type StructuredArticle,
} from '../../contracts/src/index.ts';
import {
  type DesignDnaProvider,
  isVerifiedRealProvenance,
} from './design-dna-adapter.ts';
import { recommendArchetypes, UNASSIGNED_ARCHETYPE_ID } from './index.ts';
import { type PageFitMeasurementAdapter } from './page-fit.ts';
import {
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
  orderUnscheduledEntries,
  resolveSectionRoleAndLabel,
  type UnscheduledEntry,
} from './whole-issue-planner-sections.ts';

export {
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
  orderUnscheduledEntries,
  resolveSectionRoleAndLabel,
  type UnscheduledEntry,
};

export interface ArticleArchetypeResolution {
  archetypeCandidates: string[];
  bindingStatus: 'unassigned' | 'inferred' | 'confirmed';
  primaryDnaRec?: DesignDnaRecommendation;
  matchedFallbackArch?: LayoutArchetype;
  noMatchDiagnostics: DesignDnaDiagnosticReason[];
  provenanceVerified: boolean;
  notes: string;
}

function resolveLockedDnaArchetype(
  lockedArchId: string,
  designDna: DesignDnaProvider,
  targetEraId: string,
  designDnaPolicy?: IssuePlanDesignDnaPolicy,
): ArticleArchetypeResolution {
  designDna.assertEraCompatibility(targetEraId, [lockedArchId]);
  const dnaArch = designDna.getArchetype(lockedArchId);
  if (!dnaArch) {
    return {
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      bindingStatus: 'unassigned',
      noMatchDiagnostics: [],
      provenanceVerified: false,
      notes: '',
    };
  }
  if (
    designDnaPolicy === 'strict-approved-only' &&
    dnaArch.provenance.reviewLifecycleStatus !== 'approved'
  ) {
    throw new Error(
      `STRICT_APPROVED_ARCHETYPE_REQUIRED: "${lockedArchId}" arketipi onaylı değil (durum: ${dnaArch.provenance.reviewLifecycleStatus}); strict-approved-only politikasında kullanılamaz.`,
    );
  }
  const provenanceVerified = isVerifiedRealProvenance(dnaArch.provenance, dnaArch.status);
  const primaryDnaRec: DesignDnaRecommendation = {
    archetypeId: dnaArch.archetypeId,
    label: dnaArch.label,
    pageCount: dnaArch.pageCount,
    heuristicAffinityScore: 1.0,
    sourceIssueId: dnaArch.provenance.issueId,
    ...(dnaArch.provenance.sourceSha256 ? { sourceSha256: dnaArch.provenance.sourceSha256 } : {}),
    designEraId: dnaArch.designEraId,
    reviewLifecycleStatus: dnaArch.provenance.reviewLifecycleStatus,
    factorRationales: ['Kilitli makale arketip ataması.'],
  };
  const isConfirmed = dnaArch.provenance.reviewLifecycleStatus === 'approved' && provenanceVerified;
  return {
    archetypeCandidates: [lockedArchId],
    bindingStatus: isConfirmed ? 'confirmed' : 'inferred',
    primaryDnaRec,
    noMatchDiagnostics: [],
    provenanceVerified,
    notes: `Kilitli arketip ataması (${lockedArchId}).`,
  };
}

function resolveLockedArchetypeBinding(params: {
  lockedArchId: string;
  designDna: DesignDnaProvider;
  targetEraId: string;
  designDnaPolicy?: IssuePlanDesignDnaPolicy;
  fallbackArchetypes?: readonly LayoutArchetype[];
}): ArticleArchetypeResolution {
  const { lockedArchId, designDna, targetEraId, designDnaPolicy, fallbackArchetypes } = params;
  if (designDna.isAvailable()) {
    return resolveLockedDnaArchetype(lockedArchId, designDna, targetEraId, designDnaPolicy);
  }
  if (!fallbackArchetypes) {
    return {
      archetypeCandidates: [lockedArchId],
      bindingStatus: 'inferred',
      noMatchDiagnostics: [],
      provenanceVerified: false,
      notes: `Kilitli arketip ataması (${lockedArchId}).`,
    };
  }
  const matchedFallbackArch = fallbackArchetypes.find((a) => a.archetypeId === lockedArchId);
  if (!matchedFallbackArch || matchedFallbackArch.status === 'rejected') {
    throw new Error(
      `MISSING_OR_UNSUPPORTED_ARCHETYPE: Kilitli "${lockedArchId}" arketipi bulunamadı veya reddedilmiş.`,
    );
  }
  return {
    archetypeCandidates: [lockedArchId],
    bindingStatus: 'inferred',
    matchedFallbackArch,
    noMatchDiagnostics: [],
    provenanceVerified: false,
    notes: `Kilitli arketip ataması (${lockedArchId}).`,
  };
}

function resolveDnaArchetypeBinding(
  designDna: DesignDnaProvider,
  targetEraId: string,
  effectiveContentRole: EditorialContentRole,
  classification: ArticleClassificationReport,
  designDnaPolicy?: IssuePlanDesignDnaPolicy,
): ArticleArchetypeResolution {
  const retrieval = designDna.retrieveArchetypes(
    targetEraId,
    effectiveContentRole,
    classification.manuscriptMetrics,
  );
  const eligibleRecommendations =
    designDnaPolicy === 'strict-approved-only'
      ? retrieval.recommendations.filter((r) => r.reviewLifecycleStatus === 'approved')
      : retrieval.recommendations;
  if (
    designDnaPolicy === 'strict-approved-only' &&
    retrieval.status === 'matched' &&
    retrieval.recommendations.length > 0 &&
    eligibleRecommendations.length === 0
  ) {
    return {
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      bindingStatus: 'unassigned',
      noMatchDiagnostics: [
        {
          code: 'STRICT_APPROVED_ARCHETYPE_REQUIRED',
          message: `"${targetEraId}" döneminde yalnızca onaylı arketiplere izin veriliyor (strict-approved-only); onaylanmamış çıkarımlı adaylar reddedildi.`,
          candidateArchetypeId: retrieval.recommendations[0]?.archetypeId,
        },
      ],
      provenanceVerified: false,
      notes: 'strict-approved-only politikası gereği onaylanmamış Design DNA adayları reddedildi. Tasarımcı onayı gerekiyor.',
    };
  }
  if (retrieval.status !== 'matched' || eligibleRecommendations.length === 0) {
    const codes = retrieval.diagnosticReasons.map((d) => d.code).join(', ');
    return {
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      bindingStatus: 'unassigned',
      noMatchDiagnostics: retrieval.diagnosticReasons,
      provenanceVerified: false,
      notes: `Design DNA eşleşmesi bulunamadı (no-match: ${codes || 'NONE'}). Tasarımcı incelemesi gerekiyor.`,
    };
  }
  const primaryDnaRec = eligibleRecommendations[0]!;
  const provenanceVerified = isVerifiedRealProvenance({
    issueId: primaryDnaRec.sourceIssueId,
    sourceSha256: primaryDnaRec.sourceSha256,
    reviewLifecycleStatus: primaryDnaRec.reviewLifecycleStatus,
  });
  const isApproved = primaryDnaRec.reviewLifecycleStatus === 'approved' && provenanceVerified;
  return {
    archetypeCandidates: eligibleRecommendations.slice(0, 3).map((r) => r.archetypeId),
    bindingStatus: isApproved ? 'confirmed' : 'inferred',
    primaryDnaRec,
    noMatchDiagnostics: [],
    provenanceVerified,
    notes: `Design DNA eşleşmesi (${primaryDnaRec.archetypeId}, durum=${primaryDnaRec.reviewLifecycleStatus}, kalibre edilmemiş sezgisel uyum=${primaryDnaRec.heuristicAffinityScore}).`,
  };
}

function resolveFallbackArchetypeBinding(
  article: StructuredArticle,
  fallbackArchetypes: readonly LayoutArchetype[],
): ArticleArchetypeResolution {
  const recs = recommendArchetypes(article, fallbackArchetypes, 3);
  if (recs.length === 0 || recs[0]!.score <= 0) {
    return {
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      bindingStatus: 'unassigned',
      noMatchDiagnostics: [
        {
          code: 'ROLE_MISMATCH_ALL',
          message: 'Yedek şablon havuzunda makale yapısıyla eşleşen arketip bulunamadı.',
        },
      ],
      provenanceVerified: false,
      notes: 'Arketip eşleşmesi bulunamadı (no-match: ROLE_MISMATCH_ALL).',
    };
  }
  const top = recs[0]!;
  return {
    archetypeCandidates: recs.map((r) => r.archetypeId),
    bindingStatus: 'inferred',
    matchedFallbackArch: fallbackArchetypes.find((a) => a.archetypeId === top.archetypeId),
    noMatchDiagnostics: [],
    provenanceVerified: false,
    notes: top.rationale,
  };
}

export function resolveArticleArchetypeBinding(params: {
  article: StructuredArticle;
  classification: ArticleClassificationReport;
  effectiveContentRole: EditorialContentRole;
  articleLock: LockedArticleConstraint | undefined;
  designDna: DesignDnaProvider;
  targetEraId: string;
  designDnaPolicy?: IssuePlanDesignDnaPolicy;
  fallbackArchetypes?: readonly LayoutArchetype[];
}): ArticleArchetypeResolution {
  const {
    article,
    classification,
    effectiveContentRole,
    articleLock,
    designDna,
    targetEraId,
    designDnaPolicy,
    fallbackArchetypes,
  } = params;
  if (articleLock?.lockedArchetypeId) {
    return resolveLockedArchetypeBinding({
      lockedArchId: articleLock.lockedArchetypeId,
      designDna,
      targetEraId,
      designDnaPolicy,
      fallbackArchetypes,
    });
  }
  if (designDna.isAvailable()) {
    return resolveDnaArchetypeBinding(
      designDna,
      targetEraId,
      effectiveContentRole,
      classification,
      designDnaPolicy,
    );
  }
  if (fallbackArchetypes && fallbackArchetypes.length > 0) {
    return resolveFallbackArchetypeBinding(article, fallbackArchetypes);
  }
  const fallbackResult = designDna.retrieveArchetypes(
    targetEraId,
    effectiveContentRole,
    classification.manuscriptMetrics,
  );
  return {
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    bindingStatus: 'unassigned',
    noMatchDiagnostics: fallbackResult.diagnosticReasons,
    provenanceVerified: false,
    notes: 'Onaylı arketip havuzu bağlı değil; sezgisel sayfa aralığı ile taslak oluşturuldu.',
  };
}

function hasAnyArticleLock(articleLock: LockedArticleConstraint | undefined): boolean {
  if (!articleLock) return false;
  return Boolean(
    articleLock.lockedPosition !== undefined ||
      articleLock.lockedStartPage !== undefined ||
      articleLock.lockedSectionLabel !== undefined ||
      articleLock.lockedArchetypeId !== undefined ||
      articleLock.fixedPageCount !== undefined,
  );
}

export function buildUnscheduledArticleEntry(params: {
  article: StructuredArticle;
  index: number;
  classification: ArticleClassificationReport;
  articleLock: LockedArticleConstraint | undefined;
  sectionConstraints: readonly IssueSectionConstraint[];
  sectionIdByArticleId?: ReadonlyMap<string, string>;
  sectionConstraintById: ReadonlyMap<string, IssueSectionConstraint>;
  designDna: DesignDnaProvider;
  targetEraId: string;
  designDnaPolicy?: IssuePlanDesignDnaPolicy;
  fallbackArchetypes?: readonly LayoutArchetype[];
  pageFitAdapter: PageFitMeasurementAdapter;
}): UnscheduledEntry {
  const {
    article,
    index,
    classification,
    articleLock,
    sectionConstraints,
    sectionIdByArticleId,
    sectionConstraintById,
    designDna,
    targetEraId,
    designDnaPolicy,
    fallbackArchetypes,
    pageFitAdapter,
  } = params;

  const { sectionId, sectionLabel, sectionRole } = resolveSectionRoleAndLabel({
    classification,
    article,
    articleLock,
    sectionConstraints,
    sectionIdByArticleId,
    sectionConstraintById,
  });

  const matchedSecConstraint =
    sectionConstraintById.get(sectionId) ??
    (!sectionIdByArticleId ? sectionConstraints.find((s) => s.sectionLabel === sectionLabel) : undefined);

  const canonicalIdx = CANONICAL_SECTION_ORDER.indexOf(sectionRole);
  const sectionSortKey = matchedSecConstraint?.orderIndex ?? (canonicalIdx >= 0 ? 100 + canonicalIdx : 200);
  const effectiveContentRole =
    classification.articleType.status === 'classified' && classification.articleType.value
      ? (classification.articleType.value as EditorialContentRole)
      : article.editorialType;

  const resolution = resolveArticleArchetypeBinding({
    article,
    classification,
    effectiveContentRole,
    articleLock,
    designDna,
    targetEraId,
    designDnaPolicy,
    fallbackArchetypes,
  });

  const pageFitRecord = pageFitAdapter.measureArticleFit({
    articleId: article.articleId,
    contentRole: effectiveContentRole,
    metrics: classification.manuscriptMetrics,
    archetype: resolution.matchedFallbackArch,
    designDnaRecommendation: resolution.primaryDnaRec,
  });

  const reviewRequired =
    classification.reviewRequired ||
    resolution.bindingStatus !== 'confirmed' ||
    resolution.noMatchDiagnostics.length > 0 ||
    pageFitRecord.oversetRisk === 'high-heuristic';

  return {
    article,
    sectionId,
    sectionSortKey,
    articleLock,
    originalIndex: index,
    placement: {
      articleId: article.articleId,
      position: index + 1,
      sectionId,
      sectionLabel,
      sectionRole,
      startPageMin: 1,
      endPageMin: pageFitRecord.estimatedPages.min,
      startPageMax: 1,
      endPageMax: pageFitRecord.estimatedPages.max,
      parityPaddingBeforeMin: 0,
      estimatedPages: pageFitRecord.estimatedPages,
      pageFitRecord,
      archetypeCandidates: resolution.archetypeCandidates,
      bindingStatus: resolution.bindingStatus,
      locked: hasAnyArticleLock(articleLock),
      reviewRequired,
      noMatchDiagnostics: resolution.noMatchDiagnostics,
      provenanceVerified: resolution.provenanceVerified,
      notes: resolution.notes,
    },
  };
}
