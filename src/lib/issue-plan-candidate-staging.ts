import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  IssueSectionConstraint,
} from '../../packages/contracts/src/index.ts';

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

/**
 * Evaluates whether staging a candidate plan preserves section constraints and reports
 * existing IDML story bindings that will be preserved on kept articles.
 */
export function evaluateCandidateSectionCompatibility(
  candidate: AlternativeIssuePlanProposal,
  currentItems: ReadonlyArray<IssuePlanArticleItem>,
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>
): CandidateSectionCompatibilityReport {
  const currentByArticleId = new Map(currentItems.map((item) => [item.articleId, item]));
  const keptArticleIds = new Set(candidate.plan.articles.map((item) => item.articleId));
  const constraintIds = new Set(sectionConstraints.map((section) => section.sectionId));

  const emptySectionIds: string[] = [];
  const emptySectionLabels: string[] = [];
  const missingLockedArticleIds: string[] = [];
  const unknownSectionIds: string[] = [];
  const issues: string[] = [];

  for (const currentItem of currentItems) {
    if (currentItem.locked && !keptArticleIds.has(currentItem.articleId)) {
      missingLockedArticleIds.push(currentItem.articleId);
      issues.push(
        `Kilitli makale "${currentItem.articleId}" seçili aday planda eksik; kilitli makaleler ertelenemez.`
      );
    }
  }

  for (const candidateItem of candidate.plan.articles) {
    if (candidateItem.sectionId && !constraintIds.has(candidateItem.sectionId)) {
      if (!unknownSectionIds.includes(candidateItem.sectionId)) {
        unknownSectionIds.push(candidateItem.sectionId);
      }
      issues.push(
        `Aday plandaki "${candidateItem.articleId}" makalesi mevcut kısıtlarda bulunmayan "${candidateItem.sectionId}" bölümüne referans veriyor.`
      );
    }
  }

  for (const section of sectionConstraints) {
    const hasKeptMember = candidate.plan.articles.some((item) => item.sectionId === section.sectionId);
    if (!hasKeptMember) {
      emptySectionIds.push(section.sectionId);
      emptySectionLabels.push(section.sectionLabel);
      issues.push(
        `"${section.sectionLabel}" (${section.sectionId}) bölümü bu aday aktarılırsa üyesiz kalır; en az bir makale korunmalıdır.`
      );
    }
  }

  const preservedBindings: PreservedBindingSummary[] = [];
  for (const candidateItem of candidate.plan.articles) {
    const existing = currentByArticleId.get(candidateItem.articleId);
    const targetIssueFileId = existing?.targetIssueFileId ?? candidateItem.targetIssueFileId ?? null;
    const targetStoryId = existing?.targetStoryId ?? candidateItem.targetStoryId ?? null;
    if (targetIssueFileId && targetStoryId) {
      preservedBindings.push({
        articleId: candidateItem.articleId,
        targetIssueFileId,
        targetStoryId,
        bindingStatus: existing?.targetStoryId ? existing.bindingStatus : candidateItem.bindingStatus,
        locked: candidateItem.locked,
      });
    }
  }

  return {
    compatible: issues.length === 0,
    emptySectionIds,
    emptySectionLabels,
    missingLockedArticleIds,
    unknownSectionIds,
    issues,
    preservedBindings,
  };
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
    blockingReasons.push(
      `Plan sürümü değişmiş (önizleme: ${input.previewPlanVersion !== null ? `v${input.previewPlanVersion}` : 'yok'}, aktif plan: v${input.currentPlanVersion}). Güncel planı yükleyin veya önizlemeyi yeniden çalıştırın.`
    );
  }

  if (input.externalPlanChanged) {
    blockingReasons.push(
      'Sayı planı başka bir oturum veya işlem tarafından güncellendi. Güncel planı yükleyip önizlemeyi yeniden çalıştırın.'
    );
  }

  const keyDrifted =
    input.previewInputKey !== null && input.previewInputKey !== input.currentInputKey;
  const digestDrifted =
    input.expectedInputDigest !== undefined &&
    input.previewInputDigest !== undefined &&
    input.expectedInputDigest !== input.previewInputDigest;
  const hasDraftInputDrift = keyDrifted || digestDrifted;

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
    const hasExistingBinding = Boolean(existing?.targetIssueFileId && existing?.targetStoryId);

    const targetIssueFileId = hasExistingBinding
      ? existing!.targetIssueFileId
      : candidateItem.targetIssueFileId !== undefined
      ? candidateItem.targetIssueFileId
      : existing?.targetIssueFileId;

    const targetStoryId = hasExistingBinding
      ? existing!.targetStoryId
      : candidateItem.targetStoryId !== undefined
      ? candidateItem.targetStoryId
      : existing?.targetStoryId;

    const bindingStatus = hasExistingBinding
      ? existing!.bindingStatus
      : candidateItem.bindingStatus;

    const staged: IssuePlanArticleItem = {
      articleId: candidateItem.articleId,
      position: index + 1,
      sectionLabel: candidateItem.sectionLabel,
      ...(candidateItem.sectionId !== undefined ? { sectionId: candidateItem.sectionId } : {}),
      archetypeCandidates: [...candidateItem.archetypeCandidates],
      estimatedPages: { ...candidateItem.estimatedPages },
      ...(targetIssueFileId !== undefined ? { targetIssueFileId } : {}),
      ...(targetStoryId !== undefined ? { targetStoryId } : {}),
      bindingStatus,
      locked: candidateItem.locked,
      reviewRequired: candidateItem.reviewRequired,
      ...(candidateItem.notes !== undefined ? { notes: candidateItem.notes } : {}),
    };

    return staged;
  });
}
