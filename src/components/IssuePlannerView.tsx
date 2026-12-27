import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  Lock,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Unlock,
} from 'lucide-react';
import type {
  AlternativeIssuePlanProposal,
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  LayoutArchetype,
  PlannedSectionSummary,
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
import {
  computeOptimizationDraftFingerprint,
  resolveSelectedCandidate,
  stageCandidatePlanArticles,
} from '../lib/issue-plan-staging.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';

interface StagedCandidateNotice {
  candidateId: string;
  label: string;
  strategy: AlternativeIssuePlanProposal['strategy'];
  deferredArticleIds: string[];
}

function formatSectionBudgetBounds(section: PlannedSectionSummary): string {
  if (section.fixedPageCount !== undefined) {
    return `Sabit ${section.fixedPageCount} s.`;
  }
  if (section.minPageBudget !== undefined && section.maxPageBudget !== undefined) {
    return `${section.minPageBudget}–${section.maxPageBudget} s.`;
  }
  if (section.minPageBudget !== undefined) {
    return `En az ${section.minPageBudget} s.`;
  }
  if (section.maxPageBudget !== undefined) {
    return `En çok ${section.maxPageBudget} s.`;
  }
  return 'Sınırsız';
}

function formatStartPageParity(parity: PlannedSectionSummary['startPageParity']): string {
  if (parity === 'recto') return 'Recto';
  if (parity === 'verso') return 'Verso';
  return 'Serbest';
}

function getCandidateBudgetFitBadge(candidate: AlternativeIssuePlanProposal): {
  label: string;
  className: string;
} {
  if (candidate.fitsTargetBudgetAtMin && candidate.fitsTargetBudgetAtMax) {
    return {
      label: 'Min & Max Bütçeye Sığar',
      className: 'border-[#16A34A] bg-[#F0FDF4] text-[#137A3B]',
    };
  }
  if (candidate.fitsTargetBudgetAtMin) {
    return {
      label: 'Min Sığar · Max Aşar',
      className: 'border-[#D97706] bg-[#FFFBEB] text-[#9A3412]',
    };
  }
  return {
    label: 'Min Bütçeyi Aşar',
    className: 'border-[#DC2626] bg-[#FEF2F2] text-[#991B1B]',
  };
}

type PendingReviewedTransition =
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
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [previewDraftFingerprint, setPreviewDraftFingerprint] = useState<string | null>(null);
  const [previewSnapshotItems, setPreviewSnapshotItems] = useState<IssuePlanArticleItem[] | null>(null);
  const [stagedDraftFingerprint, setStagedDraftFingerprint] = useState<string | null>(null);
  const [stagedCandidate, setStagedCandidate] = useState<StagedCandidateNotice | null>(null);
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
    setPreviewError(null);
    setOptimizationPreview(null);
    setSelectedCandidateId(null);
    setPreviewDraftFingerprint(null);
    setPreviewSnapshotItems(null);
    setStagedDraftFingerprint(null);
    setStagedCandidate(null);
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
      setOptimizationPreview(null);
      setSelectedCandidateId(null);
      setPreviewDraftFingerprint(null);
      setPreviewSnapshotItems(null);
      setStagedDraftFingerprint(null);
      setStagedCandidate(null);
      setSaveMessage(`Sayı planı doğrulandı ve v${savedPlan.version} olarak kaydedildi.`);
    } catch (err) {
      setSaveError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  };

  const currentDraftFingerprint = useMemo(
    () =>
      computeOptimizationDraftFingerprint({
        items,
        targetPageBudget,
        sectionConstraints,
      }),
    [items, targetPageBudget, sectionConstraints]
  );

  const selectedCandidate = useMemo(
    () =>
      optimizationPreview
        ? resolveSelectedCandidate(optimizationPreview, selectedCandidateId)
        : null,
    [optimizationPreview, selectedCandidateId]
  );

  const activePreviewSections =
    selectedCandidate?.sections ?? optimizationPreview?.sections ?? [];
  const activePreviewPlacements =
    selectedCandidate?.placements ?? optimizationPreview?.placements ?? [];

  const isPreviewStale = Boolean(
    optimizationPreview &&
      previewDraftFingerprint !== null &&
      currentDraftFingerprint !== previewDraftFingerprint &&
      currentDraftFingerprint !== stagedDraftFingerprint
  );

  const canStageSelectedCandidate = Boolean(
    optimizationPreview &&
      selectedCandidate &&
      !isPreviewStale &&
      !isBusy &&
      !isSaving &&
      !isPreviewing &&
      !externalPlanChanged &&
      sectionValidationErrors.length === 0 &&
      !pendingTransition
  );

  const handlePreviewOptimization = async () => {
    if (!plan || !onPreviewOptimization) return;
    const fingerprintAtRequest = currentDraftFingerprint;
    const snapshotItemsAtRequest = items;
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
      setSelectedCandidateId(result.candidatePlans[0]?.candidateId ?? null);
      setPreviewDraftFingerprint(fingerprintAtRequest);
      setPreviewSnapshotItems(snapshotItemsAtRequest);
      setStagedDraftFingerprint(null);
    } catch (err) {
      setPreviewError((err as Error).message);
      setOptimizationPreview(null);
      setSelectedCandidateId(null);
      setPreviewDraftFingerprint(null);
      setPreviewSnapshotItems(null);
      setStagedDraftFingerprint(null);
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleStageSelectedCandidate = () => {
    if (!optimizationPreview || !selectedCandidate || !canStageSelectedCandidate) return;
    const sourceItems = previewSnapshotItems ?? items;
    const stagedItems = stageCandidatePlanArticles(selectedCandidate.plan.articles, sourceItems);
    setItems(stagedItems);
    setStagedDraftFingerprint(
      computeOptimizationDraftFingerprint({
        items: stagedItems,
        targetPageBudget,
        sectionConstraints,
      })
    );
    setStagedCandidate({
      candidateId: selectedCandidate.candidateId,
      label: selectedCandidate.label,
      strategy: selectedCandidate.strategy,
      deferredArticleIds: [...selectedCandidate.deferredArticleIds],
    });
    setSaveMessage(null);
    setSaveError(null);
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
      setSelectedCandidateId(null);
      setPreviewDraftFingerprint(null);
      setPreviewSnapshotItems(null);
      setStagedDraftFingerprint(null);
      setStagedCandidate(null);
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
    setSelectedCandidateId(null);
    setPreviewDraftFingerprint(null);
    setPreviewSnapshotItems(null);
    setStagedDraftFingerprint(null);
    setStagedCandidate(null);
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
      {stagedCandidate && (
        <div
          role="status"
          data-testid="staged-candidate-banner"
          className="p-3.5 bg-[#FFFBEB] border border-[#D97706] rounded-md text-xs text-[#7C2D12] space-y-1"
        >
          <div className="font-semibold flex flex-wrap items-center gap-2">
            <span>Aday yerel taslağa aktarıldı: {stagedCandidate.label}</span>
            <span className="font-mono text-[11px] px-1.5 py-0.5 rounded border border-[#D97706] bg-white text-[#7C2D12]">
              {stagedCandidate.strategy}
            </span>
          </div>
          <p>
            Değişiklikler yalnızca yerel taslaktadır; kalıcı olarak kaydetmek için{' '}
            <strong>Doğrula ve Kaydet</strong> düğmesini kullanın veya{' '}
            <strong>Taslağı bırak</strong> ile kayıtlı plana dönün.
            {stagedCandidate.deferredArticleIds.length > 0 && (
              <>
                {' '}
                Ertelenen {stagedCandidate.deferredArticleIds.length} makale planlanmamış makaleler listesine alındı.
              </>
            )}
          </p>
          <p className="text-[11px] text-[#57534E]">
            Kanıt sınıfı: <code className="font-mono">heuristic-unmeasured</code> ·{' '}
            <code className="font-mono">nativeLayoutVerified: false</code> ·{' '}
            <code className="font-mono">humanApprovalRequired: true</code>
          </p>
        </div>
      )}

      {/* Dry-Run Whole-Issue & Budget Optimization Preview Panel */}
      {(previewError || optimizationPreview) && (
        <section
          aria-labelledby="optimization-preview-heading"
          className="space-y-4 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
            <div>
              <h2 id="optimization-preview-heading" className="text-sm font-semibold text-[#1C1917]">
                Bütün Sayı Yerleşim ve Bütçe Önizlemesi (Dry-Run)
              </h2>
              <p className="text-xs text-[#57534E] mt-0.5">
                Salt-okunur taslak önizlemesi — kaydedilmiş plan değiştirilmedi. Tüm sayfa tahminleri{' '}
                <code className="font-mono text-[11px]">heuristic-unmeasured</code> sınıfındadır;{' '}
                <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> ·{' '}
                <code className="font-mono text-[11px]">humanApprovalRequired: true</code>.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setOptimizationPreview(null);
                setPreviewError(null);
                setSelectedCandidateId(null);
                setPreviewDraftFingerprint(null);
                setPreviewSnapshotItems(null);
                setStagedDraftFingerprint(null);
              }}
              className="self-start sm:self-auto px-2.5 py-1 text-xs text-[#57534E] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded"
            >
              Önizlemeyi Kapat
            </button>
          </div>

          {previewError && (
            <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626]">
              Önizleme Hatası: {previewError}
            </div>
          )}

          {optimizationPreview && (
            <div className="space-y-4">
              {isPreviewStale && (
                <div
                  role="alert"
                  data-testid="optimization-preview-stale-warning"
                  className="p-3 bg-[#FFFBEB] border border-[#D97706] rounded text-xs text-[#7C2D12] flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">Önizleme güncel değil</div>
                    <p className="mt-0.5">
                      Makale listesi, sayfa bütçesi veya bölüm kısıtları önizlemeden sonra değişti. Adayı taslağa aktarmadan önce{' '}
                      <strong>Bütçe ve Yerleşim Önizle</strong> düğmesini yeniden çalıştırın.
                    </p>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
                <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                  <div className="text-[#625C56]">Sezgisel Toplam</div>
                  <div className="font-mono font-semibold text-[#1C1917] mt-1">
                    {optimizationPreview.budgetReport.totalMinPages} – {optimizationPreview.budgetReport.totalMaxPages} s.
                  </div>
                </div>
                <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                  <div className="text-[#625C56]">Hedef Bütçe</div>
                  <div className="font-mono font-semibold text-[#1C1917] mt-1">
                    {optimizationPreview.budgetReport.targetPageBudget} s.
                  </div>
                </div>
                <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                  <div className="text-[#625C56]">Parite Boşluğu</div>
                  <div className="font-mono font-semibold text-[#1C1917] mt-1">
                    {optimizationPreview.budgetReport.totalParityPaddingPages} s.
                  </div>
                </div>
                <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                  <div className="text-[#625C56]">Kalan Bütçe (Min)</div>
                  <div className="font-mono font-semibold text-[#1C1917] mt-1">
                    {optimizationPreview.budgetReport.remainingMinBudgetPages} s.
                  </div>
                </div>
                <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                  <div className="text-[#625C56]">Bütçe Durumu</div>
                  <div className={`font-semibold mt-1 ${optimizationPreview.budgetReport.feasible ? 'text-[#137A3B]' : 'text-[#DC2626]'}`}>
                    {optimizationPreview.budgetReport.feasible ? 'Uygun (Sezgisel)' : 'Çakışma / Aşım'}
                  </div>
                </div>
              </div>

              {optimizationPreview.budgetReport.diagnostics.length > 0 && (
                <div className="p-3 bg-white border border-[#D97706] rounded text-xs space-y-1">
                  <div className="font-semibold text-[#7C2D12]">
                    Kısıt ve Bütçe Tanıları ({optimizationPreview.budgetReport.diagnostics.length})
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-[#57534E]">
                    {optimizationPreview.budgetReport.diagnostics.map((diag, index) => (
                      <li key={`${diag.code}-${index}`}>
                        <span className="font-mono text-[11px] font-semibold text-[#1C1917]">[{diag.code}]</span>{' '}
                        {diag.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {optimizationPreview.candidatePlans.length > 0 && (
                <div className="space-y-3" data-testid="candidate-plans-section">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                        Aday Plan Önerileri ({optimizationPreview.candidatePlans.length})
                      </h3>
                      <p className="text-[11px] text-[#625C56] mt-0.5">
                        Aday seçimi bölüm özetini ve yerleşim tablosunu anında günceller; taslağa aktarma işlemi veritabanına kaydetmez.
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={!canStageSelectedCandidate}
                      onClick={handleStageSelectedCandidate}
                      className="self-start sm:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Seçili Adayı Taslağa Aktar</span>
                    </button>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                    {optimizationPreview.candidatePlans.map((candidate) => {
                      const isSelected = selectedCandidate?.candidateId === candidate.candidateId;
                      const budgetBadge = getCandidateBudgetFitBadge(candidate);
                      return (
                        <button
                          key={candidate.candidateId}
                          type="button"
                          aria-pressed={isSelected}
                          data-testid={`candidate-card-${candidate.strategy}`}
                          onClick={() => setSelectedCandidateId(candidate.candidateId)}
                          className={`text-left p-3.5 rounded-md border transition-colors flex flex-col gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${
                            isSelected
                              ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]'
                              : 'border-[#D6CEBE] bg-white hover:bg-[#F3EFE6]/60'
                          }`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <span className="text-xs font-semibold text-[#1C1917] leading-snug">
                              {candidate.label}
                            </span>
                            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] text-[#57534E]">
                              {candidate.strategy}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            <span className="font-mono font-semibold text-[#1C1917] tabular-nums">
                              {candidate.totalMinPages} – {candidate.totalMaxPages} s.
                            </span>
                            <span className={`px-1.5 py-0.5 rounded border font-medium ${budgetBadge.className}`}>
                              {budgetBadge.label}
                            </span>
                          </div>

                          <p className="text-[11px] text-[#57534E] leading-relaxed">
                            {candidate.explanation}
                          </p>

                          {candidate.resolvedViolationCodes.length > 0 && (
                            <div className="space-y-1">
                              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#137A3B]">
                                Çözülen İhlaller
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {candidate.resolvedViolationCodes.map((code) => (
                                  <span
                                    key={code}
                                    className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-[#16A34A] bg-[#F0FDF4] text-[#137A3B]"
                                  >
                                    {code}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {candidate.deferredArticleIds.length > 0 && (
                            <div className="space-y-1 rounded border border-[#D97706] bg-[#FFFBEB] p-2">
                              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#7C2D12]">
                                Ertelenen Makaleler ({candidate.deferredArticleIds.length})
                              </div>
                              <ul className="list-disc list-inside text-[11px] text-[#7C2D12] space-y-0.5">
                                {candidate.deferredArticleIds.map((deferredId) => {
                                  const deferredArticle = articleById.get(deferredId);
                                  return (
                                    <li key={deferredId}>
                                      {deferredArticle ? `${deferredArticle.title} (${deferredId})` : deferredId}
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          )}

                          {candidate.tradeoffs.length > 0 && (
                            <div className="space-y-1 mt-auto pt-1 border-t border-[#E7E2D8]">
                              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#625C56]">
                                Ödünleşimler
                              </div>
                              <ul className="list-disc list-inside text-[11px] text-[#57534E] space-y-0.5">
                                {candidate.tradeoffs.map((tradeoff, idx) => (
                                  <li key={idx}>{tradeoff}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {activePreviewSections.length > 0 && (
                <div className="space-y-1.5" data-testid="preview-section-summary">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                      Bölüm Özeti ({activePreviewSections.length} Bölüm)
                    </h3>
                    {selectedCandidate && (
                      <span className="font-mono text-[11px] text-[#625C56]">
                        Aday: {selectedCandidate.strategy}
                      </span>
                    )}
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Aday bölüm özeti tablosu"
                    className="overflow-x-auto bg-white border border-[#E7E2D8] rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                          <th scope="col" className="py-2 px-3 font-semibold">Bölüm</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Makale</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Min Aralık</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Max Aralık</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Parite</th>
                          <th scope="col" className="py-2 px-3 font-semibold">Kilit</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Bütçe Sınırı</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8]">
                        {activePreviewSections.map((section) => (
                          <tr key={section.sectionId}>
                            <td className="py-2 px-3 font-medium text-[#1C1917]">
                              {section.sectionLabel}
                              {section.lockedStartPage !== undefined && (
                                <span className="ml-1.5 font-mono text-[10px] text-[#625C56]">
                                  (başlangıç s.{section.lockedStartPage})
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-[#1C1917]">
                              {section.articleIds.length}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right">
                              s.{section.startPageMin}–{section.endPageMin}{' '}
                              <span className="text-[#625C56]">({section.estimatedMinPages} s.)</span>
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right">
                              s.{section.startPageMax}–{section.endPageMax}{' '}
                              <span className="text-[#625C56]">({section.estimatedMaxPages} s.)</span>
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right">
                              +{section.parityPaddingPages}{' '}
                              <span className="text-[#625C56]">({formatStartPageParity(section.startPageParity)})</span>
                            </td>
                            <td className="py-2 px-3">
                              {section.locked ? (
                                <span className="inline-flex items-center gap-1 text-[#9A3412] font-medium">
                                  <Lock className="w-3 h-3" />
                                  Kilitli
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-[#57534E]">
                                  <Unlock className="w-3 h-3" />
                                  Açık
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-[#57534E]">
                              {formatSectionBudgetBounds(section)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {activePreviewPlacements.length > 0 && (
                <div className="space-y-1.5" data-testid="preview-placements-table">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                      Yerleşim Sırası ({activePreviewPlacements.length} Makale)
                    </h3>
                    {selectedCandidate && (
                      <span className="font-mono text-[11px] text-[#625C56]">
                        {selectedCandidate.totalMinPages} – {selectedCandidate.totalMaxPages} s.
                      </span>
                    )}
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Aday yerleşim sırası tablosu"
                    className="overflow-x-auto bg-white border border-[#E7E2D8] rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                          <th scope="col" className="py-2 px-3 font-semibold">Sıra</th>
                          <th scope="col" className="py-2 px-3 font-semibold">Makale</th>
                          <th scope="col" className="py-2 px-3 font-semibold">Bölüm</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Min Aralık</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Max Aralık</th>
                          <th scope="col" className="py-2 px-3 font-semibold text-right">Parite</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8]">
                        {activePreviewPlacements.map((placement) => (
                          <tr key={placement.articleId}>
                            <td className="py-2 px-3 font-mono tabular-nums">#{placement.position}</td>
                            <td className="py-2 px-3 font-medium text-[#1C1917]">
                              {articleById.get(placement.articleId)?.title ?? placement.articleId}
                            </td>
                            <td className="py-2 px-3 text-[#57534E]">{placement.sectionLabel}</td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right">
                              s.{placement.startPageMin}–{placement.endPageMin}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right">
                              s.{placement.startPageMax}–{placement.endPageMax}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right">
                              +{placement.parityPaddingBeforeMin}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      <section aria-labelledby="section-constraints-heading" className="space-y-4 rounded-md border border-[#D6CEBE] bg-white p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 id="section-constraints-heading" className="text-sm font-semibold text-[#1C1917]">Editoryal bölüm kısıtları</h2>
            <p className="mt-1 max-w-3xl text-xs leading-relaxed text-[#57534E]">Bölüm kimlikleri sabittir; ad değişikliği kimliği değiştirmez. Kilit, başlangıç sayfası, recto/verso ve sayfa bütçeleri planlama için zorunlu koşullardır. Sayfa tahminleri ölçülmemiştir ve gerçek InDesign taşmasını göstermez.</p>
          </div>
          <button type="button" onClick={handleAddSection} disabled={isBusy || isSaving || externalPlanChanged} className="shrink-0 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-50">Bölüm kısıtı ekle</button>
        </div>
        {sectionConstraints.length === 0 ? (
          <p className="rounded border border-dashed border-[#D6CEBE] p-3 text-xs text-[#625C56]">Bu plan için kalıcı bölüm kısıtı yok. Var olan bölüm etiketleri eski planlardan gelir; kısıt eklemeden bölüm kimliği veya kilit varsayılmaz.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {sectionConstraints.slice().sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0)).map((section) => {
              const baselineSection = baselineSectionById.get(section.sectionId);
              const isPersistedSection = Boolean(baselineSection);
              const isLockedForTransition = Boolean(section.locked) || Boolean(baselineSection?.locked);
              return (
              <fieldset key={section.sectionId} className="min-w-0 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3" aria-label={`${section.sectionLabel} bölüm kısıtları`}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <legend className="max-w-[60%] truncate text-xs font-semibold text-[#1C1917]">{section.sectionLabel}</legend>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-[#57534E]">
                      <input type="checkbox" checked={section.locked ?? false} onChange={(event) => updateSection(section.sectionId, { locked: event.target.checked })} aria-label={`${section.sectionLabel} bölümünü kilitle`} className="accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                      Bölümü kilitle
                    </label>
                    {!isPersistedSection ? (
                      <button
                        type="button"
                        disabled={isBusy || isSaving}
                        onClick={() => handleRemoveDraftSection(section.sectionId)}
                        aria-label={`Taslak kısıtı kaldır: ${section.sectionLabel}`}
                        className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-medium text-[#991B1B] hover:bg-[#FEE2E2] disabled:opacity-50"
                      >
                        Taslak kısıtı kaldır
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isLockedForTransition || isBusy || isSaving || externalPlanChanged}
                        title={isLockedForTransition ? 'Kilitli bölümü kaldırmadan önce kilidi açıp kaydedin.' : undefined}
                        onClick={() => openRemovePersistedSectionDialog(section.sectionId)}
                        aria-label={`Bölümü kaldır (İncelemeli): ${section.sectionLabel}`}
                        className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-medium text-[#991B1B] hover:bg-[#FEE2E2] disabled:opacity-50"
                      >
                        Bölümü kaldır (İncelemeli)
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="text-[11px] font-medium text-[#57534E]">Bölüm adı
                    <input type="text" value={section.sectionLabel} disabled={section.locked || isBusy || isSaving} onChange={(event) => {
                      const sectionLabel = event.target.value;
                      updateSection(section.sectionId, { sectionLabel });
                      setItems((previous) => previous.map((item) => item.sectionId === section.sectionId ? { ...item, sectionLabel } : item));
                    }} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">Bölüm sırası
                    <input type="number" min="0" step="1" value={section.orderIndex ?? 0} disabled={section.locked || isBusy || isSaving} onChange={(event) => updateSection(section.sectionId, { orderIndex: Number(event.target.value) })} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">Sabit başlangıç sayfası
                    <input type="number" min="1" max={targetPageBudget} value={section.lockedStartPage ?? ''} disabled={section.locked || isBusy || isSaving} onChange={(event) => {
                      updateOptionalSectionNumber(section.sectionId, 'lockedStartPage', event.target.value);
                    }} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                  </label>
                  <label className="text-[11px] font-medium text-[#57534E]">Başlangıç yüzü
                    <select value={section.startPageParity ?? 'any'} disabled={section.locked || isBusy || isSaving} onChange={(event) => updateSection(section.sectionId, { startPageParity: event.target.value as IssueSectionConstraint['startPageParity'] })} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]">
                      <option value="any">Kısıt yok</option><option value="recto">Recto (sağ sayfa)</option><option value="verso">Verso (sol sayfa)</option>
                    </select>
                  </label>
                  {([
                    ['fixedPageCount', 'Sabit sayfa sayısı'],
                    ['minPageBudget', 'En az sayfa'],
                    ['maxPageBudget', 'En çok sayfa'],
                  ] as const).map(([field, label]) => (
                    <label key={field} className="text-[11px] font-medium text-[#57534E]">{label}
                      <input type="number" min="1" value={section[field] ?? ''} disabled={section.locked || isBusy || isSaving} onChange={(event) => {
                        updateOptionalSectionNumber(section.sectionId, field, event.target.value);
                      }} className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                    </label>
                  ))}
                </div>
                <p className="mt-2 break-all text-[10px] font-mono text-[#78716C]">Sabit bölüm kimliği: {section.sectionId}</p>
              </fieldset>
              );
            })}
          </div>
        )}
      </section>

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
                {items.map((item, idx) => {
                  const art = articleById.get(item.articleId);
                  const currentIdml = item.targetIssueFileId
                    ? idmlReports[item.targetIssueFileId]
                    : idmlReportList[0];

                  return (
                    <tr key={item.articleId} className="hover:bg-[#FBF9F5]">
                      <td className="py-3 px-3 font-mono tabular-nums font-semibold text-[#1C1917] align-top whitespace-nowrap">
                        #{item.position}
                        {item.locked && <span className="ml-1.5 text-[#9A3412]">[Kilitli]</span>}
                      </td>
                      <td className="py-3 px-3 align-top max-w-xs">
                        <input
                          type="text"
                          value={item.sectionLabel}
                          aria-label={`Bölüm etiketi sıra ${item.position}`}
                          disabled={Boolean(sectionConstraints.find((section) => section.sectionId === item.sectionId)?.locked) || isBusy || isSaving}
                          onChange={(e) => handleArticleSectionLabelChange(idx, e.target.value)}
                          className="mb-0.5 w-full border-b border-transparent bg-transparent text-[11px] font-medium text-[#9A3412] hover:border-[#D6CEBE] focus:border-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
                        />
                        {sectionConstraints.length > 0 && (() => {
                          const baselineSectionId = baselineArticleSectionIdById.get(item.articleId);
                          const isPersistedMembership = Boolean(baselineSectionId);
                          const currentSection = sectionConstraints.find((section) => section.sectionId === item.sectionId);
                          const baselineCurrentSection = baselineSectionId ? baselineSectionById.get(baselineSectionId) : undefined;
                          const isMembershipLocked = Boolean(currentSection?.locked) || Boolean(baselineCurrentSection?.locked);
                          return (
                            <div className="mb-1">
                              <label className="block text-[10px] text-[#625C56]">Kalıcı bölüm kimliği
                                <select
                                  value={item.sectionId ?? ''}
                                  disabled={item.locked || isPersistedMembership || Boolean(currentSection?.locked) || isBusy || isSaving}
                                  title={isPersistedMembership ? 'Kaydedilmiş üyeliği değiştirmek için ayrı bir bölüm geçişi incelemesi gerekir.' : undefined}
                                  aria-label={`Bölüm kimliği sıra ${item.position}`}
                                  onChange={(event) => handleArticleSectionChange(idx, event.target.value)}
                                  className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
                                >
                                  <option value="">Bölüme atanmamış</option>
                                  {sectionConstraints.map((section) => <option key={section.sectionId} value={section.sectionId} disabled={section.locked}>{section.orderIndex ?? 0}. {section.sectionLabel}{section.locked ? ' · kilitli' : ''}</option>)}
                                </select>
                              </label>
                              {isPersistedMembership && (
                                <button
                                  type="button"
                                  disabled={item.locked || isMembershipLocked || isBusy || isSaving || externalPlanChanged}
                                  title={isMembershipLocked ? 'Kilitli bölüm üyeliğini değiştirmeden önce bölüm kilidini açıp kaydedin.' : undefined}
                                  onClick={() => openReassignMembershipDialog(item.articleId)}
                                  className="mt-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-0.5 text-[10px] font-medium text-[#9A3412] hover:bg-[#F3EFE6] disabled:opacity-50"
                                >
                                  Üyeliği değiştir (İncelemeli)
                                </button>
                              )}
                            </div>
                          );
                        })()}
                        <div className="font-semibold text-[#1C1917] text-sm">
                          {art?.title ?? item.articleId}
                        </div>
                        <div className="text-[11px] text-[#625C56] font-mono tabular-nums mt-0.5">
                          ID: {item.articleId} · {art?.lossAccounting.totalWordsExtracted ?? 0} kelime
                        </div>
                      </td>

                      {/* Archetype Candidate Selector */}
                      <td className="py-3 px-3 align-top">
                        <select
                          aria-label={`Mizanpaj arketipi seçimi sıra ${item.position}`}
                          value={item.archetypeCandidates[0] ?? UNASSIGNED_ARCHETYPE_ID}
                          onChange={(e) => handleArchetypeChange(idx, e.target.value)}
                          className="w-full max-w-[230px] px-2.5 py-1.5 text-xs bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917]"
                        >
                          <option value={UNASSIGNED_ARCHETYPE_ID}>
                            — Henüz Arketip Atanmadı ({UNASSIGNED_ARCHETYPE_ID}) —
                          </option>
                          {archetypes.map((arch) => (
                            <option key={arch.archetypeId} value={arch.archetypeId}>
                              {arch.label} ({arch.status === 'sample-only' ? 'Örnek' : arch.contentRole})
                            </option>
                          ))}
                        </select>
                      </td>

                      {/* Optional Target IDML Story Binding */}
                      <td className="py-3 px-3 align-top">
                        {currentIdml ? (
                          <>
                          <select
                            aria-label={`Hedef IDML öykü bağlantısı sıra ${item.position}`}
                            value={
                              item.targetIssueFileId && item.targetStoryId
                                ? `${item.targetIssueFileId}::${item.targetStoryId}`
                                : ''
                            }
                            onChange={(e) => {
                              const val = e.target.value;
                              if (!val) {
                                handleStoryBindingChange(idx, null, null);
                              } else {
                                const [fid, sid] = val.split('::');
                                handleStoryBindingChange(idx, fid, sid);
                              }
                            }}
                            className="w-full max-w-[230px] px-2.5 py-1.5 text-xs font-mono bg-[#FBF9F5] border border-[#D6CEBE] rounded text-[#1C1917]"
                          >
                            <option value="">— Bağlantı atanmadı —</option>
                            {idmlReportList.map((rep) =>
                              rep.stories.map((st) => (
                                <option
                                  key={`${rep.fileId}::${st.storyId}`}
                                  value={`${rep.fileId}::${st.storyId}`}
                                >
                                  {rep.fileName.slice(0, 16)} · Story {st.storyId}{' '}
                                  {st.storyContext === 'master-spread-only'
                                    ? '(KALIP SAYFA / Master - Reddedilir!)'
                                    : !st.isActive
                                    ? '(YETİM - Reddedilir!)'
                                    : st.editSafety === 'unsupported-read-only'
                                    ? '(SALT-OKUNUR - Reddedilir!)'
                                    : '(Aktif · Güvenli)'}
                                </option>
                              ))
                            )}
                          </select>
                          {item.targetIssueFileId && item.targetStoryId && (() => {
                            const report = idmlReports[item.targetIssueFileId];
                            const story = report?.stories.find((candidate) => candidate.storyId === item.targetStoryId);
                            const confirmable = story?.isActive === true && story.storyContext === 'document-active' && story.editSafety === 'safe-editable';
                            const targetFrame = story?.referencedByFrameIds.map((frameId) => report?.textFrames.find((frame) => frame.frameId === frameId)).find((frame) => Boolean(frame && report?.spreads.some((spread) => spread.spreadId === frame.spreadId)));
                            const targetSpreadId = targetFrame?.spreadId ?? story?.referencedOnSpreadIds.find((spreadId) => report?.spreads.some((spread) => spread.spreadId === spreadId));
                            return (
                              <>
                                <label className="mt-2 flex items-start gap-2 text-[11px] leading-relaxed text-[#57534E]">
                                  <input type="checkbox" disabled={!confirmable} checked={item.bindingStatus === 'confirmed'} onChange={(event) => setItems((prev) => prev.map((candidate, itemIndex) => itemIndex === idx ? { ...candidate, bindingStatus: event.target.checked ? 'confirmed' : 'inferred' } : candidate))} className="mt-0.5 accent-[#9A3412]" />
                                  <span>{confirmable ? 'Bu makalenin bu etkin Story bağlantısını onaylıyorum.' : 'Etkin ve desteklenen Story seçilmeden bağlantı onaylanamaz.'}</span>
                                </label>
                                {onOpenLayoutSelection && report && story && targetSpreadId && (
                                  <>
                                    <button type="button" disabled={hasUnsavedPlanChanges} aria-label={`Öykü akışını ve Story hedefini mizanpajda incele: ${art?.title ?? item.articleId}`} onClick={() => onOpenLayoutSelection({ fileId: report.fileId, spreadId: targetSpreadId, ...(targetFrame ? { frameId: targetFrame.frameId } : {}), ...(confirmable ? { storyId: story.storyId } : {}), articleId: item.articleId })} className="mt-2 rounded border border-[#D6CEBE] px-2 py-1 text-[11px] text-[#9A3412] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50">Öykü akışını ve Story hedefini mizanpajda incele</button>
                                    {hasUnsavedPlanChanges && <span className="mt-1 block text-[10px] text-[#7C2D12]" role="status">Güncel taslakla incelemek için önce sayı planını kaydedin.</span>}
                                  </>
                                )}
                              </>
                            );
                          })()}
                          </>
                        ) : (
                          <span className="text-[#625C56]">IDML yok</span>
                        )}
                      </td>

                      {/* Heuristic Page Range Estimate */}
                      <td className="py-3 px-3 font-mono tabular-nums text-right align-top whitespace-nowrap">
                        <div className="font-semibold text-[#1C1917]">
                          {item.estimatedPages.min} – {item.estimatedPages.max} sayfa
                        </div>
                        <div className="text-[11px] text-[#625C56]">{item.estimatedPages.source}</div>
                      </td>

                      {/* Reorder / Lock / Delete Actions */}
                      <td className="py-3 px-3 text-right align-top whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={idx === 0 || item.locked}
                            onClick={() => handleMoveItem(idx, -1)}
                            aria-label={`${art?.title ?? item.articleId} yukarı taşı`}
                            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF] disabled:opacity-40"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === items.length - 1 || item.locked}
                            onClick={() => handleMoveItem(idx, 1)}
                            aria-label={`${art?.title ?? item.articleId} aşağı taşı`}
                            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF] disabled:opacity-40"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleToggleLock(idx)}
                            aria-label={`${art?.title ?? item.articleId} kilitle veya kilidi aç`}
                            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#EBE6DF]"
                          >
                            {item.locked ? (
                              <Lock className="w-3.5 h-3.5 text-[#9A3412]" />
                            ) : (
                              <Unlock className="w-3.5 h-3.5 text-[#57534E]" />
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={item.locked || Boolean(sectionConstraints.find((section) => section.sectionId === item.sectionId)?.locked)}
                            onClick={() => handleRemoveItem(idx)}
                            aria-label={`${art?.title ?? item.articleId} plandan çıkar`}
                            className="p-1.5 rounded border border-[#E7E2D8] hover:bg-[#FEE2E2] text-[#DC2626] disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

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
      {/* Reviewed Persisted Section Transition Dialog */}
      {pendingTransition && pendingTransitionSummary && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reviewed-transition-dialog-title"
        >
          <div className="w-full max-w-xl rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-5 shadow-lg space-y-4">
            <div className="border-b border-[#E7E2D8] pb-3">
              <h2 id="reviewed-transition-dialog-title" className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                {pendingTransition.kind === 'remove-section'
                  ? 'İncelemeli Bölüm Kaldırma Onayı'
                  : 'İncelemeli Bölüm Üyeliği Değişikliği Onayı'}
              </h2>
              <p className="mt-1 text-xs text-[#57534E]">
                Kalıcı bölüm geçişi denetim kaydına yazılır. Plan onaylıysa durumu otomatik olarak{' '}
                <code className="font-mono text-[11px]">proposed</code> düzeyine düşürülür; Story Flow yeniden eşleştirmesi ayrı inceleme adımıdır.
              </p>
            </div>

            <div className="space-y-3 text-xs">
              {pendingTransition.kind === 'remove-section' ? (
                <label className="block font-medium text-[#57534E]">
                  Kaldırılan bölümdeki makalelerin hedefi
                  <select
                    value={pendingTransition.targetSectionId}
                    onChange={(event) =>
                      setPendingTransition({
                        ...pendingTransition,
                        targetSectionId: event.target.value,
                      })
                    }
                    className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
                  >
                    <option value="">Bölümden çıkar (atanmamış bırak)</option>
                    {sectionConstraints
                      .filter(
                        (section) =>
                          section.sectionId !== pendingTransition.sectionId &&
                          !section.locked &&
                          !baselineSectionById.get(section.sectionId)?.locked
                      )
                      .map((section) => (
                        <option key={section.sectionId} value={section.sectionId}>
                          {section.sectionLabel} ({section.sectionId})
                        </option>
                      ))}
                  </select>
                </label>
              ) : (
                <label className="block font-medium text-[#57534E]">
                  Yeni hedef bölüm
                  <select
                    value={pendingTransition.targetSectionId}
                    onChange={(event) =>
                      setPendingTransition({
                        ...pendingTransition,
                        targetSectionId: event.target.value,
                      })
                    }
                    className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
                  >
                    <option value="">Bölüme atanmamış</option>
                    {sectionConstraints
                      .filter(
                        (section) =>
                          section.sectionId !== items.find((i) => i.articleId === pendingTransition.articleId)?.sectionId &&
                          !section.locked &&
                          !baselineSectionById.get(section.sectionId)?.locked
                      )
                      .map((section) => (
                        <option key={section.sectionId} value={section.sectionId}>
                          {section.sectionLabel} ({section.sectionId})
                        </option>
                      ))}
                  </select>
                </label>
              )}

              <div className="rounded border border-[#E7E2D8] bg-white p-3 space-y-2">
                <div>
                  <span className="font-semibold text-[#1C1917]">Etkilenen kalıcı bölümler:</span>
                  <ul className="mt-1 list-disc list-inside font-mono text-[11px] text-[#57534E]">
                    {pendingTransitionSummary.affectedSectionIds.map((sectionId) => {
                      const label =
                        baselineSectionById.get(sectionId)?.sectionLabel ??
                        sectionConstraints.find((s) => s.sectionId === sectionId)?.sectionLabel ??
                        sectionId;
                      return (
                        <li key={sectionId}>
                          {label} ({sectionId})
                        </li>
                      );
                    })}
                  </ul>
                </div>
                <div>
                  <span className="font-semibold text-[#1C1917]">Değişen makale üyelikleri:</span>
                  <ul className="mt-1 list-disc list-inside text-[#57534E]">
                    {pendingTransitionSummary.changedArticles.map((change) => (
                      <li key={change.articleId}>
                        <span className="font-medium text-[#1C1917]">{change.title}</span>:{' '}
                        <code className="font-mono text-[11px]">{change.fromSectionId ?? 'atanmamış'}</code> →{' '}
                        <code className="font-mono text-[11px]">{change.toSectionId ?? 'atanmamış'}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              {pendingTransitionSummary.emptyRemainingSections.length > 0 && (
                <div role="alert" className="rounded border border-[#D97706] bg-[#FFFBEB] p-2.5 text-[#92400E]">
                  Bu işlem şu kalıcı bölümü üyesiz bırakır:{' '}
                  {pendingTransitionSummary.emptyRemainingSections.map((s) => s.sectionLabel).join(', ')}. Bölümü
                  emekliye ayırmak için &ldquo;Bölümü kaldır (İncelemeli)&rdquo; düğmesini kullanın.
                </div>
              )}

              <label className="block font-medium text-[#57534E]">
                İnceleme gerekçesi (zorunlu)
                <textarea
                  rows={2}
                  value={transitionReason}
                  onChange={(event) => setTransitionReason(event.target.value)}
                  placeholder="Örn: Dosya bölümü yeni sayı kurgusunda birleştirildi."
                  className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
                />
              </label>

              <label className="flex items-start gap-2 text-xs text-[#1C1917]">
                <input
                  type="checkbox"
                  checked={transitionConfirmed}
                  onChange={(event) => setTransitionConfirmed(event.target.checked)}
                  className="mt-0.5 accent-[#9A3412]"
                />
                <span>
                  Etkilenen kalıcı bölüm geçişini, sürüm denetimini (v{plan.version}) ve denetim kaydının yazılmasını
                  onaylıyorum.
                </span>
              </label>

              {transitionDialogError && (
                <div role="alert" className="rounded border border-[#DC2626] bg-white p-2.5 text-[#DC2626]">
                  {transitionDialogError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E7E2D8]">
              <button
                type="button"
                disabled={isSaving}
                onClick={closeTransitionDialog}
                className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md"
              >
                İptal
              </button>
              <button
                type="button"
                disabled={
                  isSaving ||
                  !transitionConfirmed ||
                  !transitionReason.trim() ||
                  pendingTransitionSummary.emptyRemainingSections.length > 0 ||
                  pendingTransitionSummary.affectedSectionIds.length === 0
                }
                onClick={() => void handleConfirmReviewedTransition()}
                className="px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md disabled:opacity-50"
              >
                {isSaving ? 'Kaydediliyor…' : 'İncelemeli Geçişi Kaydet'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
