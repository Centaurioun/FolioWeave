import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
} from 'lucide-react';
import {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  LayoutArchetype,
  ReviewedSectionTransition,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  estimateHeuristicPageRange,
  UNASSIGNED_ARCHETYPE_ID,
} from '../../packages/issue-planner/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';
import { IssuePlannerOptimizationPanel } from './IssuePlannerOptimizationPanel.tsx';
import { IssuePlannerArticlesTable } from './IssuePlannerArticlesTable.tsx';
import {
  IssuePlannerReviewedTransitionDialog,
  type PendingReviewedTransition,
} from './IssuePlannerReviewedTransitionDialog.tsx';

interface IssuePlannerViewProps {
  plan: VersionedIssuePlan | null;
  articles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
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
  const [issueTitle, setIssueTitle] = useState(plan?.issueTitle ?? '');
  const [issueNumber, setIssueNumber] = useState(plan?.issueNumber ?? '1');
  const [targetPageBudget, setTargetPageBudget] = useState(plan?.targetPageBudget ?? 64);
  const [items, setItems] = useState<IssuePlanArticleItem[]>(plan?.articles ?? []);
  const [sectionConstraints, setSectionConstraints] = useState<IssueSectionConstraint[]>(plan?.sectionConstraints ?? []);
  const [sectionConstraintsTouched, setSectionConstraintsTouched] = useState(false);
  const [showJsonModal, setShowJsonModal] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [planWarnings, setPlanWarnings] = useState<string[]>([]);
  const [externalPlanChanged, setExternalPlanChanged] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [optimizationPreview, setOptimizationPreview] = useState<IssuePlanOptimizePreviewResponse | null>(null);
  const [pendingTransition, setPendingTransition] = useState<PendingReviewedTransition | null>(null);
  const [transitionReason, setTransitionReason] = useState('');
  const [transitionConfirmed, setTransitionConfirmed] = useState(false);
  const [transitionDialogError, setTransitionDialogError] = useState<string | null>(null);
  const baselineRef = useRef<VersionedIssuePlan | null>(plan);

  const hasUnsavedPlanChanges = Boolean(baselineRef.current && (
    issueTitle !== baselineRef.current.issueTitle ||
    issueNumber !== baselineRef.current.issueNumber ||
    targetPageBudget !== baselineRef.current.targetPageBudget ||
    JSON.stringify(items) !== JSON.stringify(baselineRef.current.articles) ||
    JSON.stringify(sectionConstraints) !== JSON.stringify(baselineRef.current.sectionConstraints ?? []) ||
    (sectionConstraintsTouched && baselineRef.current.sectionConstraints === undefined)
  ));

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

  const sectionValidationErrors = useMemo(() => {
    const errors: string[] = [];
    const ids = new Set<string>();
    const orders = new Set<number>();
    let minimumCommittedPages = 0;
    for (const section of sectionConstraints) {
      if (ids.has(section.sectionId)) errors.push(`Bölüm kimliği tekrar ediyor: ${section.sectionId}`);
      ids.add(section.sectionId);
      if (section.orderIndex !== undefined) {
        if (orders.has(section.orderIndex)) errors.push(`${section.orderIndex}. bölüm sırası birden fazla kez kullanılmış.`);
        orders.add(section.orderIndex);
      }
      if (section.minPageBudget !== undefined && section.maxPageBudget !== undefined && section.minPageBudget > section.maxPageBudget) {
        errors.push(`${section.sectionLabel}: en düşük sayfa bütçesi en yüksek bütçeyi aşamaz.`);
      }
      if (section.fixedPageCount !== undefined && ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) || (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))) {
        errors.push(`${section.sectionLabel}: sabit sayfa sayısı en düşük/en yüksek bütçe aralığıyla çelişiyor.`);
      }
      minimumCommittedPages += section.fixedPageCount ?? section.minPageBudget ?? 0;
      if (section.lockedStartPage !== undefined && section.lockedStartPage > targetPageBudget) {
        errors.push(`${section.sectionLabel}: sabit başlangıç sayfası sayı bütçesinin dışında.`);
      }
      if (section.lockedStartPage !== undefined && section.startPageParity && section.startPageParity !== 'any') {
        const isRecto = section.lockedStartPage % 2 === 1;
        if ((section.startPageParity === 'recto') !== isRecto) errors.push(`${section.sectionLabel}: sabit başlangıç sayfası recto/verso şartıyla çelişiyor.`);
      }
    }
    if (minimumCommittedPages > targetPageBudget) errors.push('Bölümlerin sabit/en düşük bütçeleri sayı için ayrılan toplam sayfa bütçesini aşıyor.');
    const ordered = sectionConstraints.map((section, index) => ({ section, order: section.orderIndex ?? index })).sort((a, b) => a.order - b.order);
    for (let index = 1; index < ordered.length; index++) {
      const previous = ordered[index - 1].section;
      const current = ordered[index].section;
      if (previous.lockedStartPage !== undefined && current.lockedStartPage !== undefined && current.lockedStartPage < previous.lockedStartPage + (previous.fixedPageCount ?? 1)) {
        errors.push(`${current.sectionLabel}: sabit başlangıç sayfası bölüm sırasıyla çelişiyor.`);
      }
    }
    for (const item of items) {
      if (item.sectionId && !ids.has(item.sectionId)) errors.push(`${item.articleId}: bilinmeyen bölüm kimliği ${item.sectionId}.`);
      if (!item.sectionId && sectionConstraints.some((section) => section.sectionLabel === item.sectionLabel)) {
        errors.push(`${item.articleId}: kısıtlı bölüm etiketinde kalıcı bölüm kimliği seçilmelidir.`);
      }
    }
    for (const section of sectionConstraints) {
      if (!items.some((item) => item.sectionId === section.sectionId)) {
        errors.push(`${section.sectionLabel}: kısıtlı bölümün en az bir üyesi olmalıdır; bölüm kimliği ve kısıtlar korunur.`);
      }
    }
    return [...new Set(errors)];
  }, [sectionConstraints, items, targetPageBudget]);

  const baselinePlan = baselineRef.current ?? plan;
  const baselineSectionById = new Map<string, IssueSectionConstraint>(
    (baselinePlan?.sectionConstraints ?? []).map((section) => [section.sectionId, section])
  );
  const baselineArticleSectionIdById = new Map<string, string | undefined>(
    (baselinePlan?.articles ?? []).map((article) => [article.articleId, article.sectionId])
  );

  const handleAddSection = () => {
    const sectionId = `section-${globalThis.crypto.randomUUID()}`;
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) => [...previous, {
      sectionId,
      sectionLabel: 'Yeni bölüm',
      orderIndex: previous.length,
      locked: false,
      startPageParity: 'any',
    }]);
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
    setSectionConstraints((previous) => previous.map((section) =>
      section.sectionId === sectionId ? { ...section, ...update } : section
    ));
  };

  const updateOptionalSectionNumber = (
    sectionId: string,
    field: 'lockedStartPage' | 'fixedPageCount' | 'minPageBudget' | 'maxPageBudget',
    value: string
  ) => {
    if (isBusy || isSaving || sectionConstraints.find((section) => section.sectionId === sectionId)?.locked) return;
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) => previous.map((section) => {
      if (section.sectionId !== sectionId || section.locked) return section;
      const next = { ...section };
      if (value === '') delete next[field];
      else next[field] = Number(value);
      return next;
    }));
  };

  const handleArticleSectionChange = (index: number, sectionId: string) => {
    const destination = sectionConstraints.find((section) => section.sectionId === sectionId);
    const currentId = items[index].sectionId;
    const current = sectionConstraints.find((section) => section.sectionId === currentId);
    if (current?.locked || destination?.locked) return;
    setSectionConstraintsTouched(true);
    setItems((previous) => previous.map((item, itemIndex) => itemIndex === index
      ? { ...item, sectionId: sectionId || undefined, ...(destination ? { sectionLabel: destination.sectionLabel } : {}) }
      : item
    ));
  };

  const handleArticleSectionLabelChange = (index: number, sectionLabel: string) => {
    const sectionId = items[index].sectionId;
    const section = sectionConstraints.find((candidate) => candidate.sectionId === sectionId);
    if (section?.locked) return;
    if (section) {
      updateSection(section.sectionId, { sectionLabel });
      setItems((previous) => previous.map((item) => item.sectionId === section.sectionId ? { ...item, sectionLabel } : item));
    } else {
      setItems((previous) => previous.map((item, itemIndex) => itemIndex === index ? { ...item, sectionLabel } : item));
    }
  };

  const handleMoveItem = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= items.length) return;
    if (items[index].locked || items[targetIdx].locked) return;

    const copy = [...items];
    const [moved] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, moved);
    setItems(copy.map((item, idx) => ({ ...item, position: idx + 1 })));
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
      prev.filter((_, idx) => idx !== index).map((item, idx) => ({ ...item, position: idx + 1 }))
    );
  };

  const handleAddArticleToPlan = (article: StructuredArticle) => {
    const defaultArch =
      archetypes.find((a) => a.contentRole === article.editorialType) ?? archetypes[0];
    const estimate = estimateHeuristicPageRange(article, defaultArch);

    const newItem: IssuePlanArticleItem = {
      articleId: article.articleId,
      position: items.length + 1,
      sectionLabel:
        article.editorialType === 'interview'
          ? 'Söyleşi'
          : article.editorialType === 'dossier'
          ? 'Dosya'
          : 'Deneme & İnceleme',
      archetypeCandidates: [defaultArch?.archetypeId ?? UNASSIGNED_ARCHETYPE_ID],
      estimatedPages: estimate,
      targetIssueFileId: null,
      targetStoryId: null,
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    };

    setItems((prev) => [...prev, newItem]);
  };

  const handleArchetypeChange = (index: number, archetypeId: string) => {
    const art = articleById.get(items[index].articleId);
    const arch = archetypes.find((a) => a.archetypeId === archetypeId);
    const updatedEstimate = art && arch ? estimateHeuristicPageRange(art, arch) : items[index].estimatedPages;

    setItems((prev) =>
      prev.map((item, idx) =>
        idx === index
          ? {
              ...item,
              archetypeCandidates: [archetypeId],
              estimatedPages: updatedEstimate,
            }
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
      const res = await onSavePlan(plan.planId, {
        expectedVersion: plan.version,
        issueTitle,
        issueNumber,
        targetPageBudget,
        status: plan.status,
        articles: items,
        ...(plan.sectionConstraints !== undefined || sectionConstraintsTouched || sectionConstraints.length > 0
          ? { sectionConstraints }
          : {}),
      });
      const savedPlan = res.plan ?? {
        ...plan,
        issueTitle,
        issueNumber,
        targetPageBudget,
        articles: items,
        version: plan.version + 1,
        ...(plan.sectionConstraints !== undefined || sectionConstraintsTouched || sectionConstraints.length > 0
          ? { sectionConstraints }
          : {}),
      };
      baselineRef.current = savedPlan;
      setIssueTitle(savedPlan.issueTitle);
      setIssueNumber(savedPlan.issueNumber);
      setTargetPageBudget(savedPlan.targetPageBudget);
      setItems(savedPlan.articles);
      setSectionConstraints(savedPlan.sectionConstraints ?? []);
      setSectionConstraintsTouched(false);
      setExternalPlanChanged(false);
      setPlanWarnings(res.warnings);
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

  const computePendingTransitionPreview = () => {
    if (!pendingTransition || !baselinePlan) return null;
    const baseConstraints = baselinePlan.sectionConstraints ?? [];
    const baseArticles = baselinePlan.articles;

    let nextSectionConstraints: IssueSectionConstraint[] = [...sectionConstraints];
    let nextArticles: IssuePlanArticleItem[] = [...items];

    if (pendingTransition.kind === 'remove-section') {
      const destination = pendingTransition.targetSectionId
        ? sectionConstraints.find((s) => s.sectionId === pendingTransition.targetSectionId)
        : undefined;
      nextSectionConstraints = sectionConstraints.filter((s) => s.sectionId !== pendingTransition.sectionId);
      nextArticles = items.map((item) => {
        if (item.sectionId !== pendingTransition.sectionId) return item;
        if (destination) {
          return { ...item, sectionId: destination.sectionId, sectionLabel: destination.sectionLabel };
        }
        const { sectionId: _removed, ...rest } = item;
        return rest;
      });
    } else {
      const destination = pendingTransition.targetSectionId
        ? sectionConstraints.find((s) => s.sectionId === pendingTransition.targetSectionId)
        : undefined;
      nextArticles = items.map((item) => {
        if (item.articleId !== pendingTransition.articleId) return item;
        if (destination) {
          return { ...item, sectionId: destination.sectionId, sectionLabel: destination.sectionLabel };
        }
        const { sectionId: _removed, ...rest } = item;
        return rest;
      });
    }

    const nextSectionIdSet = new Set(nextSectionConstraints.map((s) => s.sectionId));
    const affectedSectionIds: string[] = [];
    for (const prev of baseConstraints) {
      if (!nextSectionIdSet.has(prev.sectionId)) {
        affectedSectionIds.push(prev.sectionId);
        continue;
      }
      const beforeMembers = baseArticles
        .filter((a) => a.sectionId === prev.sectionId)
        .map((a) => a.articleId)
        .sort();
      const afterMembers = nextArticles
        .filter((a) => a.sectionId === prev.sectionId)
        .map((a) => a.articleId)
        .sort();
      if (
        beforeMembers.length !== afterMembers.length ||
        beforeMembers.some((id, i) => id !== afterMembers[i])
      ) {
        affectedSectionIds.push(prev.sectionId);
      }
    }

    const emptyRemainingSections = nextSectionConstraints.filter(
      (section) => !nextArticles.some((article) => article.sectionId === section.sectionId)
    );
    const changedArticles = nextArticles
      .filter((nextItem) => {
        const beforeItem = items.find((i) => i.articleId === nextItem.articleId);
        return beforeItem?.sectionId !== nextItem.sectionId;
      })
      .map((nextItem) => ({
        articleId: nextItem.articleId,
        title: articleById.get(nextItem.articleId)?.title ?? nextItem.articleId,
        fromSectionId: items.find((i) => i.articleId === nextItem.articleId)?.sectionId ?? null,
        toSectionId: nextItem.sectionId ?? null,
      }));

    return {
      nextSectionConstraints,
      nextArticles,
      affectedSectionIds: [...new Set(affectedSectionIds)].sort(),
      emptyRemainingSections,
      changedArticles,
    };
  };

  const pendingTransitionSummary = computePendingTransitionPreview();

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
      const nextStatus: VersionedIssuePlan['status'] =
        ['approved', 'processing', 'structurally-validated', 'native-verified'].includes(plan.status)
          ? 'proposed'
          : plan.status;
      const res = await onSavePlan(plan.planId, {
        expectedVersion: plan.version,
        issueTitle,
        issueNumber,
        targetPageBudget,
        status: nextStatus,
        articles: pendingTransitionSummary.nextArticles,
        sectionConstraints: pendingTransitionSummary.nextSectionConstraints,
        reviewedTransition: {
          transitionType: pendingTransition.kind,
          affectedSectionIds: pendingTransitionSummary.affectedSectionIds,
          reason: trimmedReason,
          confirmed: true,
        },
      });
      const savedPlan = res.plan ?? {
        ...plan,
        issueTitle,
        issueNumber,
        targetPageBudget,
        status: nextStatus,
        articles: pendingTransitionSummary.nextArticles,
        sectionConstraints: pendingTransitionSummary.nextSectionConstraints,
        version: plan.version + 1,
      };
      baselineRef.current = savedPlan;
      setIssueTitle(savedPlan.issueTitle);
      setIssueNumber(savedPlan.issueNumber);
      setTargetPageBudget(savedPlan.targetPageBudget);
      setItems(savedPlan.articles);
      setSectionConstraints(savedPlan.sectionConstraints ?? []);
      setSectionConstraintsTouched(false);
      setExternalPlanChanged(false);
      setPlanWarnings(res.warnings);
      setOptimizationPreview(null);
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
            05. Sayı Planlayıcı ve Şema Doğrulamalı İçindekiler Akışı
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            {issueTitle}
          </h1>
          <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
            Makale sıralaması, mizanpaj arketipi adayları ve sezgisel sayfa aralığı tahminleri (<code className="font-mono text-xs">heuristic-unmeasured</code>). Yetim öykülere (<code className="font-mono text-xs">uc29</code> vb.) yapılan bağlantılar şema doğrulayıcı tarafından reddedilir.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {onPreviewOptimization && (
            <button
              type="button"
              disabled={isBusy || isSaving || isPreviewing || externalPlanChanged}
              onClick={() => void handlePreviewOptimization()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] bg-[#FBF9F5] hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
              <span>{isPreviewing ? 'Önizleniyor…' : 'Bütçe ve Yerleşim Önizle'}</span>
            </button>
          )}

          {hasUnsavedPlanChanges && (
            <button
              type="button"
              disabled={isBusy || isSaving}
              onClick={reloadCurrentPlan}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#7C2D12] border border-[#D97706] bg-white hover:bg-[#FFFBEB] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Taslağı bırak</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowJsonModal((v) => !v)}
            className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            {showJsonModal ? 'JSON Önizlemesini Gizle' : 'Şema JSON Önizle'}
          </button>

          <a
            href={`/api/issue-plans/${encodeURIComponent(plan.planId)}/export`}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Plan JSON Dışa Aktar</span>
          </a>

          <button
            type="button"
            disabled={isBusy || isSaving || externalPlanChanged || sectionValidationErrors.length > 0}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Save className="w-3.5 h-3.5" />
            <span>Doğrula ve Kaydet (v{plan.version})</span>
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {saveMessage && (
        <div role="status" className="p-3.5 bg-white border border-[#16A34A] rounded-md text-xs text-[#137A3B] flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{saveMessage}</span>
        </div>
      )}
      {saveError && (
        <div className="p-3.5 bg-white border border-[#DC2626] rounded-md text-xs text-[#DC2626] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>Doğrulama Hatası: {saveError}</span>
        </div>
      )}
      {planWarnings.length > 0 && (
        <div className="p-3.5 bg-[#FBF9F5] border border-[#D97706] rounded-md text-xs text-[#B45309] space-y-1">
          <div className="font-semibold">Planlama Uyarıları:</div>
          <ul className="list-disc list-inside">
            {planWarnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {externalPlanChanged && (
        <div className="p-3.5 bg-white border border-[#D97706] rounded-md text-xs text-[#7C2D12]" role="alert">
          <p className="font-semibold">Sayı planı başka bir işlemle güncellendi; taslak değişiklikleriniz korundu.</p>
          <p className="mt-1">Sürüm çakışmasını çözmek için taslağı kopyalayın veya güncel planı yükleyin.</p>
          <button type="button" onClick={reloadCurrentPlan} className="mt-2 rounded border border-[#D6CEBE] px-3 py-1.5 font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]">Güncel planı yükle ve taslağı bırak</button>
        </div>
      )}
      {sectionValidationErrors.length > 0 && (
        <div className="p-3.5 bg-white border border-[#DC2626] rounded-md text-xs text-[#991B1B]" role="alert" aria-live="assertive">
          <p className="font-semibold">Bölüm kısıtlarında kaydetmeyi engelleyen çelişkiler var.</p>
          <ul className="mt-1 list-disc list-inside">{sectionValidationErrors.map((error) => <li key={error}>{error}</li>)}</ul>
        </div>
      )}

      <IssuePlannerOptimizationPanel
        previewError={previewError}
        optimizationPreview={optimizationPreview}
        onClosePreview={() => {
          setOptimizationPreview(null);
          setPreviewError(null);
        }}
        articleById={articleById}
        sectionConstraints={sectionConstraints}
        baselineSectionById={baselineSectionById}
        targetPageBudget={targetPageBudget}
        isBusy={isBusy}
        isSaving={isSaving}
        externalPlanChanged={externalPlanChanged}
        onAddSection={handleAddSection}
        onUpdateSection={updateSection}
        onUpdateSectionLabel={(sectionId, sectionLabel) => {
          updateSection(sectionId, { sectionLabel });
          setItems((previous) =>
            previous.map((item) => (item.sectionId === sectionId ? { ...item, sectionLabel } : item))
          );
        }}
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
            {JSON.stringify(
              {
                ...plan,
                issueTitle,
                issueNumber,
                targetPageBudget,
                articles: items,
              },
              null,
              2
            )}
          </pre>
        </div>
      )}

      <IssuePlannerArticlesTable
        items={items}
        articleById={articleById}
        archetypes={archetypes}
        idmlReports={idmlReports}
        idmlReportList={idmlReportList}
        sectionConstraints={sectionConstraints}
        baselineSectionById={baselineSectionById}
        baselineArticleSectionIdById={baselineArticleSectionIdById}
        isBusy={isBusy}
        isSaving={isSaving}
        externalPlanChanged={externalPlanChanged}
        hasUnsavedPlanChanges={hasUnsavedPlanChanges}
        onArticleSectionLabelChange={handleArticleSectionLabelChange}
        onArticleSectionChange={handleArticleSectionChange}
        onOpenReassignMembershipDialog={openReassignMembershipDialog}
        onArchetypeChange={handleArchetypeChange}
        onStoryBindingChange={handleStoryBindingChange}
        onToggleBindingConfirmed={(idx, confirmed) =>
          setItems((prev) =>
            prev.map((candidate, itemIndex) =>
              itemIndex === idx ? { ...candidate, bindingStatus: confirmed ? 'confirmed' : 'inferred' } : candidate
            )
          )
        }
        onOpenLayoutSelection={onOpenLayoutSelection}
        onMoveItem={handleMoveItem}
        onToggleLock={handleToggleLock}
        onRemoveItem={handleRemoveItem}
      />

      {/* Unscheduled Articles Pool */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
            Plana Eklenebilecek Yazmalar ({unscheduledArticles.length})
          </h3>
          <span className="text-xs text-[#625C56]">
            İçerik Kütüphanesindeki ayrıştırılmış DOCX makaleleri
          </span>
        </div>

        {unscheduledArticles.length === 0 ? (
          <p className="text-xs text-[#625C56]">
            Kütüphanedeki tüm makaleler şu anda sayı planına eklenmiş durumda. Yeni bir DOCX yükleyerek plana dahil edebilirsiniz.
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {unscheduledArticles.map((art) => (
              <div
                key={art.articleId}
                className="p-3 bg-white border border-[#E7E2D8] rounded-md flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[#1C1917] truncate">{art.title}</div>
                  <div className="text-[11px] text-[#625C56] font-mono tabular-nums">
                    {art.editorialType} · {art.lossAccounting.totalWordsExtracted} kelime
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleAddArticleToPlan(art)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Plana Ekle</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      {pendingTransition && pendingTransitionSummary && (
        <IssuePlannerReviewedTransitionDialog
          planVersion={plan.version}
          pendingTransition={pendingTransition}
          pendingTransitionSummary={pendingTransitionSummary}
          sectionConstraints={sectionConstraints}
          baselineSectionById={baselineSectionById}
          items={items}
          transitionReason={transitionReason}
          transitionConfirmed={transitionConfirmed}
          transitionDialogError={transitionDialogError}
          isSaving={isSaving}
          onChangeTargetSectionId={(targetSectionId) =>
            setPendingTransition({
              ...pendingTransition,
              targetSectionId,
            })
          }
          onChangeTransitionReason={setTransitionReason}
          onChangeTransitionConfirmed={setTransitionConfirmed}
          onClose={closeTransitionDialog}
          onConfirm={() => void handleConfirmReviewedTransition()}
        />
      )}
    </div>
  );
};
