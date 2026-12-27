import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type {
  IssuePlanArticleItem,
  LayoutArchetype,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  estimateHeuristicPageRange,
  UNASSIGNED_ARCHETYPE_ID,
} from '../../packages/issue-planner/src/index.ts';

export interface PendingAIProposalDraft {
  articleId: string;
  archetypeId: string;
}

export function applyStagedArchetypeDrafts(
  currentItems: IssuePlanArticleItem[],
  drafts: ReadonlyArray<PendingAIProposalDraft>,
  articles: ReadonlyArray<StructuredArticle>,
  archetypes: ReadonlyArray<LayoutArchetype>,
): { items: IssuePlanArticleItem[]; notices: string[] } {
  const nextItems = currentItems.map((item) => ({ ...item }));
  const notices: string[] = [];

  for (const draft of drafts) {
    const article = articles.find((candidate) => candidate.articleId === draft.articleId);
    const archetype = archetypes.find((candidate) => candidate.archetypeId === draft.archetypeId);
    const existingIndex = nextItems.findIndex((item) => item.articleId === draft.articleId);

    if (existingIndex >= 0) {
      const existing = nextItems[existingIndex]!;
      if (existing.locked) {
        notices.push(
          `${article?.title ?? draft.articleId}: kilitli olduğu için önerilen arketip (${draft.archetypeId}) otomatik uygulanmadı; önce kilidi açın.`
        );
        continue;
      }
      const updatedEstimate =
        article && archetype
          ? estimateHeuristicPageRange(article, archetype)
          : existing.estimatedPages;
      nextItems[existingIndex] = {
        ...existing,
        archetypeCandidates: [draft.archetypeId],
        estimatedPages: updatedEstimate,
      };
      notices.push(
        `${article?.title ?? draft.articleId} için önerilen arketip (${draft.archetypeId}) taslağa uygulandı (kaydedilmedi).`
      );
      continue;
    }

    if (!article) continue;
    const estimate = estimateHeuristicPageRange(article, archetype);
    nextItems.push({
      articleId: article.articleId,
      position: nextItems.length + 1,
      sectionLabel:
        article.editorialType === 'interview'
          ? 'Söyleşi'
          : article.editorialType === 'dossier'
          ? 'Dosya'
          : 'Deneme & İnceleme',
      archetypeCandidates: [draft.archetypeId || UNASSIGNED_ARCHETYPE_ID],
      estimatedPages: estimate,
      targetIssueFileId: null,
      targetStoryId: null,
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    });
    notices.push(
      `${article.title} önerilen arketip (${draft.archetypeId}) ile Sayı Planlayıcı taslağına eklendi (kaydedilmedi).`
    );
  }

  return { items: nextItems, notices };
}

export function useApplyPendingAIProposalDrafts(params: {
  plan?: VersionedIssuePlan | null;
  pendingAIProposalDrafts?: PendingAIProposalDraft[];
  articles: ReadonlyArray<StructuredArticle>;
  archetypes: ReadonlyArray<LayoutArchetype>;
  setItems: Dispatch<SetStateAction<IssuePlanArticleItem[]>>;
  setSaveMessage: Dispatch<SetStateAction<string | null>>;
  onConsumePendingAIProposalDrafts?: () => void;
}) {
  const {
    plan,
    pendingAIProposalDrafts,
    articles,
    archetypes,
    setItems,
    setSaveMessage,
    onConsumePendingAIProposalDrafts,
  } = params;

  useEffect(() => {
    if (!plan || !pendingAIProposalDrafts || pendingAIProposalDrafts.length === 0) return;
    setItems((currentItems) => {
      const { items: nextItems, notices } = applyStagedArchetypeDrafts(
        currentItems,
        pendingAIProposalDrafts,
        articles,
        archetypes,
      );
      if (notices.length > 0) {
        setSaveMessage(notices.join(' '));
      }
      return nextItems;
    });
    onConsumePendingAIProposalDrafts?.();
  }, [plan, pendingAIProposalDrafts, articles, archetypes, setItems, setSaveMessage, onConsumePendingAIProposalDrafts]);
}
