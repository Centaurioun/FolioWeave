import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../../lib/api.ts';
import {
  buildSavePlanPayload,
  computeHasUnsavedPlanChanges,
  resolveSavedPlanFallback,
  type SaveIssuePlanPayload,
} from './issuePlannerActions.ts';
import { validateSectionConstraints } from './issuePlannerModel.ts';

export type SavePlanHandler = (
  planId: string,
  payload: SaveIssuePlanPayload
) => Promise<{
  warnings: string[];
  plan?: VersionedIssuePlan;
  transitionRecord?: IssuePlanTransitionAuditRecord;
}>;

interface UseIssuePlannerDraftOptions {
  plan: VersionedIssuePlan | null;
  articles: StructuredArticle[];
  idmlReports: Record<string, IdmlInspectionReport>;
  onSavePlan: SavePlanHandler;
  onPreviewOptimization?: (
    payload: IssuePlanOptimizePreviewPayload
  ) => Promise<IssuePlanOptimizePreviewResponse>;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
}

export function useIssuePlannerDraft(options: UseIssuePlannerDraftOptions) {
  const { plan, articles, idmlReports, onSavePlan, onPreviewOptimization, onUnsavedChangesChange } =
    options;

  const [issueTitle, setIssueTitle] = useState(plan?.issueTitle ?? '');
  const [issueNumber, setIssueNumber] = useState(plan?.issueNumber ?? '1');
  const [targetPageBudget, setTargetPageBudget] = useState(plan?.targetPageBudget ?? 64);
  const [items, setItems] = useState<IssuePlanArticleItem[]>(plan?.articles ?? []);
  const [sectionConstraints, setSectionConstraints] = useState<IssueSectionConstraint[]>(
    plan?.sectionConstraints ?? []
  );
  const [sectionConstraintsTouched, setSectionConstraintsTouched] = useState(false);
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

  const applyPlanSnapshot = (nextPlan: VersionedIssuePlan) => {
    setIssueTitle(nextPlan.issueTitle);
    setIssueNumber(nextPlan.issueNumber);
    setTargetPageBudget(nextPlan.targetPageBudget);
    setItems(nextPlan.articles);
    setSectionConstraints(nextPlan.sectionConstraints ?? []);
    setSectionConstraintsTouched(false);
    baselineRef.current = nextPlan;
    setExternalPlanChanged(false);
  };

  useEffect(() => {
    if (!plan || isSaving) return;
    const baseline = baselineRef.current;
    if (baseline?.planId === plan.planId && baseline.version === plan.version) return;
    if (baseline?.planId === plan.planId && hasUnsavedPlanChanges) {
      setExternalPlanChanged(true);
      return;
    }
    applyPlanSnapshot(plan);
    setSaveError(null);
  }, [plan, isSaving, hasUnsavedPlanChanges]);

  const articleById = useMemo(() => {
    const map = new Map<string, StructuredArticle>();
    for (const article of articles) map.set(article.articleId, article);
    return map;
  }, [articles]);

  const unscheduledArticles = useMemo(() => {
    const scheduledSet = new Set(items.map((item) => item.articleId));
    return articles.filter((article) => !scheduledSet.has(article.articleId));
  }, [articles, items]);

  const totalEstimatedPages = useMemo(() => {
    const min = items.reduce((sum, item) => sum + item.estimatedPages.min, 0);
    const max = items.reduce((sum, item) => sum + item.estimatedPages.max, 0);
    return { min, max };
  }, [items]);

  const idmlReportList = useMemo(() => Object.values(idmlReports), [idmlReports]);

  const sectionValidationErrors = useMemo(
    () => validateSectionConstraints(sectionConstraints, items, targetPageBudget),
    [sectionConstraints, items, targetPageBudget]
  );

  const baselinePlan = baselineRef.current ?? plan;
  const baselineSectionById = useMemo(
    () =>
      new Map<string, IssueSectionConstraint>(
        (baselinePlan?.sectionConstraints ?? []).map((section) => [section.sectionId, section])
      ),
    [baselinePlan]
  );
  const baselineArticleSectionIdById = useMemo(
    () =>
      new Map<string, string | undefined>(
        (baselinePlan?.articles ?? []).map((article) => [article.articleId, article.sectionId])
      ),
    [baselinePlan]
  );

  const syncSavedPlanState = (savedPlan: VersionedIssuePlan, warnings: string[]) => {
    applyPlanSnapshot(savedPlan);
    setPlanWarnings(warnings);
  };

  const handleSave = async () => {
    if (!plan) return;
    if (sectionValidationErrors.length > 0) {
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
      const savedPlan = resolveSavedPlanFallback(plan, payload, res.plan);
      syncSavedPlanState(savedPlan, res.warnings);
      setSaveMessage(`Sayı planı doğrulandı ve v${savedPlan.version} olarak kaydedildi.`);
    } catch (err) {
      setSaveError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  };

  const handlePreviewOptimization = async () => {
    if (!plan || !onPreviewOptimization) return;
    setPreviewError(null);
    setIsPreviewing(true);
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
    } catch (err) {
      setPreviewError((err as Error).message);
      setOptimizationPreview(null);
    } finally {
      setIsPreviewing(false);
    }
  };

  const resetDraftToCurrentPlan = () => {
    if (!plan) return;
    applyPlanSnapshot(plan);
    setSaveError(null);
    setPreviewError(null);
    setOptimizationPreview(null);
  };

  return {
    issueTitle,
    setIssueTitle,
    issueNumber,
    setIssueNumber,
    targetPageBudget,
    setTargetPageBudget,
    items,
    setItems,
    sectionConstraints,
    setSectionConstraints,
    setSectionConstraintsTouched,
    showJsonModal,
    setShowJsonModal,
    saveMessage,
    setSaveMessage,
    saveError,
    setSaveError,
    planWarnings,
    externalPlanChanged,
    isSaving,
    setIsSaving,
    isPreviewing,
    previewError,
    setPreviewError,
    optimizationPreview,
    setOptimizationPreview,
    hasUnsavedPlanChanges,
    articleById,
    unscheduledArticles,
    totalEstimatedPages,
    idmlReportList,
    sectionValidationErrors,
    baselinePlan,
    baselineSectionById,
    baselineArticleSectionIdById,
    syncSavedPlanState,
    handleSave,
    handlePreviewOptimization,
    resetDraftToCurrentPlan,
  };
}
