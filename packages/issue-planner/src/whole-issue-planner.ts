import {
  type AlternativeIssuePlanProposal,
  type ArticleClassificationReport,
  type ConstraintDiagnostic,
  type DesignDnaDiagnosticReason,
  type DesignDnaRecommendation,
  type EditorialContentRole,
  type EditorialSectionRole,
  type IdmlInspectionReport,
  type IssuePlanArticleItem,
  type IssueSectionConstraint,
  type LayoutArchetype,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  SCHEMA_VERSION,
  type StructuredArticle,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
  WholeIssuePlanningResultSchema,
} from '../../contracts/src/index.ts';
import type { DocxContentLedger } from '../../docx-core/src/content-ledger.ts';
import { classifyArticleStructure } from './article-classification.ts';
import {
  computePlacementSchedule,
  validateAndOptimizeIssueBudget,
} from './budget-optimizer.ts';
import {
  type DesignDnaProvider,
  isVerifiedRealProvenance,
  OfflineFallbackDesignDnaProvider,
} from './design-dna-adapter.ts';
import {
  type EditorialArticleOverride,
  indexEditorialOverrides,
  resolveEditorialOverrideArchetype,
  resolveEditorialOverrideSection,
} from './editorial-overrides.ts';
import { recommendArchetypes, UNASSIGNED_ARCHETYPE_ID } from './index.ts';

export type { EditorialArticleOverride } from './editorial-overrides.ts';
import {
  assertOfflinePageFitHonesty,
  OfflineHeuristicPageFitAdapter,
  type PageFitMeasurementAdapter,
} from './page-fit.ts';

export const CANONICAL_SECTION_ORDER: readonly EditorialSectionRole[] = [
  'contents',
  'editorial',
  'focus',
  'dossier',
  'essay',
  'interview',
  'poetry',
  'critique',
  'review',
  'arts',
  'news',
  'reportage',
  'general',
  'other',
  'colophon',
] as const;

export const DEFAULT_TURKISH_SECTION_LABELS: Readonly<Record<EditorialSectionRole, string>> = {
  contents: 'İçindekiler',
  editorial: 'Sunuş',
  focus: 'Dosya',
  dossier: 'Özel Dosya',
  essay: 'Deneme',
  interview: 'Söyleşi',
  poetry: 'Şiir',
  critique: 'Eleştiri / Kitaplık',
  review: 'İnceleme',
  arts: 'Kültür Sanat',
  news: 'Haber / Aktüel',
  reportage: 'Röportaj',
  general: 'Genel Yazılar',
  other: 'Diğer',
  colophon: 'Künye',
};

export interface WholeIssuePlanningInput {
  planId: string;
  projectId: string;
  publicationId: string;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  articles: readonly StructuredArticle[];
  version?: number;
  expectedVersion?: number;
  existingPlanVersion?: number;
  updatedAt?: string;
  isSampleData?: boolean;
  targetDesignEraId?: string;
  designDnaProvider?: DesignDnaProvider;
  fallbackArchetypes?: readonly LayoutArchetype[];
  sectionConstraints?: readonly IssueSectionConstraint[];
  /** Explicit persisted membership. When present, every input article must map to one exact section ID. */
  sectionIdByArticleId?: ReadonlyMap<string, string>;
  lockedArticles?: readonly LockedArticleConstraint[];
  /** Opt-in non-locking editorial overrides (unlocked order, custom labels, explicit archetype picks). */
  editorialOverrides?: readonly EditorialArticleOverride[];
  knownArticleIds?: ReadonlySet<string>;
  requireAllKnownArticles?: boolean;
  knownArchetypeIds?: ReadonlySet<string>;
  inspectedIdmlByFileId?: ReadonlyMap<string, IdmlInspectionReport>;
  ledgersByArticleId?: ReadonlyMap<string, DocxContentLedger>;
  pageFitAdapter?: PageFitMeasurementAdapter;
  requestedStatus?: VersionedIssuePlan['status'];
  humanApprovalGranted?: boolean;
  claimCalibratedFromDesignDna?: boolean;
  claimedEvidenceClassification?: string;
}

interface ResolvedSectionAssignment {
  sectionId: string;
  sectionLabel: string;
  sectionRole: EditorialSectionRole;
}

interface ArticleArchetypeResolution {
  archetypeCandidates: string[];
  bindingStatus: 'unassigned' | 'inferred' | 'confirmed';
  primaryDnaRec?: DesignDnaRecommendation;
  matchedFallbackArch?: LayoutArchetype;
  noMatchDiagnostics: DesignDnaDiagnosticReason[];
  provenanceVerified: boolean;
  notes: string;
}

interface UnscheduledEntry {
  article: StructuredArticle;
  classification: ArticleClassificationReport;
  sectionId: string;
  sectionLabel: string;
  sectionRole: EditorialSectionRole;
  sectionSortKey: number;
  articleLock?: LockedArticleConstraint;
  editorialOverride?: EditorialArticleOverride;
  originalIndex: number;
  placement: PlannedArticlePlacement;
}

function resolvePersistedSectionAssignment(
  classification: ArticleClassificationReport,
  article: StructuredArticle,
  articleLock: LockedArticleConstraint | undefined,
  persistedSectionId: string,
  sectionConstraintById?: ReadonlyMap<string, IssueSectionConstraint>
): ResolvedSectionAssignment {
  const constraint = sectionConstraintById?.get(persistedSectionId);
  if (!constraint) {
    throw new Error(
      `UNKNOWN_SECTION_MEMBERSHIP: Article ${article.articleId} references missing section ${persistedSectionId}.`
    );
  }
  if (
    articleLock?.lockedSectionLabel &&
    articleLock.lockedSectionLabel !== constraint.sectionLabel &&
    articleLock.lockedSectionLabel !== constraint.sectionId
  ) {
    throw new Error(
      `LOCKED_SECTION_IDENTITY_LABEL_CONFLICT: Article ${article.articleId} has a locked legacy label that conflicts with section ${persistedSectionId}.`
    );
  }
  const role = (constraint.sectionRole ?? classification.sectionRole?.value ?? 'general') as EditorialSectionRole;
  if (!CANONICAL_SECTION_ORDER.includes(role)) {
    throw new Error(`INVALID_SECTION_ROLE: Section ${persistedSectionId} has an unsupported editorial role.`);
  }
  return { sectionId: persistedSectionId, sectionLabel: constraint.sectionLabel, sectionRole: role };
}

function resolveSectionRoleAndLabel(
  classification: ArticleClassificationReport,
  article: StructuredArticle,
  articleLock?: LockedArticleConstraint,
  sectionConstraints: readonly IssueSectionConstraint[] = [],
  sectionIdByArticleId?: ReadonlyMap<string, string>,
  sectionConstraintById?: ReadonlyMap<string, IssueSectionConstraint>,
  editorialOverride?: EditorialArticleOverride,
  editorialSectionIdsByKey?: Map<string, string>,
  reservedSectionIds?: ReadonlySet<string>
): ResolvedSectionAssignment {
  if (sectionIdByArticleId) {
    const persistedSectionId = sectionIdByArticleId.get(article.articleId);
    if (persistedSectionId !== undefined) {
      return resolvePersistedSectionAssignment(
        classification,
        article,
        articleLock,
        persistedSectionId,
        sectionConstraintById
      );
    }

    // Partial section constraint plans may include articles that are deliberately unconstrained.
    // Resolve those structurally without letting a role or display label inherit a saved constraint.
    const unconstrained = resolveSectionRoleAndLabel(
      classification,
      article,
      articleLock,
      [],
      undefined,
      undefined,
      editorialOverride,
      editorialSectionIdsByKey,
      reservedSectionIds
    );
    let sectionId = unconstrained.sectionId;
    while (sectionConstraintById?.has(sectionId)) sectionId = `unconstrained-${sectionId}`;
    return { ...unconstrained, sectionId };
  }

  // 1. If article has an explicit lockedSectionLabel, match against sectionConstraints or use it directly
  if (articleLock?.lockedSectionLabel) {
    const matchedConstraint = sectionConstraints.find(
      (s) =>
        s.sectionLabel === articleLock.lockedSectionLabel ||
        s.sectionId === articleLock.lockedSectionLabel
    );
    const role = (matchedConstraint?.sectionRole ??
      (classification.sectionRole?.value as EditorialSectionRole | undefined) ??
      'general') as EditorialSectionRole;
    return {
      sectionId:
        matchedConstraint?.sectionId ??
        `sec-${role}-${articleLock.lockedSectionLabel.toLocaleLowerCase('tr-TR').replace(/\s+/gu, '-')}`,
      sectionLabel: matchedConstraint?.sectionLabel ?? articleLock.lockedSectionLabel,
      sectionRole: role,
    };
  }

  // 2. Determine role from classification
  const rawRole = (classification.sectionRole?.value ?? 'general') as EditorialSectionRole;
  const validRole: EditorialSectionRole = CANONICAL_SECTION_ORDER.includes(rawRole)
    ? rawRole
    : 'general';

  // 2b. If article has a non-locking editorial sectionLabel override, preserve it with a deterministic per-label sectionId
  if (editorialOverride?.sectionLabel) {
    return resolveEditorialOverrideSection({
      sectionLabel: editorialOverride.sectionLabel,
      validRole,
      sectionConstraints,
      editorialSectionIdsByKey,
      reservedSectionIds,
    });
  }

  // 3. Check if caller provided a sectionConstraint for this role
  const roleConstraint = sectionConstraints.find((s) => s.sectionRole === validRole);
  if (roleConstraint) {
    return {
      sectionId: roleConstraint.sectionId,
      sectionLabel: roleConstraint.sectionLabel,
      sectionRole: validRole,
    };
  }

  // Default section ID and label
  return {
    sectionId: `sec-${validRole}`,
    sectionLabel: DEFAULT_TURKISH_SECTION_LABELS[validRole] ?? 'Genel Yazılar',
    sectionRole: validRole,
  };
}

function resolveArticleArchetypeBinding(
  article: StructuredArticle,
  classification: ArticleClassificationReport,
  effectiveContentRole: EditorialContentRole,
  articleLock: LockedArticleConstraint | undefined,
  designDna: DesignDnaProvider,
  targetEraId: string,
  fallbackArchetypes?: readonly LayoutArchetype[],
  editorialOverride?: EditorialArticleOverride,
  knownArchetypeIds?: ReadonlySet<string>
): ArticleArchetypeResolution {
  // 1. Explicit lockedArchetypeId
  if (articleLock?.lockedArchetypeId) {
    const lockedArchId = articleLock.lockedArchetypeId;
    if (designDna.isAvailable()) {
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
      return {
        archetypeCandidates: [lockedArchId],
        bindingStatus:
          dnaArch.provenance.reviewLifecycleStatus === 'approved' && provenanceVerified
            ? 'confirmed'
            : 'inferred',
        primaryDnaRec,
        noMatchDiagnostics: [],
        provenanceVerified,
        notes: `Kilitli arketip ataması (${lockedArchId}).`,
      };
    }

    if (fallbackArchetypes) {
      const matchedFallbackArch = fallbackArchetypes.find((a) => a.archetypeId === lockedArchId);
      if (!matchedFallbackArch || matchedFallbackArch.status === 'rejected') {
        throw new Error(
          `MISSING_OR_UNSUPPORTED_ARCHETYPE: Kilitli "${lockedArchId}" arketipi bulunamadı veya reddedilmiş.`
        );
      }
      // Declared source metadata is not an artifact verification receipt.
      return {
        archetypeCandidates: [lockedArchId],
        bindingStatus: 'inferred',
        matchedFallbackArch,
        noMatchDiagnostics: [],
        provenanceVerified: false,
        notes: `Kilitli arketip ataması (${lockedArchId}).`,
      };
    }

    return {
      archetypeCandidates: [lockedArchId],
      bindingStatus: 'inferred',
      noMatchDiagnostics: [],
      provenanceVerified: false,
      notes: `Kilitli arketip ataması (${lockedArchId}).`,
    };
  }

  // 1b. Non-locking editorial archetype override
  if (editorialOverride?.archetypeCandidates) {
    return resolveEditorialOverrideArchetype({
      candidates: editorialOverride.archetypeCandidates,
      designDna,
      targetEraId,
      fallbackArchetypes,
      knownArchetypeIds,
    });
  }

  // 2. Active Design DNA provider
  if (designDna.isAvailable()) {
    const retrieval = designDna.retrieveArchetypes(
      targetEraId,
      effectiveContentRole,
      classification.manuscriptMetrics
    );
    if (retrieval.status === 'matched' && retrieval.recommendations.length > 0) {
      const primaryDnaRec = retrieval.recommendations[0];
      const provenanceVerified = isVerifiedRealProvenance({
        issueId: primaryDnaRec.sourceIssueId,
        sourceSha256: primaryDnaRec.sourceSha256,
        reviewLifecycleStatus: primaryDnaRec.reviewLifecycleStatus,
      });
      const isApproved = primaryDnaRec.reviewLifecycleStatus === 'approved' && provenanceVerified;
      return {
        archetypeCandidates: retrieval.recommendations.slice(0, 3).map((r) => r.archetypeId),
        bindingStatus: isApproved ? 'confirmed' : 'inferred',
        primaryDnaRec,
        noMatchDiagnostics: [],
        provenanceVerified,
        notes: `Design DNA eşleşmesi (${primaryDnaRec.archetypeId}, durum=${primaryDnaRec.reviewLifecycleStatus}, kalibre edilmemiş sezgisel uyum=${primaryDnaRec.heuristicAffinityScore}).`,
      };
    }
    const codes = retrieval.diagnosticReasons.map((d) => d.code).join(', ');
    return {
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      bindingStatus: 'unassigned',
      noMatchDiagnostics: retrieval.diagnosticReasons,
      provenanceVerified: false,
      notes: `Design DNA eşleşmesi bulunamadı (no-match: ${codes || 'NONE'}). Tasarımcı incelemesi gerekiyor.`,
    };
  }

  // 3. Fallback template pool
  if (fallbackArchetypes && fallbackArchetypes.length > 0) {
    const recs = recommendArchetypes(article, fallbackArchetypes, 3);
    if (recs.length > 0 && recs[0].score > 0) {
      const top = recs[0];
      const matchedFallbackArch = fallbackArchetypes.find((a) => a.archetypeId === top.archetypeId);
      // Proposal generation cannot confirm a persisted Story binding.
      return {
        archetypeCandidates: recs.map((r) => r.archetypeId),
        bindingStatus: 'inferred',
        matchedFallbackArch,
        noMatchDiagnostics: [],
        provenanceVerified: false,
        notes: top.rationale,
      };
    }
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

  // 4. Offline no-pool fallback
  const fallbackResult = designDna.retrieveArchetypes(
    targetEraId,
    effectiveContentRole,
    classification.manuscriptMetrics
  );
  return {
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    bindingStatus: 'unassigned',
    noMatchDiagnostics: fallbackResult.diagnosticReasons,
    provenanceVerified: false,
    notes: 'Onaylı arketip havuzu bağlı değil; sezgisel sayfa aralığı ile taslak oluşturuldu.',
  };
}

function orderUnscheduledEntries(
  unscheduledEntries: readonly UnscheduledEntry[],
  sectionConstraintById: ReadonlyMap<string, IssueSectionConstraint>
): UnscheduledEntry[] {
  const unlockedOrSectionSorted = [...unscheduledEntries].sort((a, b) => {
    const aEditorialPos = a.editorialOverride?.position;
    const bEditorialPos = b.editorialOverride?.position;
    if (aEditorialPos !== undefined && bEditorialPos !== undefined && aEditorialPos !== bEditorialPos) {
      return aEditorialPos - bEditorialPos;
    }
    const aSecStart = sectionConstraintById.get(a.sectionId)?.lockedStartPage;
    const bSecStart = sectionConstraintById.get(b.sectionId)?.lockedStartPage;
    if (aSecStart !== undefined && bSecStart !== undefined && aSecStart !== bSecStart) {
      return aSecStart - bSecStart;
    }
    if (a.sectionSortKey !== b.sectionSortKey) {
      return a.sectionSortKey - b.sectionSortKey;
    }
    if (a.sectionId !== b.sectionId) {
      return a.sectionId.localeCompare(b.sectionId);
    }
    const aArtStart = a.articleLock?.lockedStartPage;
    const bArtStart = b.articleLock?.lockedStartPage;
    if (aArtStart !== undefined && bArtStart !== undefined && aArtStart !== bArtStart) {
      return aArtStart - bArtStart;
    }
    if (a.originalIndex !== b.originalIndex) {
      return a.originalIndex - b.originalIndex;
    }
    return a.article.articleId.localeCompare(b.article.articleId);
  });

  // Apply explicit lockedPosition anchoring if any articles specify lockedPosition
  const finalOrderedEntries: UnscheduledEntry[] = new Array(unscheduledEntries.length);
  const pinnedEntries: UnscheduledEntry[] = [];
  const floatingEntries: UnscheduledEntry[] = [];

  for (const entry of unlockedOrSectionSorted) {
    const pos = entry.articleLock?.lockedPosition;
    if (pos !== undefined && pos >= 1 && pos <= unscheduledEntries.length) {
      pinnedEntries.push(entry);
    } else {
      floatingEntries.push(entry);
    }
  }

  for (const pinned of pinnedEntries) {
    const targetIdx = pinned.articleLock!.lockedPosition! - 1;
    if (!finalOrderedEntries[targetIdx]) {
      finalOrderedEntries[targetIdx] = pinned;
    } else {
      floatingEntries.unshift(pinned);
    }
  }

  let floatCursor = 0;
  for (let idx = 0; idx < finalOrderedEntries.length; idx++) {
    if (!finalOrderedEntries[idx]) {
      finalOrderedEntries[idx] = floatingEntries[floatCursor++];
    }
  }

  return finalOrderedEntries;
}

/**
 * Deterministic Whole-Issue Planning Engine (Roadmap #32).
 * Plans ~20 articles (or any positive count) into ordered sections with optional
 * Design DNA archetypes, explicit no-match/review-required outcomes, locked
 * articles/sections, start-page parity, and page budget optimization.
 */
export function planWholeIssue(input: WholeIssuePlanningInput): WholeIssuePlanningResult {
  assertOfflinePageFitHonesty({
    claimedEvidenceClassification: input.claimedEvidenceClassification,
    claimCalibratedFromDesignDna: input.claimCalibratedFromDesignDna,
  });

  if (
    input.expectedVersion !== undefined &&
    input.existingPlanVersion !== undefined &&
    input.expectedVersion !== input.existingPlanVersion
  ) {
    throw new Error(
      `SURUM_CAKISMASI (VERSION_CONFLICT): Beklenen plan sürümü (v${input.expectedVersion}) mevcut sürümle (v${input.existingPlanVersion}) uyuşmuyor.`
    );
  }

  if (input.requestedStatus === 'native-verified') {
    throw new Error(
      'FABRICATED_NATIVE_FIT_REJECTED: Offline issue planner cannot produce a "native-verified" issue plan without authorized Adobe InDesign execution.'
    );
  }

  if (input.requestedStatus === 'approved' && !input.humanApprovalGranted) {
    throw new Error(
      'HUMAN_APPROVAL_REQUIRED_FOR_PLAN: Sayı planı açık insan onayı (humanApprovalGranted=true) olmadan "approved" durumuna geçirilemez.'
    );
  }

  const sectionConstraints = input.sectionConstraints ?? [];
  const lockedArticles = input.lockedArticles ?? [];
  const designDna = input.designDnaProvider ?? new OfflineFallbackDesignDnaProvider();
  const pageFitAdapter = input.pageFitAdapter ?? new OfflineHeuristicPageFitAdapter();
  const targetEraId = input.targetDesignEraId ?? 'default-design-era';
  const deterministicTimestamp = input.updatedAt ?? '2026-10-27T00:00:00.000Z';

  // Detect duplicate article IDs upfront
  const seenInputIds = new Set<string>();
  for (const art of input.articles) {
    if (seenInputIds.has(art.articleId)) {
      throw new Error(
        `TEKRARLANAN_MAKALE: "${art.articleId}" makale kimliği girdi listesinde birden fazla kez tekrarlanıyor.`
      );
    }
    seenInputIds.add(art.articleId);
  }

  const lockedArticleById = new Map<string, LockedArticleConstraint>();
  for (const la of lockedArticles) {
    lockedArticleById.set(la.articleId, la);
  }

  const editorialOverrideById = indexEditorialOverrides(input.editorialOverrides, seenInputIds);

  const sectionConstraintById = new Map<string, IssueSectionConstraint>();
  for (const sc of sectionConstraints) {
    if (sectionConstraintById.has(sc.sectionId)) throw new Error(`DUPLICATE_SECTION_ID: ${sc.sectionId}`);
    sectionConstraintById.set(sc.sectionId, sc);
  }
  const editorialSectionIdsByKey = new Map<string, string>();
  const reservedSectionIds = new Set<string>(sectionConstraintById.keys());

  if (input.sectionIdByArticleId) {
    for (const articleId of input.sectionIdByArticleId.keys()) {
      if (!seenInputIds.has(articleId)) throw new Error(`UNKNOWN_SECTION_MEMBERSHIP: Section membership refers to absent article ${articleId}.`);
    }
  }

  // Step 1: Classify all articles (#31) without mutating inputs
  const classificationsByArticleId = new Map<string, ArticleClassificationReport>();
  const classifications: ArticleClassificationReport[] = [];

  for (const article of input.articles) {
    const ledger = input.ledgersByArticleId?.get(article.articleId);
    const report = classifyArticleStructure(article, ledger);
    classificationsByArticleId.set(article.articleId, report);
    classifications.push(report);
  }

  // Step 2: Build initial unscheduled placements with section assignments, archetype matching, and page-fit measurement
  const unscheduledEntries: UnscheduledEntry[] = [];

  for (let i = 0; i < input.articles.length; i++) {
    const article = input.articles[i];
    const classification = classificationsByArticleId.get(article.articleId)!;
    const articleLock = lockedArticleById.get(article.articleId);
    const editorialOverride = editorialOverrideById.get(article.articleId);

    const { sectionId, sectionLabel, sectionRole } = resolveSectionRoleAndLabel(
      classification,
      article,
      articleLock,
      sectionConstraints,
      input.sectionIdByArticleId,
      sectionConstraintById,
      editorialOverride,
      editorialSectionIdsByKey,
      reservedSectionIds
    );

    const matchedSecConstraint =
      sectionConstraintById.get(sectionId) ??
      (!input.sectionIdByArticleId ? sectionConstraints.find((s) => s.sectionLabel === sectionLabel) : undefined);

    const canonicalIdx = CANONICAL_SECTION_ORDER.indexOf(sectionRole);
    const sectionSortKey =
      matchedSecConstraint?.orderIndex !== undefined
        ? matchedSecConstraint.orderIndex
        : canonicalIdx >= 0
        ? 100 + canonicalIdx
        : 200;

    const effectiveContentRole = (
      classification.articleType.status === 'classified' && classification.articleType.value
        ? classification.articleType.value
        : article.editorialType
    ) as EditorialContentRole;

    const {
      archetypeCandidates,
      bindingStatus,
      primaryDnaRec,
      matchedFallbackArch,
      noMatchDiagnostics,
      provenanceVerified,
      notes,
    } = resolveArticleArchetypeBinding(
      article,
      classification,
      effectiveContentRole,
      articleLock,
      designDna,
      targetEraId,
      input.fallbackArchetypes,
      editorialOverride,
      input.knownArchetypeIds
    );

    const pageFitRecord = pageFitAdapter.measureArticleFit({
      articleId: article.articleId,
      contentRole: effectiveContentRole,
      metrics: classification.manuscriptMetrics,
      archetype: matchedFallbackArch,
      designDnaRecommendation: primaryDnaRec,
    });

    const isLocked = Boolean(
      articleLock &&
        (articleLock.lockedPosition !== undefined ||
          articleLock.lockedStartPage !== undefined ||
          articleLock.lockedSectionLabel !== undefined ||
          articleLock.lockedArchetypeId !== undefined ||
          articleLock.fixedPageCount !== undefined)
    );

    const reviewRequired =
      classification.reviewRequired ||
      bindingStatus !== 'confirmed' ||
      noMatchDiagnostics.length > 0 ||
      pageFitRecord.oversetRisk === 'high-heuristic';

    const placement: PlannedArticlePlacement = {
      articleId: article.articleId,
      position: i + 1,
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
      archetypeCandidates,
      bindingStatus,
      locked: isLocked,
      reviewRequired,
      noMatchDiagnostics,
      provenanceVerified,
      notes,
    };

    unscheduledEntries.push({
      article,
      classification,
      sectionId,
      sectionLabel,
      sectionRole,
      sectionSortKey,
      articleLock,
      editorialOverride,
      originalIndex: i,
      placement,
    });
  }

  // Step 3: Deterministic ordering (Editorial position override -> Section order -> lockedStartPage -> originalIndex -> articleId)
  const finalOrderedEntries = orderUnscheduledEntries(unscheduledEntries, sectionConstraintById);

  // Step 4: Compute page schedule & build primary VersionedIssuePlan
  const initialPlacements = finalOrderedEntries.map((e, idx) => ({
    ...e.placement,
    position: idx + 1,
  }));

  const primarySchedule = computePlacementSchedule(
    initialPlacements,
    sectionConstraints,
    lockedArticles,
    Boolean(input.sectionIdByArticleId)
  );

  const planItems: IssuePlanArticleItem[] = primarySchedule.scheduledPlacements.map((p) => {
    const lock = lockedArticleById.get(p.articleId);
    return {
      articleId: p.articleId,
      position: p.position,
      sectionLabel: p.sectionLabel,
      archetypeCandidates: p.archetypeCandidates,
      estimatedPages: p.estimatedPages,
      ...(lock?.targetIssueFileId !== undefined ? { targetIssueFileId: lock.targetIssueFileId } : {}),
      ...(lock?.targetStoryId !== undefined ? { targetStoryId: lock.targetStoryId } : {}),
      bindingStatus: p.bindingStatus,
      locked: p.locked,
      reviewRequired: p.reviewRequired,
      notes: p.notes,
      ...(input.sectionIdByArticleId?.has(p.articleId) ? { sectionId: p.sectionId } : {}),
    };
  });

  const primaryPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: input.planId,
    projectId: input.projectId,
    publicationId: input.publicationId,
    issueTitle: input.issueTitle,
    issueNumber: input.issueNumber,
    version: input.version ?? (input.existingPlanVersion ? input.existingPlanVersion + 1 : 1),
    updatedAt: deterministicTimestamp,
    status: 'proposed',
    targetPageBudget: input.targetPageBudget,
    articles: planItems,
    ...(input.sectionIdByArticleId ? { sectionConstraints: [...sectionConstraints] } : {}),
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    isSampleData: Boolean(input.isSampleData),
  };

  // Step 5: Run Page Budget & Constraint Validation (#34)
  const budgetReport = validateAndOptimizeIssueBudget({
    plan: primaryPlan,
    placements: primarySchedule.scheduledPlacements,
    sectionConstraints,
    sectionConstraintsUseStableIds: Boolean(input.sectionIdByArticleId),
    lockedArticles,
    knownArticleIds: input.knownArticleIds,
    requireAllKnownArticles: input.requireAllKnownArticles,
    knownArchetypeIds: input.knownArchetypeIds,
    inspectedIdmlByFileId: input.inspectedIdmlByFileId,
    designDnaProvider: designDna,
    targetDesignEraId: targetEraId,
    expectedVersion: input.expectedVersion,
    humanApprovalGranted: input.humanApprovalGranted,
  });

  // Also append any unsupported DOCX content diagnostics to budgetReport if present
  const unsupportedDiagnostics: ConstraintDiagnostic[] = [];
  for (const c of classifications) {
    if (
      c.refusalReasons?.some((r) => r.toLowerCase().includes('unsupported')) ||
      c.editorialRoles.some((r) => r.role === 'unsupported')
    ) {
      unsupportedDiagnostics.push({
        code: 'UNSUPPORTED_DOCX_CONTENT',
        severity: 'warning',
        message: `DESTEKLENMEYEN_DOCX_ICERIGI: "${c.articleId}" makalesinde desteklenmeyen DOCX yapısı tespit edildi; insan incelemesi (reviewRequired=true) zorunlu kılındı.`,
        affectedArticleIds: [c.articleId],
        affectedSectionIds: [],
      });
    }
  }
  if (unsupportedDiagnostics.length > 0) {
    budgetReport.diagnostics.push(...unsupportedDiagnostics);
  }

  // Build candidatePlans list starting with Primary Plan followed by optimizer alternative plans
  const primaryCandidateProposal: AlternativeIssuePlanProposal = {
    candidateId: `${primaryPlan.planId}-primary`,
    strategy: 'primary-balanced',
    label: 'Birincil Dengeli Sayı Planı (Primary Balanced Plan)',
    explanation: `${primarySchedule.scheduledPlacements.length} makale, ${primarySchedule.sections.length} bölüm halinde sıralandı (${primarySchedule.totalMinPages}–${primarySchedule.totalMaxPages} sezgisel sayfa, hedef bütçe: ${input.targetPageBudget} s.).`,
    tradeoffs: [
      'Tüm sayfa tahminleri sezgiseldir (heuristic-unmeasured); yerel InDesign doğrulaması gerektirir.',
    ],
    resolvedViolationCodes: [],
    deferredArticleIds: [],
    totalMinPages: primarySchedule.totalMinPages,
    totalMaxPages: primarySchedule.totalMaxPages,
    fitsTargetBudgetAtMin: primarySchedule.totalMinPages <= input.targetPageBudget,
    fitsTargetBudgetAtMax: primarySchedule.totalMaxPages <= input.targetPageBudget,
    plan: primaryPlan,
    placements: primarySchedule.scheduledPlacements,
    sections: primarySchedule.sections,
  };

  return WholeIssuePlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    plan: primaryPlan,
    placements: primarySchedule.scheduledPlacements,
    sections: primarySchedule.sections,
    classifications,
    budgetReport,
    candidatePlans: [primaryCandidateProposal, ...budgetReport.alternativePlans],
    humanApprovalRequired: true,
    nativeLayoutVerified: false,
    ...(input.targetDesignEraId ? { targetDesignEraId: input.targetDesignEraId } : {}),
  });
}

/**
 * Deterministic 20-article synthetic magazine issue corpus builder for
 * whole-issue planning (#32), page-fit (#33), and budget optimization (#34) tests.
 */
export function buildSyntheticTwentyArticleCorpus(): StructuredArticle[] {
  const specs: Array<{
    id: string;
    kicker: string;
    title: string;
    byline: string;
    editorialType: EditorialContentRole;
    words: number;
    images?: number;
    tables?: number;
    isInterview?: boolean;
    isPoetry?: boolean;
    isReview?: boolean;
  }> = [
    { id: 'art-01-contents', kicker: 'İçindekiler', title: 'Bu Sayıda', byline: 'Yayın Kurulu', editorialType: 'other', words: 180 },
    { id: 'art-02-editorial', kicker: 'Sunuş', title: 'Yeni Bir Edebiyat Mevsimi', byline: 'Hasan Ali', editorialType: 'column', words: 420 },
    { id: 'art-03-focus-1', kicker: 'Dosya', title: 'Modern Türk Şiirinde Ses ve İmge', byline: 'Prof. Dr. Zeynep Kaya', editorialType: 'dossier', words: 1150, images: 1 },
    { id: 'art-04-focus-2', kicker: 'Dosya', title: 'İkinci Yeni Sonrası Anlam Arayışı', byline: 'Dr. Murat Demir', editorialType: 'dossier', words: 980 },
    { id: 'art-05-focus-3', kicker: 'Dosya', title: 'Dergi Sayfalarında Şiir Eleştirisi', byline: 'Selin Arslan', editorialType: 'dossier', words: 890 },
    { id: 'art-06-essay-1', kicker: 'Deneme', title: 'Zamanın Ruhu ve Roman', byline: 'Ahmet Yılmaz', editorialType: 'essay', words: 1050 },
    { id: 'art-07-essay-2', kicker: 'Deneme', title: 'Şehir, Hafıza ve Yalnızlık', byline: 'Elif Şahin', editorialType: 'essay', words: 860 },
    { id: 'art-08-essay-3', kicker: 'Deneme', title: 'Kütüphanelerin Sessiz Tarihi', byline: 'Kemal Öztürk', editorialType: 'essay', words: 920 },
    { id: 'art-09-essay-4', kicker: 'Deneme', title: 'Mektup Edebiyatının Dönüşümü', byline: 'Leyla Çelik', editorialType: 'essay', words: 780 },
    { id: 'art-10-interview-1', kicker: 'Söyleşi', title: 'Edebiyat ve Sinema Üzerine Söyleşi', byline: 'Cemil Meriç', editorialType: 'interview', words: 1320, images: 1, isInterview: true },
    { id: 'art-11-interview-2', kicker: 'Söyleşi', title: 'Çeviri Sanatı Üzerine Konuşmalar', byline: 'Berna Moran', editorialType: 'interview', words: 1100, isInterview: true },
    { id: 'art-12-poetry-1', kicker: 'Şiir', title: 'Akşamüstleri ve Kuşlar', byline: 'Oktay Rifat', editorialType: 'poetry', words: 95, isPoetry: true },
    { id: 'art-13-poetry-2', kicker: 'Şiir', title: 'Deniz Kenarında Yalnızlık', byline: 'Melih Cevdet', editorialType: 'poetry', words: 110, isPoetry: true },
    { id: 'art-14-poetry-3', kicker: 'Şiir', title: 'Kış Bahçesi Prelüdü', byline: 'Behçet Necatigil', editorialType: 'poetry', words: 85, isPoetry: true },
    { id: 'art-15-poetry-4', kicker: 'Şiir', title: 'Rüzgârın Getirdiği Sesler', byline: 'Gülten Akın', editorialType: 'poetry', words: 120, isPoetry: true },
    { id: 'art-16-review-1', kicker: 'Kitaplık', title: 'Kitap İncelemesi: Huzur ve Modernleşme', byline: 'Doğan Hızlan', editorialType: 'review', words: 640, isReview: true },
    { id: 'art-17-review-2', kicker: 'Kitaplık', title: 'Kitap Eleştirisi: Tutunamayanlar Üzerine', byline: 'Fethi Naci', editorialType: 'review', words: 710, isReview: true },
    { id: 'art-18-arts-1', kicker: 'Kültür Sanat', title: 'İstanbul Bienali ve Çağdaş Sanat Notları', byline: 'Sezer Tansuğ', editorialType: 'essay', words: 680, images: 1 },
    { id: 'art-19-news-1', kicker: 'Haber', title: 'Yılın Edebiyat Ödülleri Açıklandı', byline: 'Haber Merkezi', editorialType: 'other', words: 360 },
    { id: 'art-20-colophon', kicker: 'Künye', title: 'Karabatak Dergisi Künye ve Yayın İlkeleri', byline: 'Yayın Yönetmeni', editorialType: 'other', words: 210 },
  ];

  const makeSeg = (
    sourceBlockId: string,
    orderIndex: number,
    text: string,
    overrides: Partial<StructuredArticle['segments'][number]> = {}
  ): StructuredArticle['segments'][number] => {
    const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
    return {
      sourceBlockId,
      orderIndex,
      role: 'body',
      styleName: 'Normal',
      headingLevel: null,
      text,
      charCount: text.length,
      wordCount: words,
      inlineFormatting: {
        hasBold: false,
        hasItalic: false,
        hasUnderline: false,
        hasLinks: false,
        hasFootnoteRefs: false,
        isPartialRunFormatting: false,
      },
      unsupportedFormattingFlags: [],
      revisions: [],
      referencedFootnoteIds: [],
      footnoteId: null,
      parentBlockId: null,
      tableMetadata: null,
      preservationStatus: 'preserved',
      notes: [],
      ...overrides,
    };
  };

  return specs.map((spec, idx) => {
    const segments: StructuredArticle['segments'] = [
      makeSeg('block-0', 0, spec.kicker, { role: 'lead', styleName: 'Kicker' }),
      makeSeg('block-1', 1, spec.title, { role: 'headline', styleName: 'Title', headingLevel: 1 }),
      makeSeg('block-2', 2, spec.byline, { role: 'byline', styleName: 'Byline' }),
    ];

    if (spec.isPoetry) {
      for (let s = 0; s < 5; s++) {
        segments.push(
          makeSeg(`block-${s + 3}`, s + 3, `Dizeler akıp gider sessizce su gibi ${s + 1}`, {
            role: 'body',
            styleName: 'Normal',
            wordCount: 7,
          })
        );
      }
    } else if (spec.isInterview) {
      const turns = Math.max(4, Math.ceil(spec.words / 180));
      const perTurnWords = Math.max(20, Math.round(spec.words / turns));
      for (let t = 0; t < turns; t++) {
        const speaker = t % 2 === 0 ? 'Soran' : 'Yanıtlayan';
        segments.push(
          makeSeg(
            `block-${t + 3}`,
            t + 3,
            `${speaker}: Edebiyat dünyasında yeni anlatı olanakları üzerine düşüncelerimiz ${t + 1}.`,
            {
              role: 'body',
              styleName: 'Normal',
              wordCount: perTurnWords,
            }
          )
        );
      }
    } else {
      const paraCount = Math.max(3, Math.ceil(spec.words / 150));
      const perParaWords = Math.max(15, Math.round(spec.words / paraCount));
      for (let p = 0; p < paraCount; p++) {
        const text =
          spec.isReview && p === 0
            ? 'İletişim Yayınları, ISBN 978-975-05-1234-5, 320 sayfa, İstanbul.'
            : `Bu paragraf ${spec.title} makalesinin ${p + 1}. bölümünü oluşturmaktadır.`;
        segments.push(
          makeSeg(`block-${p + 3}`, p + 3, text, {
            role: 'body',
            styleName: 'Normal',
            wordCount: perParaWords,
          })
        );
      }
    }

    const totalWords = segments.reduce((s, seg) => s + seg.wordCount, 0);
    const totalChars = segments.reduce((s, seg) => s + seg.charCount, 0);
    const images: StructuredArticle['images'] = Array.from({ length: spec.images ?? 0 }, (_, imgIdx) => ({
      imageId: `${spec.id}-img-${imgIdx + 1}`,
      targetPath: `media/${spec.id}-${imgIdx + 1}.jpg`,
      captionCandidate: `Görsel ${imgIdx + 1}`,
      status: 'embedded-reference',
    }));

    return {
      schemaVersion: SCHEMA_VERSION,
      articleId: spec.id,
      sourceFileId: `file-${spec.id}`,
      sourceFileName: `${spec.id}.docx`,
      sourceSha256: String(idx + 1).padStart(64, '0'),
      importedAt: '2026-10-27T00:00:00.000Z',
      editorialType: spec.editorialType,
      title: spec.title,
      subtitleCandidate: null,
      bylineCandidate: spec.byline,
      segments,
      images,
      lossAccounting: {
        totalSourceBlocks: segments.length,
        preservedBlocks: segments.length,
        reviewRequiredBlocks: 0,
        unsupportedBlocks: 0,
        totalCharactersExtracted: totalChars,
        totalWordsExtracted: totalWords,
        footnotesDetected: 0,
        unlinkedFootnotesCount: 0,
        trackedInsertionsCount: 0,
        trackedDeletionsCount: 0,
        tablesDetected: spec.tables ?? 0,
        embeddedMediaCount: images.length,
        warnings: [],
      },
      classificationMethod: 'deterministic-heuristic',
      classificationReviewRequired: false,
      isSampleData: false,
    };
  });
}
