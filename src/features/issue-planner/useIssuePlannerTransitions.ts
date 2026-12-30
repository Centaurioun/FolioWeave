import { useState } from 'react';
import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  buildReviewedTransitionPayload,
  findInitialReassignTargetSectionId,
  resolveSavedPlanFallback,
  validateReviewedTransitionInput,
} from './issuePlannerActions.ts';
import {
  computePendingTransitionPreview,
  type PendingReviewedTransition,
} from './issuePlannerModel.ts';
import type { SavePlanHandler } from './useIssuePlannerDraft.ts';

interface UseIssuePlannerTransitionsOptions {
  plan: VersionedIssuePlan | null;
  baselinePlan: VersionedIssuePlan | null;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  items: IssuePlanArticleItem[];
  sectionConstraints: IssueSectionConstraint[];
  baselineSectionById: ReadonlyMap<string, IssueSectionConstraint>;
  articleById: ReadonlyMap<string, StructuredArticle>;
  onSavePlan: SavePlanHandler;
  setIsSaving: (value: boolean) => void;
  setSaveMessage: (value: string | null) => void;
  setSaveError: (value: string | null) => void;
  setOptimizationPreview: (value: null) => void;
  syncSavedPlanState: (savedPlan: VersionedIssuePlan, warnings: string[]) => void;
}

export function useIssuePlannerTransitions(options: UseIssuePlannerTransitionsOptions) {
  const {
    plan,
    baselinePlan,
    issueTitle,
    issueNumber,
    targetPageBudget,
    items,
    sectionConstraints,
    baselineSectionById,
    articleById,
    onSavePlan,
    setIsSaving,
    setSaveMessage,
    setSaveError,
    setOptimizationPreview,
    syncSavedPlanState,
  } = options;

  const [pendingTransition, setPendingTransition] = useState<PendingReviewedTransition | null>(
    null
  );
  const [transitionReason, setTransitionReason] = useState('');
  const [transitionConfirmed, setTransitionConfirmed] = useState(false);
  const [transitionDialogError, setTransitionDialogError] = useState<string | null>(null);

  const resetDialogFields = () => {
    setTransitionReason('');
    setTransitionConfirmed(false);
    setTransitionDialogError(null);
  };

  const openRemovePersistedSectionDialog = (sectionId: string) => {
    setPendingTransition({ kind: 'remove-section', sectionId, targetSectionId: '' });
    resetDialogFields();
  };

  const openReassignMembershipDialog = (articleId: string) => {
    const targetSectionId = findInitialReassignTargetSectionId(
      items,
      sectionConstraints,
      baselineSectionById,
      articleId
    );
    setPendingTransition({ kind: 'reassign-membership', articleId, targetSectionId });
    resetDialogFields();
  };

  const closeTransitionDialog = () => {
    setPendingTransition(null);
    resetDialogFields();
  };

  const setTargetSectionId = (targetSectionId: string) => {
    setPendingTransition((previous) => (previous ? { ...previous, targetSectionId } : null));
  };

  const pendingTransitionSummary = computePendingTransitionPreview(
    pendingTransition,
    baselinePlan,
    sectionConstraints,
    items,
    articleById
  );

  const handleConfirmReviewedTransition = async () => {
    if (!plan || !pendingTransition) return;
    if (!pendingTransitionSummary) return;

    const trimmedReason = transitionReason.trim();
    const validationError = validateReviewedTransitionInput({
      trimmedReason,
      transitionConfirmed,
      summary: pendingTransitionSummary,
    });
    if (validationError) {
      setTransitionDialogError(validationError);
      return;
    }

    setTransitionDialogError(null);
    setSaveMessage(null);
    setSaveError(null);
    setIsSaving(true);
    try {
      const payload = buildReviewedTransitionPayload(
        plan,
        pendingTransition,
        pendingTransitionSummary,
        { issueTitle, issueNumber, targetPageBudget, trimmedReason }
      );
      const res = await onSavePlan(plan.planId, payload);
      const savedPlan = resolveSavedPlanFallback(plan, payload, res.plan);
      syncSavedPlanState(savedPlan, res.warnings);
      setOptimizationPreview(null);
      closeTransitionDialog();
      const recordSuffix = res.transitionRecord ? ` · kayıt: ${res.transitionRecord.transitionId}` : '';
      setSaveMessage(`İncelemeli bölüm geçişi kaydedildi (v${savedPlan.version}${recordSuffix}).`);
    } catch (err) {
      setTransitionDialogError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  };

  return {
    pendingTransition,
    pendingTransitionSummary,
    transitionReason,
    setTransitionReason,
    transitionConfirmed,
    setTransitionConfirmed,
    transitionDialogError,
    openRemovePersistedSectionDialog,
    openReassignMembershipDialog,
    closeTransitionDialog,
    setTargetSectionId,
    handleConfirmReviewedTransition,
  };
}
