import {
  type AlternativeIssuePlanProposal,
  type ArticleClassificationReport,
  type ConstraintDiagnostic,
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
  VersionedIssuePlanSchema,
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
  OfflineFallbackDesignDnaProvider,
} from './design-dna-adapter.ts';
import { UNASSIGNED_ARCHETYPE_ID } from './index.ts';
import {
  assertOfflinePageFitHonesty,
  OfflineHeuristicPageFitAdapter,
  type PageFitMeasurementAdapter,
} from './page-fit.ts';
import {
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
} from './whole-issue-planner.ts';

export interface SavedPlanScheduleProjectionInput {
  plan: VersionedIssuePlan;
  articles: readonly StructuredArticle[];
  fallbackArchetypes?: readonly LayoutArchetype[];
  designDnaProvider?: DesignDnaProvider;
  targetDesignEraId?: string;
  knownArticleIds?: ReadonlySet<string>;
  requireAllKnownArticles?: boolean;
  knownArchetypeIds?: ReadonlySet<string>;
  inspectedIdmlByFileId?: ReadonlyMap<string, IdmlInspectionReport>;
  ledgersByArticleId?: ReadonlyMap<string, DocxContentLedger>;
  pageFitAdapter?: PageFitMeasurementAdapter;
}

function deriveTurkishSectionSlug(sectionLabel: string): string {
  const normalized = sectionLabel
    .normalize('NFC')
    .toLocaleLowerCase('tr-TR')
    .trim()
    .replace(/\s+/gu, '-')
    .replace(/[^a-z0-9çğıöşü-]/gu, '')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '');
  return normalized || 'bolum';
}

function resolveValidSectionRole(candidate: string | undefined): EditorialSectionRole {
  if (candidate && (CANONICAL_SECTION_ORDER as readonly string[]).includes(candidate)) {
    return candidate as EditorialSectionRole;
  }
  return 'general';
}

/**
 * Deterministically projects a WholeIssuePlanningResult from an already-saved
 * VersionedIssuePlan without re-sorting unlocked articles or regenerating
 * archetype candidates. Recomputes heuristic page fit from each validated DOCX
 * article and its saved primary archetype so tampered/stale saved ranges are
 * caught downstream by schedule consistency checks.
 */
export function projectWholeIssueScheduleFromPlan(
  input: SavedPlanScheduleProjectionInput
): WholeIssuePlanningResult {
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  assertOfflinePageFitHonesty({
    nativeLayoutVerified: plan.nativeLayoutVerified,
  });

  if (plan.articles.length === 0) {
    throw new Error('EMPTY_ISSUE_PLAN: Saved issue plan contains no articles to project.');
  }

  const pageFitAdapter = input.pageFitAdapter ?? new OfflineHeuristicPageFitAdapter();
  const designDna = input.designDnaProvider ?? new OfflineFallbackDesignDnaProvider();
  const targetEraId = input.targetDesignEraId ?? 'default-design-era';

  const articleById = new Map<string, StructuredArticle>();
  for (const article of input.articles) {
    if (articleById.has(article.articleId)) {
      throw new Error(
        `TEKRARLANAN_MAKALE: "${article.articleId}" makale kimliği girdi listesinde birden fazla kez tekrarlanıyor.`
      );
    }
    articleById.set(article.articleId, article);
  }

  const archetypeById = new Map<string, LayoutArchetype>();
  for (const archetype of input.fallbackArchetypes ?? []) {
    archetypeById.set(archetype.archetypeId, archetype);
  }

  const sectionConstraints = plan.sectionConstraints ?? [];
  const hasPersistedConstraints = sectionConstraints.length > 0;
  const sectionConstraintById = new Map<string, IssueSectionConstraint>();
  for (const sc of sectionConstraints) {
    if (sectionConstraintById.has(sc.sectionId)) {
      throw new Error(`DUPLICATE_SECTION_ID: ${sc.sectionId}`);
    }
    sectionConstraintById.set(sc.sectionId, sc);
  }

  const seenPlanArticleIds = new Set<string>();
  const classificationsByArticleId = new Map<string, ArticleClassificationReport>();
  const classifications: ArticleClassificationReport[] = [];

  for (const item of plan.articles) {
    if (seenPlanArticleIds.has(item.articleId)) {
      throw new Error(
        `TEKRARLANAN_MAKALE: "${item.articleId}" sayı planında birden fazla kez yer alıyor.`
      );
    }
    seenPlanArticleIds.add(item.articleId);

    const article = articleById.get(item.articleId);
    if (!article) {
      throw new Error(
        `BILINMEYEN_MAKALE_REFERANSI: Sayı planındaki "${item.articleId}" kimlikli makale çözümlenemedi.`
      );
    }

    const ledger = input.ledgersByArticleId?.get(article.articleId);
    const classification = classifyArticleStructure(article, ledger);
    classificationsByArticleId.set(article.articleId, classification);
    classifications.push(classification);
  }

  if (hasPersistedConstraints) {
    for (const constraint of sectionConstraints) {
      if (!plan.articles.some((item) => item.sectionId === constraint.sectionId)) {
        throw new Error(
          `UNKNOWN_SECTION_MEMBERSHIP: Persisted section ${constraint.sectionId} has no scheduled article.`
        );
      }
    }
  }

  // Precompute a uniform sectionRole per persisted sectionId so all placements
  // in a persisted section agree on sectionRole.
  const persistedRoleBySectionId = new Map<string, EditorialSectionRole>();
  if (hasPersistedConstraints) {
    for (const constraint of sectionConstraints) {
      if (constraint.sectionRole) {
        if (!(CANONICAL_SECTION_ORDER as readonly string[]).includes(constraint.sectionRole)) {
          throw new Error(
            `INVALID_SECTION_ROLE: Section ${constraint.sectionId} has an unsupported editorial role.`
          );
        }
        persistedRoleBySectionId.set(constraint.sectionId, constraint.sectionRole);
      } else {
        const firstMember = plan.articles.find((item) => item.sectionId === constraint.sectionId);
        const firstClassification = firstMember
          ? classificationsByArticleId.get(firstMember.articleId)
          : undefined;
        persistedRoleBySectionId.set(
          constraint.sectionId,
          resolveValidSectionRole(firstClassification?.sectionRole?.value ?? undefined)
        );
      }
    }
  }

  const usedSectionIds = new Set<string>(sectionConstraintById.keys());
  let activeFallbackGroup:
    | { sectionId: string; sectionLabel: string; sectionRole: EditorialSectionRole }
    | null = null;

  const initialPlacements: PlannedArticlePlacement[] = [];
  const lockedArticles: LockedArticleConstraint[] = [];

  for (let idx = 0; idx < plan.articles.length; idx++) {
    const item = plan.articles[idx];
    const article = articleById.get(item.articleId)!;
    const classification = classificationsByArticleId.get(item.articleId)!;

    // Validate saved archetype candidates against knownArchetypeIds or UNASSIGNED_ARCHETYPE_ID
    for (const archId of item.archetypeCandidates) {
      if (archId === UNASSIGNED_ARCHETYPE_ID) continue;
      if (input.knownArchetypeIds && !input.knownArchetypeIds.has(archId)) {
        throw new Error(
          `MISSING_OR_UNSUPPORTED_ARCHETYPE: "${item.articleId}" için belirtilen "${archId}" arketipi kayıtlı değil.`
        );
      }
      const arch = archetypeById.get(archId);
      if (arch?.status === 'rejected') {
        throw new Error(
          `MISSING_OR_UNSUPPORTED_ARCHETYPE: "${item.articleId}" için belirtilen "${archId}" arketipi reddedilmiş.`
        );
      }
    }

    const primaryArchetypeId = item.archetypeCandidates[0];
    const primaryArchetype =
      primaryArchetypeId && primaryArchetypeId !== UNASSIGNED_ARCHETYPE_ID
        ? archetypeById.get(primaryArchetypeId)
        : undefined;

    let sectionId: string;
    let sectionLabel: string;
    let sectionRole: EditorialSectionRole;

    if (hasPersistedConstraints && item.sectionId !== undefined) {
      const constraint = sectionConstraintById.get(item.sectionId);
      if (!constraint) {
        throw new Error(
          `UNKNOWN_SECTION_MEMBERSHIP: Article ${item.articleId} references missing section ${item.sectionId}.`
        );
      }
      sectionId = constraint.sectionId;
      sectionLabel = constraint.sectionLabel;
      sectionRole = persistedRoleBySectionId.get(constraint.sectionId)!;
      activeFallbackGroup = null;
    } else {
      sectionRole = resolveValidSectionRole(classification.sectionRole?.value ?? undefined);
      sectionLabel = item.sectionLabel || DEFAULT_TURKISH_SECTION_LABELS[sectionRole] || 'Genel Yazılar';

      if (
        activeFallbackGroup &&
        activeFallbackGroup.sectionLabel === sectionLabel &&
        activeFallbackGroup.sectionRole === sectionRole
      ) {
        sectionId = activeFallbackGroup.sectionId;
      } else {
        const baseId = `sec-${sectionRole}-${deriveTurkishSectionSlug(sectionLabel)}`;
        let candidateId = baseId;
        let suffix = 2;
        while (usedSectionIds.has(candidateId)) {
          candidateId = `${baseId}-${suffix}`;
          suffix += 1;
        }
        usedSectionIds.add(candidateId);
        sectionId = candidateId;
        activeFallbackGroup = { sectionId, sectionLabel, sectionRole };
      }
    }

    const effectiveContentRole = (
      classification.articleType.status === 'classified' && classification.articleType.value
        ? classification.articleType.value
        : article.editorialType
    ) as EditorialContentRole;

    const pageFitRecord = pageFitAdapter.measureArticleFit({
      articleId: article.articleId,
      contentRole: effectiveContentRole,
      metrics: classification.manuscriptMetrics,
      archetype: primaryArchetype,
    });

    if (item.locked) {
      lockedArticles.push({
        articleId: item.articleId,
        lockedPosition: item.position,
        lockedSectionLabel: sectionLabel,
        ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
        ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
      });
    }

    initialPlacements.push({
      articleId: item.articleId,
      position: idx + 1,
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
      archetypeCandidates: [...item.archetypeCandidates],
      bindingStatus: item.bindingStatus,
      locked: item.locked,
      reviewRequired: item.reviewRequired,
      noMatchDiagnostics: [],
      provenanceVerified: false,
      notes: item.notes ?? '',
    });
  }

  const primarySchedule = computePlacementSchedule(
    initialPlacements,
    sectionConstraints,
    lockedArticles,
    hasPersistedConstraints
  );

  const savedItemById = new Map<string, IssuePlanArticleItem>(
    plan.articles.map((item) => [item.articleId, item])
  );

  const projectedPlanItems: IssuePlanArticleItem[] = primarySchedule.scheduledPlacements.map((p) => {
    const saved = savedItemById.get(p.articleId)!;
    return {
      articleId: p.articleId,
      position: p.position,
      sectionLabel: p.sectionLabel,
      ...(hasPersistedConstraints && saved.sectionId !== undefined ? { sectionId: saved.sectionId } : {}),
      archetypeCandidates: p.archetypeCandidates,
      estimatedPages: p.estimatedPages,
      ...(saved.targetIssueFileId !== undefined ? { targetIssueFileId: saved.targetIssueFileId } : {}),
      ...(saved.targetStoryId !== undefined ? { targetStoryId: saved.targetStoryId } : {}),
      bindingStatus: p.bindingStatus,
      locked: p.locked,
      reviewRequired: p.reviewRequired,
      ...(saved.notes !== undefined ? { notes: saved.notes } : {}),
    };
  });

  const projectedPlan: VersionedIssuePlan = {
    ...plan,
    schemaVersion: SCHEMA_VERSION,
    status: 'proposed',
    articles: projectedPlanItems,
    ...(hasPersistedConstraints ? { sectionConstraints: [...sectionConstraints] } : {}),
    nativeLayoutVerified: false,
  };

  const budgetReport = validateAndOptimizeIssueBudget({
    plan: projectedPlan,
    placements: primarySchedule.scheduledPlacements,
    sectionConstraints,
    sectionConstraintsUseStableIds: hasPersistedConstraints,
    lockedArticles,
    knownArticleIds: input.knownArticleIds,
    requireAllKnownArticles: input.requireAllKnownArticles,
    knownArchetypeIds: input.knownArchetypeIds,
    inspectedIdmlByFileId: input.inspectedIdmlByFileId,
    designDnaProvider: designDna,
    targetDesignEraId: targetEraId,
    expectedVersion: plan.version,
    humanApprovalGranted: plan.status === 'approved',
  });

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

  const primaryCandidateProposal: AlternativeIssuePlanProposal = {
    candidateId: `${projectedPlan.planId}-primary`,
    strategy: 'primary-balanced',
    label: 'Kaydedilmiş Sayı Planı Projeksiyonu (Saved Plan Projection)',
    explanation: `${primarySchedule.scheduledPlacements.length} makale, ${primarySchedule.sections.length} bölüm halinde kaydedilmiş editoryal sıraya göre projelendirildi (${primarySchedule.totalMinPages}–${primarySchedule.totalMaxPages} sezgisel sayfa, hedef bütçe: ${plan.targetPageBudget} s.).`,
    tradeoffs: [
      'Tüm sayfa tahminleri sezgiseldir (heuristic-unmeasured); yerel InDesign doğrulaması gerektirir.',
    ],
    resolvedViolationCodes: [],
    deferredArticleIds: [],
    totalMinPages: primarySchedule.totalMinPages,
    totalMaxPages: primarySchedule.totalMaxPages,
    fitsTargetBudgetAtMin: primarySchedule.totalMinPages <= plan.targetPageBudget,
    fitsTargetBudgetAtMax: primarySchedule.totalMaxPages <= plan.targetPageBudget,
    plan: projectedPlan,
    placements: primarySchedule.scheduledPlacements,
    sections: primarySchedule.sections,
  };

  return WholeIssuePlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    plan: projectedPlan,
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
