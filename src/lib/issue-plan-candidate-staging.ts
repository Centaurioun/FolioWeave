import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { hasMaterialSectionChange } from '../../packages/issue-planner/src/index.ts';
import { collectAffectedSectionIds } from './issue-plan-section-membership.ts';

export interface OptimizePreviewDraftInputs {
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  articles: ReadonlyArray<IssuePlanArticleItem>;
  sectionConstraints?: ReadonlyArray<IssueSectionConstraint>;
}

export interface PreservedBindingSummary {
  articleId: string;
  targetIssueFileId: string;
  targetStoryId: string;
  bindingStatus: IssuePlanArticleItem['bindingStatus'];
  locked: boolean;
}

export interface CandidateSectionCompatibilityReport {
  compatible: boolean;
  emptySectionIds: string[];
  emptySectionLabels: string[];
  missingLockedArticleIds: string[];
  unknownSectionIds: string[];
  issues: string[];
  preservedBindings: PreservedBindingSummary[];
}

export interface CandidateStagingGateInput {
  previewPlanVersion: number | null;
  currentPlanVersion: number | null;
  externalPlanChanged: boolean;
  previewInputKey: string | null;
  currentInputKey: string;
  previewInputDigest?: string;
  expectedInputDigest?: string;
  sectionCompatibility: CandidateSectionCompatibilityReport;
  heuristicAcknowledged: boolean;
}

export interface CandidateStagingGateResult {
  canStage: boolean;
  isStalePlanVersion: boolean;
  hasDraftInputDrift: boolean;
  hasSectionIncompatibility: boolean;
  blockingReasons: string[];
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeValue(entry));
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic canonical JSON representation of optimize-preview draft inputs.
 * Shared across server inputDigest computation and client draft-drift gating.
 */
export function serializeOptimizePreviewInputs(inputs: OptimizePreviewDraftInputs): string {
  return JSON.stringify(
    canonicalizeValue({
      issueTitle: inputs.issueTitle,
      issueNumber: inputs.issueNumber,
      targetPageBudget: inputs.targetPageBudget,
      articles: inputs.articles,
      sectionConstraints: inputs.sectionConstraints ?? [],
    })
  );
}

function isLockedArticlePinnedAtPosition(
  currentItem: IssuePlanArticleItem,
  candidateArticles: ReadonlyArray<IssuePlanArticleItem>
): boolean {
  // Staging assigns ordinals by array order, independently of the declared position.
  const atPosition = candidateArticles[currentItem.position - 1];
  if (!atPosition) {
    return false;
  }
  return atPosition.articleId === currentItem.articleId && atPosition.locked;
}

/** Verify the response against the captured request before offering any of its candidates. */
export async function verifyPreviewInputDigest(inputKey: string, digest?: string): Promise<void> {
  if (digest === undefined) return;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inputKey));
  const expected = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (digest !== expected) {
    throw new Error('Önizleme bu taslakla eşleşmiyor. Bütçe ve yerleşim önizlemesini yeniden oluşturun.');
  }
}

function checkLockedArticles(
  currentItems: ReadonlyArray<IssuePlanArticleItem>,
  candidateArticles: ReadonlyArray<IssuePlanArticleItem>
): { missingLockedArticleIds: string[]; issues: string[] } {
  const keptArticleIds = new Set(candidateArticles.map((item) => item.articleId));
  const lockedItems = currentItems.filter((item) => item.locked);
  const missingLockedItems = lockedItems.filter((item) => !keptArticleIds.has(item.articleId));
  const unpinnedLockedItems = lockedItems.filter(
    (item) =>
      keptArticleIds.has(item.articleId) && !isLockedArticlePinnedAtPosition(item, candidateArticles)
  );

  const missingLockedArticleIds = missingLockedItems.map((item) => item.articleId);
  const issues = [
    ...missingLockedItems.map(
      (item) =>
        `Kilitli makale "${item.articleId}" seçili aday planda eksik; kilitli makaleler ertelenemez.`
    ),
    ...unpinnedLockedItems.map(
      (item) =>
        `Kilitli makale "${item.articleId}" için ${item.position}. sıra ve kilit korunmalıdır.`
    ),
  ];

  return { missingLockedArticleIds, issues };
}

function findUnknownSections(
  candidateArticles: ReadonlyArray<IssuePlanArticleItem>,
  constraintIds: ReadonlySet<string>
): { unknownSectionIds: string[]; issues: string[] } {
  const unknownSectionIdSet = new Set<string>();
  const issues: string[] = [];

  for (const candidateItem of candidateArticles) {
    const { sectionId, articleId } = candidateItem;
    if (!sectionId || constraintIds.has(sectionId)) {
      continue;
    }
    unknownSectionIdSet.add(sectionId);
    issues.push(
      `Aday plandaki "${articleId}" makalesi mevcut kısıtlarda bulunmayan "${sectionId}" bölümüne referans veriyor.`
    );
  }

  return { unknownSectionIds: Array.from(unknownSectionIdSet), issues };
}

function findEmptySections(
  candidateArticles: ReadonlyArray<IssuePlanArticleItem>,
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>
): { emptySectionIds: string[]; emptySectionLabels: string[]; issues: string[] } {
  const keptSectionIds = new Set(
    candidateArticles.map((item) => item.sectionId).filter((id): id is string => Boolean(id))
  );
  const emptySectionIds: string[] = [];
  const emptySectionLabels: string[] = [];
  const issues: string[] = [];

  for (const section of sectionConstraints) {
    if (keptSectionIds.has(section.sectionId)) {
      continue;
    }
    emptySectionIds.push(section.sectionId);
    emptySectionLabels.push(section.sectionLabel);
    issues.push(
      `"${section.sectionLabel}" (${section.sectionId}) bölümü bu aday aktarılırsa üyesiz kalır; en az bir makale korunmalıdır.`
    );
  }

  return { emptySectionIds, emptySectionLabels, issues };
}

function collectPreservedBindings(
  candidateArticles: ReadonlyArray<IssuePlanArticleItem>,
  currentByArticleId: ReadonlyMap<string, IssuePlanArticleItem>
): PreservedBindingSummary[] {
  const preservedBindings: PreservedBindingSummary[] = [];

  for (const candidateItem of candidateArticles) {
    const existing = currentByArticleId.get(candidateItem.articleId);
    const targetIssueFileId = existing?.targetIssueFileId ?? candidateItem.targetIssueFileId ?? null;
    const targetStoryId = existing?.targetStoryId ?? candidateItem.targetStoryId ?? null;
    if (!targetIssueFileId || !targetStoryId) {
      continue;
    }
    preservedBindings.push({
      articleId: candidateItem.articleId,
      targetIssueFileId,
      targetStoryId,
      bindingStatus: existing?.targetStoryId ? existing.bindingStatus : candidateItem.bindingStatus,
      locked: candidateItem.locked,
    });
  }

  return preservedBindings;
}

function findTransitionIssues(
  savedPlan: Pick<VersionedIssuePlan, 'articles' | 'sectionConstraints'>,
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>,
  candidateArticles: ReadonlyArray<IssuePlanArticleItem>
): string[] {
  const savedSections = savedPlan.sectionConstraints ?? [];
  // The drawer only stages a normal save. Acknowledging a heuristic is not a reviewed transition.
  const affectedIds = collectAffectedSectionIds(
    savedSections, sectionConstraints, savedPlan.articles, candidateArticles
  );
  return affectedIds.map((id) => {
    const saved = savedSections.find((section) => section.sectionId === id)!;
    const draft = sectionConstraints.find((section) => section.sectionId === id);
    return saved.locked || draft?.locked
      ? `"${saved.sectionLabel}" bölümünün kilidini açıp kaydedin. Üyelik değişikliğini ayrıca inceleyin.`
      : `"${saved.sectionLabel}" bölümündeki üyelik değişikliğini önce bölüm incelemesinde onaylayıp kaydedin. Ardından önizlemeyi yenileyin.`;
  });
}

/**
 * Evaluates whether staging a candidate plan preserves section constraints and reports
 * existing IDML story bindings that will be preserved on kept articles.
 */
export function evaluateCandidateSectionCompatibility(
  candidate: AlternativeIssuePlanProposal,
  currentItems: ReadonlyArray<IssuePlanArticleItem>,
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>,
  savedPlan: Pick<VersionedIssuePlan, 'articles' | 'sectionConstraints' | 'status'>
): CandidateSectionCompatibilityReport {
  const currentByArticleId = new Map(currentItems.map((item) => [item.articleId, item]));
  const constraintIds = new Set(sectionConstraints.map((section) => section.sectionId));

  const missingLocked = checkLockedArticles(currentItems, candidate.plan.articles);
  const unknownSections = findUnknownSections(candidate.plan.articles, constraintIds);
  const emptySections = findEmptySections(candidate.plan.articles, sectionConstraints);
  const preservedBindings = collectPreservedBindings(candidate.plan.articles, currentByArticleId);

  const issues = [
    ...missingLocked.issues,
    ...unknownSections.issues,
    ...emptySections.issues,
    ...findTransitionIssues(savedPlan, sectionConstraints, candidate.plan.articles),
  ];
  // Staging replaces only the articles. Ordinary save uses the saved status and draft constraints.
  if (
    savedPlan.status === 'approved' &&
    hasMaterialSectionChange(savedPlan, { articles: candidate.plan.articles, sectionConstraints })
  ) {
    issues.push(
      'Plan onaylı. Aktarım sonrası bölüm etiketleri, kısıtlar, makale sırası veya bölüm üyelikleri kayıtlı plandan farklı olur. Kayıtlı düzeni koruyan bir aday seçin ya da “İptal” ile geri dönün.'
    );
  }

  return {
    compatible: issues.length === 0,
    emptySectionIds: emptySections.emptySectionIds,
    emptySectionLabels: emptySections.emptySectionLabels,
    missingLockedArticleIds: missingLocked.missingLockedArticleIds,
    unknownSectionIds: unknownSections.unknownSectionIds,
    issues,
    preservedBindings,
  };
}

function hasPreviewInputDrift(input: CandidateStagingGateInput): boolean {
  const keyDrifted =
    input.previewInputKey !== null && input.previewInputKey !== input.currentInputKey;
  const digestDrifted =
    input.expectedInputDigest !== undefined &&
    input.previewInputDigest !== undefined &&
    input.expectedInputDigest !== input.previewInputDigest;
  return keyDrifted || digestDrifted;
}

/**
 * Evaluates all freshness, drift, section-compatibility, and heuristic-acknowledgment gates
 * before allowing a candidate plan to be staged into local draft items.
 */
export function evaluateCandidateStagingGate(
  input: CandidateStagingGateInput
): CandidateStagingGateResult {
  const blockingReasons: string[] = [];

  const isStalePlanVersion =
    input.currentPlanVersion !== null &&
    input.previewPlanVersion !== input.currentPlanVersion;
  if (isStalePlanVersion) {
    const previewLabel = input.previewPlanVersion !== null ? `v${input.previewPlanVersion}` : 'yok';
    blockingReasons.push(
      `Plan sürümü değişmiş (önizleme: ${previewLabel}, aktif plan: v${input.currentPlanVersion}). Güncel planı yükleyin veya önizlemeyi yeniden çalıştırın.`
    );
  }

  if (input.externalPlanChanged) {
    blockingReasons.push(
      'Sayı planı başka bir oturum veya işlem tarafından güncellendi. Güncel planı yükleyip önizlemeyi yeniden çalıştırın.'
    );
  }

  const hasDraftInputDrift = hasPreviewInputDrift(input);
  if (hasDraftInputDrift) {
    blockingReasons.push(
      'Önizleme hesaplandıktan sonra taslak girdileri değişti. Güncel taslakla önizlemeyi yeniden çalıştırın.'
    );
  }

  const hasSectionIncompatibility = !input.sectionCompatibility.compatible;
  if (hasSectionIncompatibility) {
    blockingReasons.push(...input.sectionCompatibility.issues);
  }

  if (!input.heuristicAcknowledged) {
    blockingReasons.push(
      'Taslağa aktarmadan önce sezgisel sayfa tahmini (heuristic-unmeasured, nativeLayoutVerified: false, humanApprovalRequired: true) onay kutusunu işaretleyin.'
    );
  }

  return {
    canStage: blockingReasons.length === 0,
    isStalePlanVersion,
    hasDraftInputDrift,
    hasSectionIncompatibility,
    blockingReasons,
  };
}

function resolveStagedBinding(
  candidateItem: IssuePlanArticleItem,
  existing: IssuePlanArticleItem | undefined
): Pick<IssuePlanArticleItem, 'targetIssueFileId' | 'targetStoryId' | 'bindingStatus'> {
  if (existing?.targetIssueFileId && existing?.targetStoryId) {
    return {
      targetIssueFileId: existing.targetIssueFileId,
      targetStoryId: existing.targetStoryId,
      bindingStatus: existing.bindingStatus,
    };
  }
  return {
    targetIssueFileId: candidateItem.targetIssueFileId ?? existing?.targetIssueFileId,
    targetStoryId: candidateItem.targetStoryId ?? existing?.targetStoryId,
    bindingStatus: candidateItem.bindingStatus,
  };
}

/**
 * Stages a candidate plan's article list into local draft items while preserving existing
 * IDML story bindings (`targetIssueFileId`, `targetStoryId`, `bindingStatus`) on kept articles,
 * including unlocked articles whose bindings are omitted by the whole-issue planner.
 */
export function stageCandidateIntoDraftItems(
  candidate: AlternativeIssuePlanProposal,
  currentItems: ReadonlyArray<IssuePlanArticleItem>
): IssuePlanArticleItem[] {
  const currentByArticleId = new Map(currentItems.map((item) => [item.articleId, item]));

  return candidate.plan.articles.map((candidateItem, index) => {
    const existing = currentByArticleId.get(candidateItem.articleId);
    const resolved = resolveStagedBinding(candidateItem, existing);
    const notes = existing?.notes ?? candidateItem.notes;

    return {
      articleId: candidateItem.articleId,
      position: index + 1,
      sectionLabel: candidateItem.sectionLabel,
      ...(candidateItem.sectionId !== undefined ? { sectionId: candidateItem.sectionId } : {}),
      archetypeCandidates: [...candidateItem.archetypeCandidates],
      estimatedPages: { ...candidateItem.estimatedPages },
      ...(resolved.targetIssueFileId !== undefined
        ? { targetIssueFileId: resolved.targetIssueFileId }
        : {}),
      ...(resolved.targetStoryId !== undefined ? { targetStoryId: resolved.targetStoryId } : {}),
      bindingStatus: resolved.bindingStatus,
      locked: candidateItem.locked,
      reviewRequired: candidateItem.reviewRequired,
      ...(notes !== undefined ? { notes } : {}),
    };
  });
}
