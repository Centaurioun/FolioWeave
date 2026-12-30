import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  IssueSectionConstraint,
} from '../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from './api.ts';

export interface OptimizationDraftFingerprintInput {
  items: readonly IssuePlanArticleItem[];
  targetPageBudget: number;
  sectionConstraints: readonly IssueSectionConstraint[];
}

export interface StagedCandidateNotice {
  candidateId: string;
  label: string;
  strategy: AlternativeIssuePlanProposal['strategy'];
  deferredArticleIds: string[];
}

/**
 * Computes a deterministic lightweight fingerprint of the draft inputs that
 * affect whole-issue optimization previews (`items`, `targetPageBudget`, and
 * `sectionConstraints`). Used to detect when a dry-run preview becomes stale.
 */
export function computeOptimizationDraftFingerprint(
  input: OptimizationDraftFingerprintInput
): string {
  return JSON.stringify({
    targetPageBudget: input.targetPageBudget,
    items: input.items,
    sectionConstraints: input.sectionConstraints,
  });
}

/**
 * Resolves the active candidate proposal from an optimize-preview response.
 * Defaults to the first candidate (`primary-balanced`) and returns `null` when
 * `candidatePlans` is empty so the UI can fall back to top-level `placements`
 * and `sections`.
 */
export function resolveSelectedCandidate(
  preview: Pick<IssuePlanOptimizePreviewResponse, 'candidatePlans'>,
  selectedCandidateId: string | null
): AlternativeIssuePlanProposal | null {
  if (preview.candidatePlans.length === 0) {
    return null;
  }
  if (selectedCandidateId) {
    const matched = preview.candidatePlans.find(
      (candidate) => candidate.candidateId === selectedCandidateId
    );
    if (matched) {
      return matched;
    }
  }
  return preview.candidatePlans[0];
}

/**
 * Maps a candidate proposal's `plan.articles` onto local draft `items` state
 * while preserving unlocked IDML story bindings (`targetIssueFileId`,
 * `targetStoryId`), `bindingStatus`, `notes`, and `sectionId` from the current
 * draft by `articleId`.
 *
 * Optimizer proposals omit unlocked story bindings and overwrite planner notes;
 * this helper ensures staging never silently clears existing draft bindings or
 * section memberships on kept articles.
 */
export function stageCandidatePlanArticles(
  candidateArticles: readonly IssuePlanArticleItem[],
  currentItems: readonly IssuePlanArticleItem[]
): IssuePlanArticleItem[] {
  const currentByArticleId = new Map<string, IssuePlanArticleItem>();
  for (const item of currentItems) {
    currentByArticleId.set(item.articleId, item);
  }

  return candidateArticles.map((candidateArticle, index) => {
    const existing = currentByArticleId.get(candidateArticle.articleId);

    const targetIssueFileId =
      candidateArticle.targetIssueFileId !== undefined && candidateArticle.targetIssueFileId !== null
        ? candidateArticle.targetIssueFileId
        : existing?.targetIssueFileId !== undefined
          ? existing.targetIssueFileId
          : candidateArticle.targetIssueFileId;

    const targetStoryId =
      candidateArticle.targetStoryId !== undefined && candidateArticle.targetStoryId !== null
        ? candidateArticle.targetStoryId
        : existing?.targetStoryId !== undefined
          ? existing.targetStoryId
          : candidateArticle.targetStoryId;

    const bindingStatus = existing ? existing.bindingStatus : candidateArticle.bindingStatus;
    const notes = existing?.notes !== undefined ? existing.notes : candidateArticle.notes;
    const sectionId = candidateArticle.sectionId ?? existing?.sectionId;

    const stagedItem: IssuePlanArticleItem = {
      articleId: candidateArticle.articleId,
      position: index + 1,
      sectionLabel: candidateArticle.sectionLabel,
      ...(sectionId !== undefined ? { sectionId } : {}),
      archetypeCandidates: [...candidateArticle.archetypeCandidates],
      estimatedPages: { ...candidateArticle.estimatedPages },
      ...(targetIssueFileId !== undefined ? { targetIssueFileId } : {}),
      ...(targetStoryId !== undefined ? { targetStoryId } : {}),
      bindingStatus,
      locked: candidateArticle.locked,
      reviewRequired: candidateArticle.reviewRequired,
      ...(notes !== undefined ? { notes } : {}),
    };

    return stagedItem;
  });
}
