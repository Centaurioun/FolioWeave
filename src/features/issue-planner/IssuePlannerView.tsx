import React from 'react';
import type {
  IdmlInspectionReport,
  LayoutArchetype,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';
import { IssuePlanMetadataBar } from './IssuePlanMetadataBar.tsx';
import { IssuePlannerHeader } from './IssuePlannerHeader.tsx';
import { IssuePlanTableSection } from './IssuePlanTableSection.tsx';
import { OptimizationPreviewPanel } from './OptimizationPreviewPanel.tsx';
import { PlanFeedbackBanners } from './PlanFeedbackBanners.tsx';
import { ReviewedTransitionDialog } from './ReviewedTransitionDialog.tsx';
import { SectionConstraintsPanel } from './SectionConstraintsPanel.tsx';
import { UnscheduledArticlesPool } from './UnscheduledArticlesPool.tsx';
import { useArticlePlanMutations } from './useArticlePlanMutations.ts';
import { type SavePlanHandler, useIssuePlannerDraft } from './useIssuePlannerDraft.ts';
import { useIssuePlannerTransitions } from './useIssuePlannerTransitions.ts';
import { useSectionConstraintMutations } from './useSectionConstraintMutations.ts';

export interface IssuePlannerViewProps {
  plan: VersionedIssuePlan | null;
  articles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  onSavePlan: SavePlanHandler;
  onPreviewOptimization?: (
    payload: IssuePlanOptimizePreviewPayload
  ) => Promise<IssuePlanOptimizePreviewResponse>;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  isBusy: boolean;
  onOpenLayoutSelection?: (selection: DesignerWorkspaceSelection) => void;
}

export const IssuePlannerView: React.FC<IssuePlannerViewProps> = ({
  plan,
  articles,
  archetypes,
  idmlReports,
  onSavePlan,
  onPreviewOptimization,
  onUnsavedChangesChange,
  isBusy,
  onOpenLayoutSelection,
}) => {
  const draft = useIssuePlannerDraft({
    plan,
    articles,
    idmlReports,
    onSavePlan,
    onPreviewOptimization,
    onUnsavedChangesChange,
  });

  const sectionMutations = useSectionConstraintMutations({
    baselinePlan: draft.baselinePlan,
    baselineSectionById: draft.baselineSectionById,
    sectionConstraints: draft.sectionConstraints,
    isBusy,
    isSaving: draft.isSaving,
    setSectionConstraints: draft.setSectionConstraints,
    setSectionConstraintsTouched: draft.setSectionConstraintsTouched,
    setItems: draft.setItems,
  });

  const articleMutations = useArticlePlanMutations({
    items: draft.items,
    sectionConstraints: draft.sectionConstraints,
    archetypes,
    articleById: draft.articleById,
    setItems: draft.setItems,
    setSectionConstraintsTouched: draft.setSectionConstraintsTouched,
    updateSection: sectionMutations.updateSection,
  });

  const transitions = useIssuePlannerTransitions({
    plan,
    baselinePlan: draft.baselinePlan,
    issueTitle: draft.issueTitle,
    issueNumber: draft.issueNumber,
    targetPageBudget: draft.targetPageBudget,
    items: draft.items,
    sectionConstraints: draft.sectionConstraints,
    baselineSectionById: draft.baselineSectionById,
    articleById: draft.articleById,
    onSavePlan,
    setIsSaving: draft.setIsSaving,
    setSaveMessage: draft.setSaveMessage,
    setSaveError: draft.setSaveError,
    setOptimizationPreview: draft.setOptimizationPreview,
    syncSavedPlanState: draft.syncSavedPlanState,
  });

  const reloadCurrentPlan = () => {
    draft.resetDraftToCurrentPlan();
    transitions.closeTransitionDialog();
  };

  if (!plan) {
    return (
      <div className="p-8 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md text-sm text-[#57534E]">
        Bu proje için henüz aktif bir sayı planı bulunamadı.
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <IssuePlannerHeader
        planId={plan.planId}
        planVersion={plan.version}
        issueTitle={draft.issueTitle}
        hasPreviewHandler={Boolean(onPreviewOptimization)}
        hasUnsavedPlanChanges={draft.hasUnsavedPlanChanges}
        showJsonModal={draft.showJsonModal}
        isBusy={isBusy}
        isSaving={draft.isSaving}
        isPreviewing={draft.isPreviewing}
        externalPlanChanged={draft.externalPlanChanged}
        hasSectionValidationErrors={draft.sectionValidationErrors.length > 0}
        onPreviewOptimization={() => void draft.handlePreviewOptimization()}
        onReloadCurrentPlan={reloadCurrentPlan}
        onToggleJsonModal={() => draft.setShowJsonModal((visible) => !visible)}
        onSave={() => void draft.handleSave()}
      />

      <PlanFeedbackBanners
        saveMessage={draft.saveMessage}
        saveError={draft.saveError}
        planWarnings={draft.planWarnings}
        externalPlanChanged={draft.externalPlanChanged}
        sectionValidationErrors={draft.sectionValidationErrors}
        onReloadCurrentPlan={reloadCurrentPlan}
      />

      <OptimizationPreviewPanel
        previewError={draft.previewError}
        optimizationPreview={draft.optimizationPreview}
        articleById={draft.articleById}
        onClose={() => {
          draft.setOptimizationPreview(null);
          draft.setPreviewError(null);
        }}
      />

      <SectionConstraintsPanel
        sectionConstraints={draft.sectionConstraints}
        baselineSectionById={draft.baselineSectionById}
        targetPageBudget={draft.targetPageBudget}
        isBusy={isBusy}
        isSaving={draft.isSaving}
        externalPlanChanged={draft.externalPlanChanged}
        onAddSection={sectionMutations.handleAddSection}
        onUpdateSection={sectionMutations.updateSection}
        onSectionLabelChange={sectionMutations.handleSectionPanelLabelChange}
        onUpdateOptionalSectionNumber={sectionMutations.updateOptionalSectionNumber}
        onRemoveDraftSection={sectionMutations.handleRemoveDraftSection}
        onOpenRemovePersistedSectionDialog={transitions.openRemovePersistedSectionDialog}
      />

      <IssuePlanMetadataBar
        plan={plan}
        issueTitle={draft.issueTitle}
        issueNumber={draft.issueNumber}
        targetPageBudget={draft.targetPageBudget}
        items={draft.items}
        totalEstimatedPages={draft.totalEstimatedPages}
        showJsonModal={draft.showJsonModal}
        onIssueTitleChange={draft.setIssueTitle}
        onIssueNumberChange={draft.setIssueNumber}
        onTargetPageBudgetChange={draft.setTargetPageBudget}
      />

      <IssuePlanTableSection
        items={draft.items}
        articleById={draft.articleById}
        archetypes={archetypes}
        idmlReports={idmlReports}
        idmlReportList={draft.idmlReportList}
        sectionConstraints={draft.sectionConstraints}
        baselineSectionById={draft.baselineSectionById}
        baselineArticleSectionIdById={draft.baselineArticleSectionIdById}
        hasUnsavedPlanChanges={draft.hasUnsavedPlanChanges}
        isBusy={isBusy}
        isSaving={draft.isSaving}
        externalPlanChanged={draft.externalPlanChanged}
        onSectionLabelChange={articleMutations.handleArticleSectionLabelChange}
        onSectionChange={articleMutations.handleArticleSectionChange}
        onOpenReassignMembershipDialog={transitions.openReassignMembershipDialog}
        onArchetypeChange={articleMutations.handleArchetypeChange}
        onStoryBindingChange={articleMutations.handleStoryBindingChange}
        onBindingConfirmedChange={articleMutations.handleBindingConfirmedChange}
        onMoveItem={articleMutations.handleMoveItem}
        onToggleLock={articleMutations.handleToggleLock}
        onRemoveItem={articleMutations.handleRemoveItem}
        onOpenLayoutSelection={onOpenLayoutSelection}
      />

      <UnscheduledArticlesPool
        unscheduledArticles={draft.unscheduledArticles}
        onAddArticleToPlan={articleMutations.handleAddArticleToPlan}
      />

      <ReviewedTransitionDialog
        pendingTransition={transitions.pendingTransition}
        pendingTransitionSummary={transitions.pendingTransitionSummary}
        planVersion={plan.version}
        items={draft.items}
        sectionConstraints={draft.sectionConstraints}
        baselineSectionById={draft.baselineSectionById}
        transitionReason={transitions.transitionReason}
        transitionConfirmed={transitions.transitionConfirmed}
        transitionDialogError={transitions.transitionDialogError}
        isSaving={draft.isSaving}
        onTargetSectionChange={transitions.setTargetSectionId}
        onReasonChange={transitions.setTransitionReason}
        onConfirmedChange={transitions.setTransitionConfirmed}
        onClose={transitions.closeTransitionDialog}
        onConfirm={() => void transitions.handleConfirmReviewedTransition()}
      />
    </div>
  );
};
