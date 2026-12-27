import {
  IdmlInspectionReport,
  IssueSectionConstraint,
  IssuePlanArticleItem,
  LayoutArchetype,
  PageRangeEstimate,
  ReviewedSectionTransition,
  ReviewedSectionTransitionSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
  collapseStyleName,
} from '../../contracts/src/index.ts';

export const UNASSIGNED_ARCHETYPE_ID = 'unassigned-archetype' as const;

/** Build source-linked spread candidates without claiming a native or visual measurement. */
export function deriveArchetypesFromIdml(report: IdmlInspectionReport): LayoutArchetype[] {
  if (report.status !== 'parsed' && report.status !== 'partially-parsed') return [];

  const visibleTextFramesBySpread = new Map<string, IdmlInspectionReport['textFrames']>();
  for (const frame of report.textFrames) {
    if (!frame.isVisible) continue;
    let frames = visibleTextFramesBySpread.get(frame.spreadId);
    if (!frames) {
      frames = [];
      visibleTextFramesBySpread.set(frame.spreadId, frames);
    }
    frames.push(frame);
  }

  const visibleImageFramesBySpread = new Map<string, IdmlInspectionReport['imageFrames']>();
  for (const frame of report.imageFrames) {
    if (!frame.isVisible) continue;
    let frames = visibleImageFramesBySpread.get(frame.spreadId);
    if (!frames) {
      frames = [];
      visibleImageFramesBySpread.set(frame.spreadId, frames);
    }
    frames.push(frame);
  }

  const activeStoriesById = new Map<string, IdmlInspectionReport['stories']>();
  for (const story of report.stories) {
    if (!story.isActive) continue;
    let list = activeStoriesById.get(story.storyId);
    if (!list) {
      list = [];
      activeStoriesById.set(story.storyId, list);
    }
    list.push(story);
  }

  return report.spreads
    .filter((spread) => spread.spreadType === 'document-spread')
    .map((spread, pageIndex) => {
      const textFrames = visibleTextFramesBySpread.get(spread.spreadId) ?? [];
      const imageFrames = visibleImageFramesBySpread.get(spread.spreadId) ?? [];
      const expectedSlots = new Set<string>();
      let hasBodyOrUnclassifiedTextFrame = false;
      let totalWords = 0;
      let hasInterviewSignal = false;
      let hasPoetrySignal = false;
      let hasReviewSignal = false;

      const countedStories = new Set<string>();
      for (const frame of textFrames) {
        if (!frame.parentStoryId) {
          hasBodyOrUnclassifiedTextFrame = true;
          continue;
        }
        const stories = activeStoriesById.get(frame.parentStoryId);
        if (!stories || stories.length === 0) {
          hasBodyOrUnclassifiedTextFrame = true;
          continue;
        }
        for (const story of stories) {
          if (!countedStories.has(story.storyId)) {
            countedStories.add(story.storyId);
            totalWords += story.wordCount ?? 0;
          }
          const constructs = story.unsupportedConstructs ?? [];
          if (constructs.some((c) => /table/i.test(c))) expectedSlots.add('table');
          if (constructs.some((c) => /footnote|endnote/i.test(c))) expectedSlots.add('footnote');

          if (story.appliedParagraphStyles.length === 0) {
            hasBodyOrUnclassifiedTextFrame = true;
            continue;
          }
          for (const styleName of story.appliedParagraphStyles) {
            const normalized = normalizeSlot(styleName);
            if (/soylesi|roportaj|interview|soru|cevap|question|answer/.test(normalized)) {
              hasInterviewSignal = true;
            }
            if (/siir|poetry|poem|dize|misra/.test(normalized)) {
              hasPoetrySignal = true;
            }
            if (/elestiri|inceleme|kritik|review/.test(normalized)) {
              hasReviewSignal = true;
            }

            if (/caption|altyazi|resimalti|fotografalti|cutline/.test(normalized)) expectedSlots.add('caption');
            else if (/footnote|dipnot/.test(normalized)) expectedSlots.add('footnote');
            else if (/table|tablo/.test(normalized)) expectedSlots.add('table');
            else if (/subtitle|subhead|dek|deck|spot|altbaslik/.test(normalized)) expectedSlots.add('subtitle');
            else if (/heading|arabaslik/.test(normalized)) expectedSlots.add('heading');
            else if (/headline|title|baslik/.test(normalized)) expectedSlots.add('headline');
            else if (/byline|author|yazar|imza/.test(normalized)) expectedSlots.add('byline');
            else if (/quote|alinti/.test(normalized)) expectedSlots.add('pullQuote');
            else if (/govde|metin|body|normal|paragraf|text|basicparagraph/.test(normalized)) expectedSlots.add('body');
            else hasBodyOrUnclassifiedTextFrame = true;
          }
        }
      }
      if (hasBodyOrUnclassifiedTextFrame) expectedSlots.add('body');
      if (imageFrames.length > 0) expectedSlots.add('image');
      if (expectedSlots.size === 0) expectedSlots.add('body');

      const spreadPages = spread.pages.length || spread.pageCount;
      const isSpread = spreadPages >= 2;
      const isPhotoHeavy =
        imageFrames.length >= 2 && (totalWords < 150 || imageFrames.length > textFrames.length);
      const contentRole: LayoutArchetype['contentRole'] = hasInterviewSignal
        ? 'interview'
        : hasPoetrySignal
        ? 'poetry'
        : hasReviewSignal
        ? 'review'
        : isPhotoHeavy
        ? 'photo-essay'
        : !isSpread
        ? 'column'
        : totalWords > 1500
        ? 'dossier'
        : textFrames.length > 0
        ? 'essay'
        : imageFrames.length > 0
        ? 'photo-essay'
        : 'other';

      const columns = textFrames.map((frame) => frame.columnCount).filter((count): count is number => Number.isInteger(count) && count !== undefined && count > 0);
      const recommendedColumns = columns.length ? Math.max(1, Math.min(6, Math.round(columns.reduce((sum, count) => sum + count, 0) / columns.length))) : undefined;
      const archetypeId = `idml-${report.sha256.slice(0, 10)}-${spread.spreadId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      return {
        schemaVersion: SCHEMA_VERSION,
        archetypeId,
        label: `${report.fileName} · ${spread.spreadId} (${textFrames.length} metin ç.)`,
        description: `${textFrames.length} görünür metin ve ${imageFrames.length} görünür görsel çerçevesi; IDML yapısından türetilmiş aday.`,
        sourceEvidence: [{ issueId: report.fileId, pageIndex, sourceFileHash: report.sha256, spreadId: spread.spreadId, note: report.fileName }],
        contentRole,
        expectedSlots: [...expectedSlots].sort(),
        hardConstraints: [],
        softConstraints: ['IDML frame/story yapısından türetilmiş; gerçek tipografik uyum ve sayfa taşması ölçülmemiştir.'],
        ...(recommendedColumns ? { recommendedColumns } : {}),
        adjustableGeometry: true,
        confidence: null,
        status: report.isSampleData ? 'sample-only' as const : 'inferred-candidate' as const,
      };
    });
}

export interface ArchetypeRecommendation {
  archetypeId: string;
  label: string;
  score: number;
  rationale: string;
  evidence: string[];
  sourceEvidence: LayoutArchetype['sourceEvidence'];
  confidence: number | null;
  status: LayoutArchetype['status'];
  reviewRequired: true;
}

const SLOT_ROLE_ALIASES: Record<string, string[]> = {
  headline: ['headline', 'title', 'başlık', 'ana başlık'],
  subtitle: ['subtitle', 'dek', 'spot', 'altbaşlık'],
  byline: ['byline', 'author', 'yazar', 'imza'],
  lead: ['lead', 'opening', 'giriş', 'açılış'],
  heading: ['heading', 'section heading', 'ara başlık'],
  body: ['body', 'text', 'metin', 'gövde'],
  pullQuote: ['pullquote', 'pull quote', 'quote', 'alıntı'],
  caption: ['caption', 'cutline', 'altyazı', 'resim altı'],
  table: ['table', 'tablo'],
  footnote: ['footnote', 'dipnot'],
  image: ['image', 'photo', 'visual', 'görsel', 'fotoğraf'],
};

function normalizeSlot(value: string): string {
  return collapseStyleName(value);
}

/**
 * Rank existing, source-backed layout archetypes against extracted article structure.
 * Scores are deterministic relevance scores, not model confidence or measured fit.
 */
export function recommendArchetypes(
  article: StructuredArticle,
  archetypes: readonly LayoutArchetype[],
  limit = 3
): ArchetypeRecommendation[] {
  if (!Number.isInteger(limit) || limit < 1) return [];

  const presentRoles = new Set<string>(article.segments.map((segment) => segment.role));
  if (article.images.length > 0 || article.lossAccounting.embeddedMediaCount > 0) {
    presentRoles.add('image');
  }
  const roleEvidence = Array.from(presentRoles).sort();

  return archetypes
    .filter((archetype) => archetype.status !== 'rejected')
    .map((archetype) => {
      const matches = archetype.expectedSlots.filter((slot) => {
        const normalized = normalizeSlot(slot);
        return Object.entries(SLOT_ROLE_ALIASES).some(
          ([role, aliases]) =>
            presentRoles.has(role) &&
            aliases.some((alias) => normalizeSlot(alias) === normalized)
        );
      });
      const roleMatch = archetype.contentRole === article.editorialType;
      const totalSignals = Math.max(1, archetype.expectedSlots.length + 1);
      const score = Number(((matches.length + Number(roleMatch)) / totalSignals).toFixed(3));
      const evidence = [
        `DOCX editorialType=${article.editorialType}${roleMatch ? ' (eşleşti)' : ' (eşleşmedi)'}`,
        `Kaynak blok rolleri: ${roleEvidence.join(', ') || 'belirlenmedi'}`,
        matches.length
          ? `Arketip yuvalarıyla eşleşen roller: ${matches.join(', ')}`
          : 'Beklenen yuvalarla eşleşen kaynak rolü yok',
        `Arketip kaynak kanıtı: ${archetype.sourceEvidence.length} referans`,
      ];
      return {
        archetypeId: archetype.archetypeId,
        label: archetype.label,
        score,
        rationale: `Yapısal benzerlik adayı (puan ${score}); yerel dizgi/uyum ölçümü değildir. Tasarımcı doğrulaması gerekir.`,
        evidence,
        sourceEvidence: archetype.sourceEvidence,
        confidence: archetype.confidence,
        status: archetype.status,
        reviewRequired: true as const,
      };
    })
    .sort((a, b) => b.score - a.score || a.archetypeId.localeCompare(b.archetypeId))
    .slice(0, limit);
}

export interface IssuePlanValidationContext {
  knownArticleIds: ReadonlySet<string>;
  knownArchetypeIds: ReadonlySet<string>;
  inspectedIdmlByFileId: ReadonlyMap<string, IdmlInspectionReport>;
}

export function estimateHeuristicPageRange(
  article: StructuredArticle,
  archetype?: LayoutArchetype
): PageRangeEstimate {
  const words = article.lossAccounting.totalWordsExtracted;
  const imageCount = Math.max(article.images.length, article.lossAccounting.embeddedMediaCount);
  const tableCount = article.lossAccounting.tablesDetected;

  // Approximate editorial density: ~320-450 words per magazine page, plus opener/image overhead
  const baseMin = Math.max(1, Math.ceil(words / 460) + (imageCount > 0 ? 1 : 0));
  const baseMax = Math.max(
    baseMin + 1,
    Math.ceil(words / 290) + Math.ceil(imageCount * 0.6) + tableCount + 1
  );

  const roleNote =
    archetype?.contentRole === 'poetry'
      ? 'Şiir/kısa metin geniş boşluklu tek sütun sezgisel tahmini'
      : archetype?.contentRole === 'interview'
      ? 'Söyleşi açılış görseli ve soru-cevap akışı sezgisel tahmini'
      : 'Kelime sayısı, görsel ve tablo yoğunluğuna dayalı sezgisel (ölçülmemiş) tahmin';

  return {
    min: baseMin,
    max: baseMax,
    source: 'heuristic-unmeasured',
    rationale: `${words} kelime, ${imageCount} görsel, ${tableCount} tablo (${roleNote}). Gerçek sayfa sığdırma ölçümü yerel InDesign dizgi motoru gerektirir.`,
  };
}

export function validateIssuePlanProposal(
  plan: VersionedIssuePlan,
  context: IssuePlanValidationContext
): { valid: true; warnings: string[] } {
  // 1. Validate schema
  const parsed = VersionedIssuePlanSchema.parse(plan);
  const warnings: string[] = [];

  // 2. Check duplicate positions or duplicate articleIds
  const seenArticles = new Set<string>();
  const seenPositions = new Set<number>();

  for (const item of parsed.articles) {
    if (!context.knownArticleIds.has(item.articleId)) {
      throw new Error(
        `BILINMEYEN_MAKALE_REFERANSI: Sayı planındaki "${item.articleId}" kimlikli makale projede bulunamadı.`
      );
    }
    if (seenArticles.has(item.articleId)) {
      throw new Error(`TEKRARLANAN_MAKALE: "${item.articleId}" sayı planına birden fazla kez eklenmiş.`);
    }
    seenArticles.add(item.articleId);

    if (seenPositions.has(item.position)) {
      throw new Error(`TEKRARLANAN_SIRA_NO: Sayı planında ${item.position}. sıra birden fazla öğeye atanmış.`);
    }
    seenPositions.add(item.position);

    for (const archId of item.archetypeCandidates) {
      if (archId === UNASSIGNED_ARCHETYPE_ID) {
        warnings.push(
          `Sıra #${item.position} (${item.articleId}): Henüz onaylanmış bir mizanpaj arketipi atanmadı (${UNASSIGNED_ARCHETYPE_ID}).`
        );
        continue;
      }
      if (!context.knownArchetypeIds.has(archId)) {
        throw new Error(
          `BILINMEYEN_ARKETIP_ADAYI: "${item.articleId}" makalesi için belirtilen "${archId}" mizanpaj arketipi kayıtlı değil.`
        );
      }
    }

    if (item.estimatedPages.min > item.estimatedPages.max) {
      throw new Error(
        `GECERSIZ_SAYFA_ARALIGI: "${item.articleId}" için minimum sayfa (${item.estimatedPages.min}) maksimum sayfadan (${item.estimatedPages.max}) büyük olamaz.`
      );
    }

    // 3. Check optional IDML Story binding
    if (item.targetIssueFileId && item.targetStoryId) {
      const report = context.inspectedIdmlByFileId.get(item.targetIssueFileId);
      if (!report) {
        throw new Error(
          `BILINMEYEN_HEDEF_IDML: "${item.targetIssueFileId}" kimlikli IDML denetim raporu bulunamadı.`
        );
      }
      const story = report.stories.find((s) => s.storyId === item.targetStoryId);
      if (!story) {
        throw new Error(
          `BILINMEYEN_HEDEF_OYKU: "${item.targetStoryId}" öyküsü "${report.fileName}" arşivinde mevcut değil.`
        );
      }
      if (story.storyContext === 'master-spread-only') {
        throw new Error(
          `MASTER_SPREAD_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde yalnızca kalıp sayfada (MasterSpread) yer alıyor; belge makalesi bağlanamaz.`
        );
      }
      if (!story.isActive) {
        throw new Error(
          `YETIM_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde hiçbir görünür TextFrame tarafından referans alınmıyor (yetim öykü).`
        );
      }
      if (story.editSafety === 'unsupported-read-only') {
        throw new Error(
          `DESTEKLENMEYEN_OYKU_BAGLANTISI_REDDEDILDI: "${item.targetStoryId}" öyküsü "${report.fileName}" içinde desteklenmeyen yapı (${story.unsupportedConstructs.join(', ') || 'bozuk zincir'}) içerdiği için güvenli düzenlenebilir değil.`
        );
      }
    }

    if (item.reviewRequired) {
      warnings.push(
        `Sıra #${item.position} (${item.articleId}): Tasarımcı/editör incelemesi bekliyor.`
      );
    }
  }

  const totalMin = parsed.articles.reduce((s, a) => s + a.estimatedPages.min, 0);
  const totalMax = parsed.articles.reduce((s, a) => s + a.estimatedPages.max, 0);
  if (totalMin > parsed.targetPageBudget) {
    warnings.push(
      `Sezgisel en düşük sayfa toplamı (${totalMin} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşıyor.`
    );
  } else if (totalMax > parsed.targetPageBudget) {
    warnings.push(
      `Sezgisel üst sayfa sınırı (${totalMax} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşabilir.`
    );
  }

  return { valid: true, warnings };
}

function sectionMembers(plan: VersionedIssuePlan, sectionId: string): string[] {
  return plan.articles
    .filter((article) => article.sectionId === sectionId)
    .map((article) => article.articleId)
    .sort();
}

function validateSectionConstraintTransition(
  existing: VersionedIssuePlan,
  updated: VersionedIssuePlan,
  reviewedTransition?: ReviewedSectionTransition
): ReviewedSectionTransition | undefined {
  const nextById = new Map((updated.sectionConstraints ?? []).map((section) => [section.sectionId, section]));
  const removedPersistedSectionIds: string[] = [];
  const membershipChangedPersistedSectionIds: string[] = [];
  const lockedViolations: string[] = [];

  for (const previous of existing.sectionConstraints ?? []) {
    const next = nextById.get(previous.sectionId);
    if (!next) {
      removedPersistedSectionIds.push(previous.sectionId);
      if (previous.locked) {
        lockedViolations.push(previous.sectionId);
      }
      continue;
    }
    const beforeMembers = sectionMembers(existing, previous.sectionId);
    const afterMembers = sectionMembers(updated, previous.sectionId);
    const membershipChanged =
      beforeMembers.length !== afterMembers.length ||
      beforeMembers.some((id, index) => id !== afterMembers[index]);
    if (membershipChanged) {
      membershipChangedPersistedSectionIds.push(previous.sectionId);
      if (previous.locked || next.locked) {
        lockedViolations.push(previous.sectionId);
      }
    }
    if (previous.locked && next.locked && !sameConstraintExceptLabel(previous, next)) {
      throw new Error(`LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT:${previous.sectionId}`);
    }
  }

  const allAffectedSectionIds = new Set([
    ...removedPersistedSectionIds,
    ...membershipChangedPersistedSectionIds,
  ]);

  if (allAffectedSectionIds.size === 0) {
    if (reviewedTransition !== undefined) {
      throw new Error('REVIEWED_TRANSITION_NO_PERSISTED_CHANGE');
    }
    return undefined;
  }

  if (!reviewedTransition) {
    if (removedPersistedSectionIds.length > 0) {
      throw new Error(`SECTION_IDENTITY_REMOVAL_REQUIRES_REVIEW:${removedPersistedSectionIds[0]}`);
    }
    throw new Error(`SECTION_MEMBERSHIP_TRANSITION_REQUIRES_REVIEW:${membershipChangedPersistedSectionIds[0]}`);
  }

  if (lockedViolations.length > 0) {
    throw new Error(`LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT:${lockedViolations[0]}`);
  }

  const parsedTransition = ReviewedSectionTransitionSchema.parse(reviewedTransition);
  const expectedType: ReviewedSectionTransition['transitionType'] =
    removedPersistedSectionIds.length > 0 ? 'remove-section' : 'reassign-membership';
  if (parsedTransition.transitionType !== expectedType) {
    throw new Error(`REVIEWED_TRANSITION_TYPE_MISMATCH:expected=${expectedType}`);
  }

  const declaredIds = new Set(parsedTransition.affectedSectionIds);
  const exactMatch =
    declaredIds.size === allAffectedSectionIds.size &&
    [...allAffectedSectionIds].every((id) => declaredIds.has(id));
  if (!exactMatch) {
    const expectedList = [...allAffectedSectionIds].sort().join(',');
    throw new Error(`REVIEWED_TRANSITION_AFFECTED_SECTIONS_MISMATCH:expected=${expectedList}`);
  }

  return {
    ...parsedTransition,
    affectedSectionIds: [...declaredIds].sort(),
  };
}

function sameConstraintExceptLabel(a: IssueSectionConstraint, b: IssueSectionConstraint): boolean {
  const { sectionLabel: _aLabel, ...aRest } = a;
  const { sectionLabel: _bLabel, ...bRest } = b;
  return JSON.stringify(aRest) === JSON.stringify(bRest);
}

function hasMaterialSectionChange(a: VersionedIssuePlan, b: VersionedIssuePlan): boolean {
  const oldConstraints = a.sectionConstraints ?? [];
  const newConstraints = b.sectionConstraints ?? [];
  if (JSON.stringify(oldConstraints) !== JSON.stringify(newConstraints)) return true;
  const oldMembership = a.articles.map(({ articleId, sectionId, sectionLabel }) => [articleId, sectionId ?? null, sectionLabel]);
  const newMembership = b.articles.map(({ articleId, sectionId, sectionLabel }) => [articleId, sectionId ?? null, sectionLabel]);
  return JSON.stringify(oldMembership) !== JSON.stringify(newMembership);
}

export function applyIssuePlanUpdate(
  existing: VersionedIssuePlan,
  expectedVersion: number,
  patch: {
    issueTitle?: string;
    issueNumber?: string;
    targetPageBudget?: number;
    status?: VersionedIssuePlan['status'];
    articles?: IssuePlanArticleItem[];
    sectionConstraints?: IssueSectionConstraint[];
    compositionProfileRef?: VersionedIssuePlan['compositionProfileRef'] | null;
    reviewedTransition?: ReviewedSectionTransition;
  },
  context: IssuePlanValidationContext
): { plan: VersionedIssuePlan; warnings: string[]; reviewedTransition?: ReviewedSectionTransition } {
  if (existing.version !== expectedVersion) {
    throw new Error(
      `SURUM_CAKISMASI (VERSION_CONFLICT): Plan sürümü değişmiş (beklenen: v${expectedVersion}, mevcut: v${existing.version}). Üzerine yazma engellendi.`
    );
  }

  const candidate: VersionedIssuePlan = {
    ...existing,
    issueTitle: patch.issueTitle ?? existing.issueTitle,
    issueNumber: patch.issueNumber ?? existing.issueNumber,
    targetPageBudget: patch.targetPageBudget ?? existing.targetPageBudget,
    status: patch.status ?? existing.status,
    articles: patch.articles
      ? patch.articles.map((item, idx) => ({
          ...item,
          position: idx + 1,
        }))
      : existing.articles,
    ...(patch.sectionConstraints !== undefined
      ? { sectionConstraints: patch.sectionConstraints }
      : existing.sectionConstraints !== undefined
        ? { sectionConstraints: existing.sectionConstraints }
        : {}),
    ...(patch.compositionProfileRef === undefined
      ? (existing.compositionProfileRef ? { compositionProfileRef: existing.compositionProfileRef } : {})
      : patch.compositionProfileRef === null
        ? {}
        : { compositionProfileRef: patch.compositionProfileRef }),
    version: existing.version + 1,
    updatedAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    nativeLayoutVerified: false,
  };

  const validatedTransition = validateSectionConstraintTransition(existing, candidate, patch.reviewedTransition);
  const sectionChanged = hasMaterialSectionChange(existing, candidate);
  if (sectionChanged && patch.status === 'approved') {
    throw new Error('APPROVAL_CANNOT_SURVIVE_CONSTRAINT_CHANGE');
  }
  const updated: VersionedIssuePlan = sectionChanged &&
      ['approved', 'processing', 'structurally-validated', 'native-verified'].includes(existing.status)
    ? { ...candidate, status: 'proposed' }
    : candidate;

  const { warnings } = validateIssuePlanProposal(updated, context);
  return {
    plan: updated,
    warnings,
    ...(validatedTransition ? { reviewedTransition: validatedTransition } : {}),
  };
}

export {
  classifyArticleStructure,
  extractManuscriptMetrics,
  type DocxFidelityIRLike,
} from './article-classification.ts';
export {
  type DesignDnaArchetypeLike,
  type DesignDnaLibraryLike,
  type DesignDnaProvider,
  type DesignDnaRetrievalOptions,
  convertRecommendationToPlanItem,
  isVerifiedRealProvenance,
  LiveDesignDnaAdapter,
  OfflineFallbackDesignDnaProvider,
} from './design-dna-adapter.ts';
export {
  assertOfflinePageFitHonesty,
  computeHeuristicPageRangeFromMetrics,
  OfflineHeuristicPageFitAdapter,
  type PageFitMeasurementAdapter,
  type PageFitMeasurementInput,
} from './page-fit.ts';
export {
  type BudgetOptimizationInput,
  computeParityPadding,
  computePlacementSchedule,
  validateAndOptimizeIssueBudget,
} from './budget-optimizer.ts';
export {
  buildSyntheticTwentyArticleCorpus,
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
  planWholeIssue,
  type WholeIssuePlanningInput,
} from './whole-issue-planner.ts';
// Note: layout-constraint-contract.ts and script-typography-checks.ts are Node/server-only
// modules (they import `node:crypto`) and must be imported directly rather than re-exported
// from this browser-imported barrel.
export {
  ArticleRoleSchema,
  type ArticleRole,
  EditorialSectionRoleSchema,
  type EditorialSectionRole,
  ArticleClassificationStatusSchema,
  type ArticleClassificationStatus,
  ArticleClassificationEvidenceSchema,
  type ArticleClassificationEvidence,
  ArticleClassificationFieldSchema,
  type ArticleClassificationField,
  ArticleRoleAssignmentSchema,
  type ArticleRoleAssignment,
  ArticleImageClassificationSchema,
  type ArticleImageClassification,
  ManuscriptMetricsSchema,
  type ManuscriptMetrics,
  ArticleClassificationReportSchema,
  type ArticleClassificationReport,
  PageFitEvidenceClassificationSchema,
  type PageFitEvidenceClassification,
  OfflinePageFitEvidenceClassificationSchema,
  type OfflinePageFitEvidenceClassification,
  HeuristicOversetRiskSchema,
  type HeuristicOversetRisk,
  PageFitMeasurementRecordSchema,
  type PageFitMeasurementRecord,
  DesignDnaLifecycleStatusSchema,
  type DesignDnaLifecycleStatus,
  DesignDnaRecommendationSchema,
  type DesignDnaRecommendation,
  DesignDnaDiagnosticReasonSchema,
  type DesignDnaDiagnosticReason,
  DesignDnaRetrievalResultSchema,
  type DesignDnaRetrievalResult,
  SectionStartPageParitySchema,
  type SectionStartPageParity,
  IssueSectionConstraintSchema,
  type IssueSectionConstraint,
  LockedArticleConstraintSchema,
  type LockedArticleConstraint,
  PlannedArticlePlacementSchema,
  type PlannedArticlePlacement,
  PlannedSectionSummarySchema,
  type PlannedSectionSummary,
  ConstraintViolationCodeSchema,
  type ConstraintViolationCode,
  ConstraintDiagnosticSchema,
  type ConstraintDiagnostic,
  AlternativeIssuePlanProposalSchema,
  type AlternativeIssuePlanProposal,
  BudgetValidationAndOptimizationReportSchema,
  type BudgetValidationAndOptimizationReport,
  WholeIssuePlanningResultSchema,
  type WholeIssuePlanningResult,
  type StructuredArticle,
} from '../../contracts/src/index.ts';
