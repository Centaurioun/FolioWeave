import React, { useEffect, useMemo, type Dispatch, type SetStateAction } from 'react';
import type {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  LayoutArchetype,
  PersistedAIProposalAuditRecord,
  ReviewedSectionTransition,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';
import type { StagedAIProposalForPlanner } from '../hooks/useAIProposalWorkbench.ts';

export type PendingReviewedTransition =
  | {
      kind: 'remove-section';
      sectionId: string;
      targetSectionId: string;
    }
  | {
      kind: 'reassign-membership';
      articleId: string;
      targetSectionId: string;
    };

export interface IssuePlannerViewProps {
  plan: VersionedIssuePlan | null;
  articles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  aiProposalAuditLog?: PersistedAIProposalAuditRecord[];
  stagedAIProposal?: StagedAIProposalForPlanner | null;
  onConsumeStagedAIProposal?: () => void;
  onSavePlan: (
    planId: string,
    payload: {
      expectedVersion: number;
      issueTitle: string;
      issueNumber: string;
      targetPageBudget: number;
      status: VersionedIssuePlan['status'];
      articles: IssuePlanArticleItem[];
      sectionConstraints?: IssueSectionConstraint[];
      reviewedTransition?: ReviewedSectionTransition;
    }
  ) => Promise<{
    warnings: string[];
    plan?: VersionedIssuePlan;
    transitionRecord?: IssuePlanTransitionAuditRecord;
  }>;
  onPreviewOptimization?: (
    payload: IssuePlanOptimizePreviewPayload
  ) => Promise<IssuePlanOptimizePreviewResponse>;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  isBusy: boolean;
  onOpenLayoutSelection?: (selection: DesignerWorkspaceSelection) => void;
}

export function useIssuePlannerAIProposalHandoff(params: {
  aiProposalAuditLog: PersistedAIProposalAuditRecord[];
  stagedAIProposal: StagedAIProposalForPlanner | null;
  plan?: VersionedIssuePlan | null;
  articleById: Map<string, StructuredArticle>;
  archetypes: LayoutArchetype[];
  estimateHeuristicPageRange: (
    article: StructuredArticle,
    archetype?: LayoutArchetype,
  ) => IssuePlanArticleItem['estimatedPages'];
  setItems: Dispatch<SetStateAction<IssuePlanArticleItem[]>>;
  setSaveMessage: Dispatch<SetStateAction<string | null>>;
  onConsumeStagedAIProposal?: () => void;
}) {
  const {
    aiProposalAuditLog,
    stagedAIProposal,
    plan,
    articleById,
    archetypes,
    estimateHeuristicPageRange,
    setItems,
    setSaveMessage,
    onConsumeStagedAIProposal,
  } = params;

  const latestAIProposalByArticleId = useMemo(() => {
    const map = new Map<string, PersistedAIProposalAuditRecord>();
    for (const record of aiProposalAuditLog) {
      if (!map.has(record.articleId)) {
        map.set(record.articleId, record);
      }
    }
    return map;
  }, [aiProposalAuditLog]);

  useEffect(() => {
    if (!stagedAIProposal || !plan) return;
    const art = articleById.get(stagedAIProposal.articleId);
    const arch = archetypes.find((a) => a.archetypeId === stagedAIProposal.archetypeId);
    setItems((prev) => {
      const existingIndex = prev.findIndex((item) => item.articleId === stagedAIProposal.articleId);
      if (existingIndex >= 0) {
        const updatedEstimate = art && arch ? estimateHeuristicPageRange(art, arch) : prev[existingIndex].estimatedPages;
        return prev.map((item, idx) =>
          idx === existingIndex
            ? {
                ...item,
                archetypeCandidates: [stagedAIProposal.archetypeId],
                estimatedPages: updatedEstimate,
              }
            : item
        );
      }
      if (!art) return prev;
      const estimate = estimateHeuristicPageRange(art, arch);
      return [
        ...prev,
        {
          articleId: art.articleId,
          position: prev.length + 1,
          sectionLabel:
            art.editorialType === 'interview'
              ? 'Söyleşi'
              : art.editorialType === 'dossier'
              ? 'Dosya'
              : 'Deneme & İnceleme',
          archetypeCandidates: [stagedAIProposal.archetypeId],
          estimatedPages: estimate,
          targetIssueFileId: null,
          targetStoryId: null,
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ];
    });
    setSaveMessage(
      `Kabul edilen AI önerisi (${stagedAIProposal.archetypeId}) sayı planı taslağına aktarıldı. Kalıcı kayıt için "Sayı Planını Kaydet" düğmesine basın (expectedVersion: v${plan.version}).`
    );
    onConsumeStagedAIProposal?.();
  }, [stagedAIProposal, plan, articleById, archetypes, estimateHeuristicPageRange, setItems, setSaveMessage, onConsumeStagedAIProposal]);

  return latestAIProposalByArticleId;
}

export const IssuePlannerAIStatusBadge: React.FC<{
  record?: PersistedAIProposalAuditRecord;
  article?: StructuredArticle;
}> = ({ record, article }) => {
  if (!record) return null;
  const stale = Boolean(article && record.sourceDigest !== article.sourceSha256);
  const statusLabel = stale
    ? 'AI Eski Sürüm'
    : record.decisionStatus === 'accepted'
    ? 'AI Kabul Edildi'
    : record.decisionStatus === 'dismissed'
    ? 'AI Reddedildi'
    : 'AI Onay Bekliyor';
  const targetId = record.appliedArchetypeId ?? record.proposal.recommendedArchetypeIds[0];
  return (
    <div className="mt-1 text-[11px] font-mono text-[#57534E]">
      {statusLabel} · {targetId}
      {stale ? ' · SHA-256 değişti' : ''}
    </div>
  );
};
