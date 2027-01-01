import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import {
  AlternativeIssuePlanProposal,
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  LayoutArchetype,
  ReviewedSectionTransition,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { estimateHeuristicPageRange } from '../../packages/issue-planner/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';
import {
  OptimizationPreviewPanel,
  type StagedPreviewInfo,
} from './OptimizationPreviewPanel.tsx';
import {
  StoryFlowContinuationBanner,
  type StoryFlowContinuationHandoffContext,
} from './StoryFlowContinuationBanner.tsx';
import {
  applyArticleSectionChange,
  applyOptionalSectionNumber,
  buildReviewedTransitionPayload,
  buildSavePlanPayload,
  computeHasUnsavedPlanChanges,
  createArticlePlanItem,
  reorderArticleItems,
} from './r28/issuePlannerActions.ts';
import {
  computePendingTransitionPreview,
  OptionalSectionNumberField,
  PendingReviewedTransition,
  validateSectionConstraints,
} from './r28/issuePlannerModel.ts';
import { IssuePlanArticleRow } from './r28/IssuePlanArticleRow.tsx';
import { PlanFeedbackBanners } from './r28/PlanFeedbackBanners.tsx';
import { ReviewedTransitionDialog } from './r28/ReviewedTransitionDialog.tsx';
import { SectionConstraintsPanel } from './r28/SectionConstraintsPanel.tsx';
import { UnscheduledArticlesPool } from './r28/UnscheduledArticlesPool.tsx';
import { IssuePlanCreatePanel, type CreateIssuePlanInput } from './IssuePlanCreatePanel.tsx';
import { IssuePlannerActionBar } from './IssuePlannerActionBar.tsx';
import { IssuePlanTransitionAuditPanel } from './IssuePlanTransitionAuditPanel.tsx';

interface PreStageSnapshot {
  items: IssuePlanArticleItem[];
  stagedInfo: StagedPreviewInfo;
}

function cloneArticleItems(items: readonly IssuePlanArticleItem[]): IssuePlanArticleItem[] {
  return items.map((item) => ({
    ...item,
    archetypeCandidates: [...item.archetypeCandidates],
    estimatedPages: { ...item.estimatedPages },
  }));
}

function buildPreviewInputFingerprint(
  planVersion: number | undefined,
  targetPageBudget: number,
  draftItems: readonly IssuePlanArticleItem[],
  draftSections: readonly IssueSectionConstraint[]
): string {
  return JSON.stringify({
    planVersion: planVersion ?? null,
    targetPageBudget,
    articles: draftItems,
    sectionConstraints: draftSections,
  });
}

interface IssuePlannerViewProps {
  plan: VersionedIssuePlan | null;
  issuePlans?: readonly VersionedIssuePlan[];
  isSampleProject?: boolean;
  articles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  onSelectIssuePlan?: (planId: string) => boolean;
  onCreateIssuePlan?: (
    payload: CreateIssuePlanInput
  ) => Promise<{ plan: VersionedIssuePlan; warnings: string[] } | null>;
  onLoadTransitions?: (planId: string) => Promise<IssuePlanTransitionAuditRecord[] | null>;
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
  continuationHandoff?: StoryFlowContinuationHandoffContext | null;
  onDismissContinuationHandoff?: () => void;
}

export const IssuePlannerView: React.FC<IssuePlannerViewProps> = ({
  plan,
  issuePlans = [],
  isSampleProject = false,
  articles,
  archetypes,
  idmlReports,
  onSelectIssuePlan: _onSelectIssuePlan,
  onCreateIssuePlan,
  onLoadTransitions,
  onSavePlan,
  onPreviewOptimization,
  onUnsavedChangesChange,
  isBusy,
  onOpenLayoutSelection,
  continuationHandoff,
  onDismissContinuationHandoff,
}) => {
  const [issueTitle, setIssueTitle] = useState(plan?.issueTitle ?? '');
  const [issueNumber, setIssueNumber] = useState(plan?.issueNumber ?? '1');
  const [targetPageBudget, setTargetPageBudget] = useState(plan?.targetPageBudget ?? 64);
  const [items, setItems] = useState<IssuePlanArticleItem[]>(plan?.articles ?? []);
  const [sectionConstraints, setSectionConstraints] = useState<IssueSectionConstraint[]>(
    plan?.sectionConstraints ?? []
  );
  const [sectionConstraintsTouched, setSectionConstraintsTouched] = useState(false);
  const [showCreateIssuePanel, setShowCreateIssuePanel] = useState(false);
  const [showJsonModal, setShowJsonModal] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [planWarnings, setPlanWarnings] = useState<string[]>([]);
  const [externalPlanChanged, setExternalPlanChanged] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [optimizationPreview, setOptimizationPreview] =
    useState<IssuePlanOptimizePreviewResponse | null>(null);
  const [previewInputFingerprint, setPreviewInputFingerprint] = useState<string | null>(null);
  const [preStageSnapshot, setPreStageSnapshot] = useState<PreStageSnapshot | null>(null);
  const [pendingTransition, setPendingTransition] = useState<PendingReviewedTransition | null>(
    null
  );
  const [transitionReason, setTransitionReason] = useState('');
  const [transitionConfirmed, setTransitionConfirmed] = useState(false);
  const [transitionDialogError, setTransitionDialogError] = useState<string | null>(null);
  const baselineRef = useRef<VersionedIssuePlan | null>(plan);

  const hasUnsavedPlanChanges = computeHasUnsavedPlanChanges(baselineRef.current, {
    issueTitle,
    issueNumber,
    targetPageBudget,
    items,
    sectionConstraints,
    sectionConstraintsTouched,
  });

  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedPlanChanges);
  }, [hasUnsavedPlanChanges, onUnsavedChangesChange]);

  useEffect(() => {
    if (!plan || isSaving) return;
    const baseline = baselineRef.current;
    if (baseline?.planId === plan.planId && baseline.version === plan.version) return;
    if (baseline?.planId === plan.planId && hasUnsavedPlanChanges) {
      setExternalPlanChanged(true);
      return;
    }
    setIssueTitle(plan.issueTitle);
    setIssueNumber(plan.issueNumber);
    setTargetPageBudget(plan.targetPageBudget);
    setItems(plan.articles);
    setSectionConstraints(plan.sectionConstraints ?? []);
    setSectionConstraintsTouched(false);
    baselineRef.current = plan;
    setExternalPlanChanged(false);
    setSaveError(null);
    setOptimizationPreview(null);
    setPreviewInputFingerprint(null);
    setPreStageSnapshot(null);
  }, [plan, isSaving, hasUnsavedPlanChanges]);

  const articleById = useMemo(() => {
    const map = new Map<string, StructuredArticle>();
    for (const a of articles) map.set(a.articleId, a);
    return map;
  }, [articles]);

  const unscheduledArticles = useMemo(() => {
    const scheduledSet = new Set(items.map((i) => i.articleId));
    return articles.filter((a) => !scheduledSet.has(a.articleId));
  }, [articles, items]);

  const totalEstimatedPages = useMemo(() => {
    const min = items.reduce((s, i) => s + i.estimatedPages.min, 0);
    const max = items.reduce((s, i) => s + i.estimatedPages.max, 0);
    return { min, max };
  }, [items]);

  const idmlReportList = useMemo(() => Object.values(idmlReports), [idmlReports]);

  const sectionValidationErrors = useMemo(
    () => validateSectionConstraints(sectionConstraints, items, targetPageBudget),
    [sectionConstraints, items, targetPageBudget]
  );

  const baselinePlan = baselineRef.current ?? plan;
  const baselineSectionById = new Map<string, IssueSectionConstraint>(
    (baselinePlan?.sectionConstraints ?? []).map((section) => [section.sectionId, section])
  );
  const baselineArticleSectionIdById = new Map<string, string | undefined>(
    (baselinePlan?.articles ?? []).map((article) => [article.articleId, article.sectionId])
  );

  const syncSavedPlanState = (savedPlan: VersionedIssuePlan, warnings: string[]) => {
    baselineRef.current = savedPlan;
    setIssueTitle(savedPlan.issueTitle);
    setIssueNumber(savedPlan.issueNumber);
    setTargetPageBudget(savedPlan.targetPageBudget);
    setItems(savedPlan.articles);
    setSectionConstraints(savedPlan.sectionConstraints ?? []);
    setSectionConstraintsTouched(false);
    setExternalPlanChanged(false);
    setPlanWarnings(warnings);
  };

  const handleAddSection = () => {
    const sectionId = `section-${globalThis.crypto.randomUUID()}`;
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) => [
      ...previous,
      {
        sectionId,
        sectionLabel: 'Yeni bölüm',
        orderIndex: previous.length,
        locked: false,
        startPageParity: 'any',
      },
    ]);
  };

  const handleRemoveDraftSection = (sectionId: string) => {
    if (baselineSectionById.has(sectionId)) return;
    setSectionConstraints((previous) => {
      const next = previous.filter((section) => section.sectionId !== sectionId);
      if (next.length === 0 && baselinePlan?.sectionConstraints === undefined) {
        setSectionConstraintsTouched(false);
      }
      return next;
    });
    setItems((previous) =>
      previous.map((item) => {
        if (item.sectionId !== sectionId) return item;
        const { sectionId: _removed, ...rest } = item;
        return rest;
      })
    );
  };

  const openRemovePersistedSectionDialog = (sectionId: string) => {
    setPendingTransition({ kind: 'remove-section', sectionId, targetSectionId: '' });
    setTransitionReason('');
    setTransitionConfirmed(false);
    setTransitionDialogError(null);
  };

  const openReassignMembershipDialog = (articleId: string) => {
    const currentItem = items.find((candidate) => candidate.articleId === articleId);
    const otherUnlocked = sectionConstraints.find(
      (section) =>
        section.sectionId !== currentItem?.sectionId &&
        !section.locked &&
        !baselineSectionById.get(section.sectionId)?.locked
    );
    setPendingTransition({
      kind: 'reassign-membership',
      articleId,
      targetSectionId: otherUnlocked?.sectionId ?? '',
    });
    setTransitionReason('');
    setTransitionConfirmed(false);
    setTransitionDialogError(null);
  };

  const closeTransitionDialog = () => {
    setPendingTransition(null);
    setTransitionReason('');
    setTransitionConfirmed(false);
    setTransitionDialogError(null);
  };

  const updateSection = (sectionId: string, update: Partial<IssueSectionConstraint>) => {
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) =>
      previous.map((section) => (section.sectionId === sectionId ? { ...section, ...update } : section))
    );
  };

  const handleSectionPanelLabelChange = (sectionId: string, sectionLabel: string) => {
    updateSection(sectionId, { sectionLabel });
    setItems((previous) =>
      previous.map((item) => (item.sectionId === sectionId ? { ...item, sectionLabel } : item))
    );
  };

  const updateOptionalSectionNumber = (
    sectionId: string,
    field: OptionalSectionNumberField,
    value: string
  ) => {
    if (isBusy || isSaving || sectionConstraints.find((section) => section.sectionId === sectionId)?.locked) {
      return;
    }
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) => applyOptionalSectionNumber(previous, sectionId, field, value));
  };

  const handleArticleSectionChange = (index: number, sectionId: string) => {
    const destination = sectionConstraints.find((section) => section.sectionId === sectionId);
    const currentId = items[index].sectionId;
    const current = sectionConstraints.find((section) => section.sectionId === currentId);
    if (current?.locked || destination?.locked) return;
    setSectionConstraintsTouched(true);
    setItems((previous) => applyArticleSectionChange(previous, index, sectionId, destination));
  };

  const handleArticleSectionLabelChange = (index: number, sectionLabel: string) => {
    const sectionId = items[index].sectionId;
    const section = sectionConstraints.find((candidate) => candidate.sectionId === sectionId);
    if (section?.locked) return;
    if (section) {
      updateSection(section.sectionId, { sectionLabel });
      setItems((previous) =>
        previous.map((item) => (item.sectionId === section.sectionId ? { ...item, sectionLabel } : item))
      );
    } else {
      setItems((previous) =>
        previous.map((item, itemIndex) => (itemIndex === index ? { ...item, sectionLabel } : item))
      );
    }
  };

  const handleMoveItem = (index: number, direction: -1 | 1) => {
    const reordered = reorderArticleItems(items, index, direction);
    if (reordered) setItems(reordered);
  };

  const handleToggleLock = (index: number) => {
    setItems((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, locked: !item.locked } : item))
    );
  };

  const handleRemoveItem = (index: number) => {
    const item = items[index];
    const section = sectionConstraints.find((candidate) => candidate.sectionId === item.sectionId);
    if (item.locked || section?.locked) return;
    setItems((prev) =>
      prev.filter((_, idx) => idx !== index).map((candidate, idx) => ({ ...candidate, position: idx + 1 }))
    );
  };

  const handleAddArticleToPlan = (article: StructuredArticle) => {
    const newItem = createArticlePlanItem(article, archetypes, items.length);
    setItems((prev) => [...prev, newItem]);
  };

  const handleArchetypeChange = (index: number, archetypeId: string) => {
    const art = articleById.get(items[index].articleId);
    const arch = archetypes.find((a) => a.archetypeId === archetypeId);
    const updatedEstimate =
      art && arch ? estimateHeuristicPageRange(art, arch) : items[index].estimatedPages;

    setItems((prev) =>
      prev.map((item, idx) =>
        idx === index
          ? { ...item, archetypeCandidates: [archetypeId], estimatedPages: updatedEstimate }
          : item
      )
    );
  };

  const handleStoryBindingChange = (
    index: number,
    targetIssueFileId: string | null,
    targetStoryId: string | null
  ) => {
    setItems((prev) =>
      prev.map((item, idx) =>
        idx === index
          ? {
              ...item,
              targetIssueFileId,
              targetStoryId,
              bindingStatus: targetStoryId ? 'inferred' : 'unassigned',
            }
          : item
      )
    );
  };

  const handleBindingConfirmedChange = (index: number, confirmed: boolean) => {
    setItems((prev) =>
      prev.map((candidate, itemIndex) =>
        itemIndex === index
          ? { ...candidate, bindingStatus: confirmed ? 'confirmed' : 'inferred' }
          : candidate
      )
    );
  };

  const handleSave = async () => {
    if (!plan) return;
    if (sectionValidationErrors.length) {
      setSaveError(sectionValidationErrors.join(' '));
      setSaveMessage(null);
      return;
    }
    setSaveMessage(null);
    setSaveError(null);
    setIsSaving(true);
    try {
      const payload = buildSavePlanPayload(plan, {
        issueTitle,
        issueNumber,
        targetPageBudget,
        items,
        sectionConstraints,
        sectionConstraintsTouched,
      });
      const res = await onSavePlan(plan.planId, payload);
      const savedPlan = res.plan ?? {
        ...plan,
        issueTitle: payload.issueTitle,
        issueNumber: payload.issueNumber,
        targetPageBudget: payload.targetPageBudget,
        articles: payload.articles,
        version: plan.version + 1,
        ...(payload.sectionConstraints !== undefined
          ? { sectionConstraints: payload.sectionConstraints }
          : {}),
      };
      syncSavedPlanState(savedPlan, res.warnings);
      setOptimizationPreview(null);
      setPreviewInputFingerprint(null);
      setPreStageSnapshot(null);
      setSaveMessage(`Sayı planı doğrulandı ve v${savedPlan.version} olarak kaydedildi.`);
    } catch (err) {
      setSaveError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  };

  const currentPreviewFingerprint = useMemo(
    () => buildPreviewInputFingerprint(plan?.version, targetPageBudget, items, sectionConstraints),
    [plan?.version, targetPageBudget, items, sectionConstraints]
  );

  const isPreviewStale = Boolean(
    optimizationPreview &&
      previewInputFingerprint !== null &&
      currentPreviewFingerprint !== previewInputFingerprint
  );

  const handlePreviewOptimization = async () => {
    if (!plan || !onPreviewOptimization) return;
    setPreviewError(null);
    setIsPreviewing(true);
    const requestFingerprint = buildPreviewInputFingerprint(
      plan.version,
      targetPageBudget,
      items,
      sectionConstraints
    );
    try {
      const result = await onPreviewOptimization({
        planId: plan.planId,
        expectedVersion: plan.version,
        issueTitle,
        issueNumber,
        targetPageBudget,
        articles: items,
        ...(sectionConstraints.length > 0 ? { sectionConstraints } : {}),
      });
      setOptimizationPreview(result);
      setPreviewInputFingerprint(requestFingerprint);
    } catch (err) {
      setPreviewError((err as Error).message);
      setOptimizationPreview(null);
      setPreviewInputFingerprint(null);
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleStageCandidate = (candidate: AlternativeIssuePlanProposal) => {
    if (externalPlanChanged || isPreviewStale) return;
    setPreStageSnapshot({
      items: cloneArticleItems(items),
      stagedInfo: {
        candidateId: candidate.candidateId,
        candidateLabel: candidate.label,
        strategy: candidate.strategy,
        deferredCount: candidate.deferredArticleIds.length,
      },
    });
    setItems(cloneArticleItems(candidate.plan.articles));
    setSaveMessage(null);
    setSaveError(null);
  };

  const handleUndoStage = () => {
    if (!preStageSnapshot) return;
    setItems(cloneArticleItems(preStageSnapshot.items));
    setPreStageSnapshot(null);
    setSaveMessage(null);
    setSaveError(null);
  };

  const pendingTransitionSummary = computePendingTransitionPreview(
    pendingTransition,
    baselinePlan,
    sectionConstraints,
    items,
    articleById
  );

  const handleConfirmReviewedTransition = async () => {
    if (!plan || !pendingTransition || !pendingTransitionSummary) return;
    const trimmedReason = transitionReason.trim();
    if (!trimmedReason) {
      setTransitionDialogError('Lütfen inceleme gerekçesi girin.');
      return;
    }
    if (!transitionConfirmed) {
      setTransitionDialogError('Devam etmek için geçiş onay kutusunu işaretleyin.');
      return;
    }
    if (pendingTransitionSummary.affectedSectionIds.length === 0) {
      setTransitionDialogError('Etkilenen kalıcı bölüm bulunamadı.');
      return;
    }
    if (pendingTransitionSummary.emptyRemainingSections.length > 0) {
      setTransitionDialogError(
        'Bir kalıcı bölüm üyesiz kalamaz. Bölümü tamamen kaldırmak için "Bölümü kaldır (İncelemeli)" akışını kullanın.'
      );
      return;
    }

    setTransitionDialogError(null);
    setSaveMessage(null);
    setSaveError(null);
    setIsSaving(true);
    try {
      const payload = buildReviewedTransitionPayload(plan, pendingTransition, pendingTransitionSummary, {
        issueTitle,
        issueNumber,
        targetPageBudget,
        trimmedReason,
      });
      const res = await onSavePlan(plan.planId, payload);
      const savedPlan = res.plan ?? {
        ...plan,
        issueTitle: payload.issueTitle,
        issueNumber: payload.issueNumber,
        targetPageBudget: payload.targetPageBudget,
        status: payload.status,
        articles: payload.articles,
        sectionConstraints: payload.sectionConstraints,
        version: plan.version + 1,
      };
      syncSavedPlanState(savedPlan, res.warnings);
      setOptimizationPreview(null);
      setPreviewInputFingerprint(null);
      setPreStageSnapshot(null);
      closeTransitionDialog();
      setSaveMessage(
        `İncelemeli bölüm geçişi kaydedildi (v${savedPlan.version}${res.transitionRecord ? ` · kayıt: ${res.transitionRecord.transitionId}` : ''}).`
      );
    } catch (err) {
      setTransitionDialogError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  };

  const reloadCurrentPlan = () => {
    if (!plan) return;
    setIssueTitle(plan.issueTitle);
    setIssueNumber(plan.issueNumber);
    setTargetPageBudget(plan.targetPageBudget);
    setItems(plan.articles);
    setSectionConstraints(plan.sectionConstraints ?? []);
    setSectionConstraintsTouched(false);
    baselineRef.current = plan;
    setExternalPlanChanged(false);
    setSaveError(null);
    setPreviewError(null);
    setOptimizationPreview(null);
    setPreviewInputFingerprint(null);
    setPreStageSnapshot(null);
    closeTransitionDialog();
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
      {/* Section Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
        <div>
          <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
            05. Sayı Planlayıcı
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            {issueTitle}
          </h1>
          <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
            Yazıları sıraya koyun ve her yazı için görünür bir metin alanı seçin.
            Sayfa aralıkları tahminidir. Taşmayı InDesign’da kontrol edin.
          </p>
        </div>

        <IssuePlannerActionBar
          planId={plan.planId}
          planVersion={plan.version}
          canCreateIssuePlan={Boolean(onCreateIssuePlan)}
          showCreateIssuePanel={showCreateIssuePanel}
          onToggleCreateIssuePanel={() => setShowCreateIssuePanel((v) => !v)}
          canPreviewOptimization={Boolean(onPreviewOptimization)}
          isPreviewing={isPreviewing}
          isBusy={isBusy}
          isSaving={isSaving}
          externalPlanChanged={externalPlanChanged}
          hasSectionValidationErrors={sectionValidationErrors.length > 0}
          onPreviewOptimization={() => void handlePreviewOptimization()}
          hasUnsavedPlanChanges={hasUnsavedPlanChanges}
          onReloadCurrentPlan={reloadCurrentPlan}
          showJsonModal={showJsonModal}
          onToggleJsonModal={() => setShowJsonModal((v) => !v)}
          onSave={() => void handleSave()}
        />
      </div>

      {/* Inline New Issue Plan Panel */}
      {showCreateIssuePanel && onCreateIssuePlan && (
        <IssuePlanCreatePanel
          existingPlans={issuePlans.length > 0 ? issuePlans : [plan]}
          defaultPageBudget={targetPageBudget}
          isSampleProject={isSampleProject}
          hasUnsavedChanges={hasUnsavedPlanChanges}
          isBusy={isBusy || isSaving}
          onCreateIssuePlan={onCreateIssuePlan}
          onClose={() => setShowCreateIssuePanel(false)}
        />
      )}

      {/* Feedback Banner */}
      {continuationHandoff && continuationHandoff.planId === plan.planId && onDismissContinuationHandoff && (
        <StoryFlowContinuationBanner context={continuationHandoff} onDismiss={onDismissContinuationHandoff} />
      )}
      <PlanFeedbackBanners
        saveMessage={saveMessage}
        saveError={saveError}
        planWarnings={planWarnings}
        externalPlanChanged={externalPlanChanged}
        sectionValidationErrors={sectionValidationErrors}
        onReloadCurrentPlan={reloadCurrentPlan}
      />

      {preStageSnapshot && (
        <div
          role="status"
          className="p-3.5 bg-[#FFFBEB] border border-[#D97706] rounded-md text-xs text-[#7C2D12] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="space-y-0.5">
            <div className="font-semibold">
              Aday plan taslağa aktarıldı (henüz kaydedilmedi): {preStageSnapshot.stagedInfo.candidateLabel} (
              <code className="font-mono text-[11px]">{preStageSnapshot.stagedInfo.strategy}</code>)
            </div>
            <div>
              Tüm sayfa tahminleri <code className="font-mono text-[11px]">heuristic-unmeasured</code> sınıfındadır;{' '}
              <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> ·{' '}
              <code className="font-mono text-[11px]">humanApprovalRequired: true</code>. Kalıcı olarak kaydetmek için{' '}
              <strong>Doğrula ve Kaydet</strong> düğmesini kullanın.
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy || isSaving}
            onClick={handleUndoStage}
            className="self-start sm:self-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#7C2D12] border border-[#D97706] bg-white hover:bg-[#FEF3C7] rounded-md whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Önizleme Aktarımını Geri Al</span>
          </button>
        </div>
      )}

      {/* Dry-Run Whole-Issue & Budget Optimization Preview Panel */}
      <OptimizationPreviewPanel
        optimizationPreview={optimizationPreview}
        previewError={previewError}
        draftItems={items}
        articleById={articleById}
        isBusy={isBusy}
        isSaving={isSaving}
        externalPlanChanged={externalPlanChanged}
        isPreviewStale={isPreviewStale}
        stagedInfo={preStageSnapshot?.stagedInfo ?? null}
        canUndoStage={Boolean(preStageSnapshot)}
        onStageCandidate={handleStageCandidate}
        onUndoStage={handleUndoStage}
        onClose={() => {
          setOptimizationPreview(null);
          setPreviewError(null);
          setPreviewInputFingerprint(null);
        }}
      />

      {/* Editorial Section Constraints Controls */}
      <SectionConstraintsPanel
        sectionConstraints={sectionConstraints}
        baselineSectionById={baselineSectionById}
        targetPageBudget={targetPageBudget}
        isBusy={isBusy}
        isSaving={isSaving}
        externalPlanChanged={externalPlanChanged}
        onAddSection={handleAddSection}
        onUpdateSection={updateSection}
        onSectionLabelChange={handleSectionPanelLabelChange}
        onUpdateOptionalSectionNumber={updateOptionalSectionNumber}
        onRemoveDraftSection={handleRemoveDraftSection}
        onOpenRemovePersistedSectionDialog={openRemovePersistedSectionDialog}
      />

      {/* Plan Metadata & Heuristic Page Summary Bar */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4 p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <div>
          <label htmlFor="issue-title-input" className="block text-xs font-medium text-[#57534E] mb-1">
            Sayı Başlığı
          </label>
          <input
            id="issue-title-input"
            type="text"
            value={issueTitle}
            onChange={(e) => setIssueTitle(e.target.value)}
            className="w-full px-3 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
          />
        </div>
        <div>
          <label htmlFor="issue-number-input" className="block text-xs font-medium text-[#57534E] mb-1">
            Sayı Numarası
          </label>
          <input
            id="issue-number-input"
            type="text"
            value={issueNumber}
            onChange={(e) => setIssueNumber(e.target.value)}
            className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
          />
        </div>
        <div>
          <label htmlFor="page-budget-input" className="block text-xs font-medium text-[#57534E] mb-1">
            Hedef Forma / Sayfa Bütçesi
          </label>
          <input
            id="page-budget-input"
            type="number"
            min={8}
            max={320}
            step={4}
            value={targetPageBudget}
            onChange={(e) => setTargetPageBudget(Number(e.target.value))}
            className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
          />
        </div>
        <div className="flex flex-col justify-center pl-2 border-l border-[#E7E2D8]">
          <span className="text-xs text-[#625C56]">Sezgisel Sayfa Tahmini (Ölçülmemiş)</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
            {totalEstimatedPages.min} – {totalEstimatedPages.max} sayfa / {targetPageBudget} s.
          </span>
          <span className="text-[11px] text-[#625C56] font-mono">
            Sürüm: v{plan.version} · Native Doğrulama: Hayır
          </span>
        </div>
      </div>

      {/* JSON Schema Preview Drawer */}
      {showJsonModal && (
        <div className="p-4 bg-[#1C1917] text-[#F7F4EE] rounded-md overflow-x-auto">
          <div className="flex items-center justify-between text-xs text-[#A8A29E] mb-2 font-mono">
            <span>VersionedIssuePlan (schemaVersion: {plan.schemaVersion})</span>
            <span>expectedVersion: {plan.version}</span>
          </div>
          <pre className="text-xs font-mono tabular-nums leading-relaxed">
            {JSON.stringify({ ...plan, issueTitle, issueNumber, targetPageBudget, articles: items }, null, 2)}
          </pre>
        </div>
      )}

      {/* Main Articles Table in Issue Plan */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md overflow-hidden">
        <div className="px-4 py-3 bg-[#F3EFE6] border-b border-[#E7E2D8] flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
            Sayı Akışı ({items.length} Makale)
          </span>
          <span className="text-xs text-[#625C56]">
            Sıralamayı değiştirmek için ok düğmelerini kullanın; kilitli satırlar taşınamaz.
          </span>
        </div>

        {items.length === 0 ? (
          <div className="p-8 text-center text-sm text-[#57534E]">
            Sayı planında henüz makale yok. Aşağıdaki kütüphane listesinden makale ekleyebilirsiniz.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
                  <th className="py-2.5 px-3 font-semibold">Sıra</th>
                  <th className="py-2.5 px-3 font-semibold">Bölüm & Makale Başlığı</th>
                  <th className="py-2.5 px-3 font-semibold">Aday Mizanpaj Arketipi</th>
                  <th className="py-2.5 px-3 font-semibold">Hedef IDML Öykü Bağlantısı</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Sezgisel Sayfa Tahmini</th>
                  <th className="py-2.5 px-3 font-semibold text-right">İşlemler</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E7E2D8] bg-white">
                {items.map((item, idx) => (
                  <IssuePlanArticleRow
                    key={item.articleId}
                    item={item}
                    index={idx}
                    totalItems={items.length}
                    article={articleById.get(item.articleId)}
                    archetypes={archetypes}
                    idmlReports={idmlReports}
                    idmlReportList={idmlReportList}
                    sectionConstraints={sectionConstraints}
                    baselineSectionById={baselineSectionById}
                    baselineSectionId={baselineArticleSectionIdById.get(item.articleId)}
                    hasUnsavedPlanChanges={hasUnsavedPlanChanges}
                    isBusy={isBusy}
                    isSaving={isSaving}
                    externalPlanChanged={externalPlanChanged}
                    isContinuationTarget={
                      continuationHandoff?.planId === plan.planId &&
                      continuationHandoff.articleId === item.articleId
                    }
                    onSectionLabelChange={handleArticleSectionLabelChange}
                    onSectionChange={handleArticleSectionChange}
                    onOpenReassignMembershipDialog={openReassignMembershipDialog}
                    onArchetypeChange={handleArchetypeChange}
                    onStoryBindingChange={handleStoryBindingChange}
                    onBindingConfirmedChange={handleBindingConfirmedChange}
                    onMoveItem={handleMoveItem}
                    onToggleLock={handleToggleLock}
                    onRemoveItem={handleRemoveItem}
                    onOpenLayoutSelection={onOpenLayoutSelection}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Collapsible Read-Only Section Transition Audit History */}
      {onLoadTransitions && (
        <IssuePlanTransitionAuditPanel
          planId={plan.planId}
          planVersion={plan.version}
          onLoadTransitions={onLoadTransitions}
        />
      )}

      {/* Unscheduled Articles Pool */}
      <UnscheduledArticlesPool
        unscheduledArticles={unscheduledArticles}
        onAddArticleToPlan={handleAddArticleToPlan}
      />

      {/* Reviewed Persisted Section Transition Dialog */}
      <ReviewedTransitionDialog
        pendingTransition={pendingTransition}
        pendingTransitionSummary={pendingTransitionSummary}
        planVersion={plan.version}
        items={items}
        sectionConstraints={sectionConstraints}
        baselineSectionById={baselineSectionById}
        transitionReason={transitionReason}
        transitionConfirmed={transitionConfirmed}
        transitionDialogError={transitionDialogError}
        isSaving={isSaving}
        onTargetSectionChange={(targetSectionId) =>
          setPendingTransition((previous) =>
            previous ? { ...previous, targetSectionId } : null
          )
        }
        onReasonChange={setTransitionReason}
        onConfirmedChange={setTransitionConfirmed}
        onClose={closeTransitionDialog}
        onConfirm={() => void handleConfirmReviewedTransition()}
      />
    </div>
  );
};
