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
  SlidersHorizontal,
  Trash2,
  Unlock,
} from 'lucide-react';
import {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  LayoutArchetype,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  estimateHeuristicPageRange,
  UNASSIGNED_ARCHETYPE_ID,
} from '../../packages/issue-planner/src/index.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';
import type {
  IssuePlanOptimizePreviewRequest,
  IssuePlanOptimizePreviewResponse,
} from '../lib/api.ts';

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
    }
  ) => Promise<{ warnings: string[]; plan?: VersionedIssuePlan }>;
  onPreviewOptimization?: (
    payload: IssuePlanOptimizePreviewRequest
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
  const [previewResult, setPreviewResult] = useState<IssuePlanOptimizePreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [previewDraftSignature, setPreviewDraftSignature] = useState<string | null>(null);
  const baselineRef = useRef<VersionedIssuePlan | null>(plan);

  const persistedSectionIds = new Set(
    (baselineRef.current?.sectionConstraints ?? []).map((section) => section.sectionId)
  );
  const persistedArticleSectionIds = new Map(
    (baselineRef.current?.articles ?? [])
      .filter((article) => Boolean(article.sectionId))
      .map((article) => [article.articleId, article.sectionId!])
  );
  const currentDraftSignature = JSON.stringify({
    issueTitle,
    issueNumber,
    targetPageBudget,
    items,
    sectionConstraints,
  });
  const isPreviewStale = Boolean(
    previewResult && previewDraftSignature !== null && previewDraftSignature !== currentDraftSignature
  );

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
    setPreviewResult(null);
    setPreviewError(null);
    setPreviewDraftSignature(null);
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
    if (isBusy || isSaving || persistedSectionIds.has(sectionId)) return;
    const nextConstraints = sectionConstraints.filter((section) => section.sectionId !== sectionId);
    setSectionConstraints(nextConstraints);
    setItems((previous) => previous.map((item) =>
      item.sectionId === sectionId ? { ...item, sectionId: undefined } : item
    ));
    if (nextConstraints.length === 0 && baselineRef.current?.sectionConstraints === undefined) {
      setSectionConstraintsTouched(false);
    }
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
    const currentItem = items[index];
    if (persistedArticleSectionIds.has(currentItem.articleId)) return;
    const destination = sectionConstraints.find((section) => section.sectionId === sectionId);
    const currentId = currentItem.sectionId;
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
      const signature = currentDraftSignature;
      const result = await onPreviewOptimization({
        planId: plan.planId,
        expectedVersion: plan.version,
        issueTitle: issueTitle || plan.issueTitle,
        issueNumber: issueNumber || plan.issueNumber,
        targetPageBudget,
        articles: items,
        ...(sectionConstraints.length > 0 ? { sectionConstraints } : {}),
      });
      setPreviewResult(result);
      setPreviewDraftSignature(signature);
    } catch (err) {
      setPreviewError((err as Error).message);
      setPreviewResult(null);
      setPreviewDraftSignature(null);
    } finally {
      setIsPreviewing(false);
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
    setSaveMessage(null);
    setPreviewResult(null);
    setPreviewError(null);
    setPreviewDraftSignature(null);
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
          {hasUnsavedPlanChanges && (
            <button
              type="button"
              disabled={isBusy || isSaving}
              onClick={reloadCurrentPlan}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#7C2D12] border border-[#D97706] bg-[#FFFBEB] hover:bg-[#FEF3C7] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Taslağı bırak</span>
            </button>
          )}

          {onPreviewOptimization && (
            <button
              type="button"
              disabled={isBusy || isSaving || isPreviewing || items.length === 0}
              onClick={() => void handlePreviewOptimization()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] bg-[#FBF9F5] hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>{isPreviewing ? 'Önizleniyor…' : 'Optimizasyon Önizle'}</span>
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
              const isPersistedSection = persistedSectionIds.has(section.sectionId);
              return (
              <fieldset key={section.sectionId} className="min-w-0 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3" aria-label={`${section.sectionLabel} bölüm kısıtları`}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <legend className="max-w-[60%] truncate text-xs font-semibold text-[#1C1917]">{section.sectionLabel}</legend>
                  <div className="flex items-center gap-2">
                    {!isPersistedSection && (
                      <button
                        type="button"
                        disabled={isBusy || isSaving}
                        onClick={() => handleRemoveDraftSection(section.sectionId)}
                        aria-label={`${section.sectionLabel} taslak bölümünü kaldır`}
                        className="inline-flex items-center gap-1 rounded border border-[#FCA5A5] bg-white px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEE2E2] disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Taslak bölümü kaldır</span>
                      </button>
                    )}
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-[#57534E]">
                      <input type="checkbox" checked={section.locked ?? false} onChange={(event) => updateSection(section.sectionId, { locked: event.target.checked })} aria-label={`${section.sectionLabel} bölümünü kilitle`} className="accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" />
                      Bölümü kilitle
                    </label>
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

      {/* Read-Only Optimizer Preview Panel */}
      {(previewError || previewResult) && (
        <section
          aria-labelledby="optimizer-preview-heading"
          className="space-y-4 rounded-md border border-[#D6CEBE] bg-white p-4"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between border-b border-[#E7E2D8] pb-3">
            <div>
              <h2 id="optimizer-preview-heading" className="text-sm font-semibold text-[#1C1917]">
                Salt Okunur Optimizasyon ve Bütçe Önizlemesi
              </h2>
              <p className="mt-1 text-xs text-[#57534E]">
                Bu önizleme kayıtlı planı veya sürümü değiştirmez. Tüm sayfa tahminleri{' '}
                <code className="font-mono text-[11px]">heuristic-unmeasured</code> sınıfındadır ve{' '}
                <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> taşır.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono shrink-0">
              <span className="rounded bg-[#F3EFE6] px-2 py-1 text-[#57534E]">
                heuristic-unmeasured
              </span>
              <span className="rounded bg-[#FEF3C7] px-2 py-1 text-[#92400E]">
                nativeLayoutVerified: false
              </span>
            </div>
          </div>

          {previewError && (
            <div role="alert" className="p-3 rounded border border-[#DC2626] bg-[#FEF2F2] text-xs text-[#991B1B] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Önizleme Hatası: {previewError}</span>
            </div>
          )}

          {previewResult && (
            <div className="space-y-4">
              {isPreviewStale && (
                <div role="status" className="p-2.5 rounded border border-[#D97706] bg-[#FFFBEB] text-xs text-[#92400E]">
                  Son önizlemeden bu yana taslak değiştirildi; güncel sonuç için önizlemeyi yeniden çalıştırın.
                </div>
              )}

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3">
                  <div className="text-[11px] text-[#625C56]">Tahmini Sayfa Aralığı</div>
                  <div className="mt-1 font-mono font-semibold text-[#1C1917] tabular-nums">
                    {previewResult.budgetReport.totalMinPages} – {previewResult.budgetReport.totalMaxPages} s. / {previewResult.budgetReport.targetPageBudget} s.
                  </div>
                  <div className="mt-0.5 text-[10px] font-mono text-[#625C56]">
                    {previewResult.evidenceClassification}
                  </div>
                </div>
                <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3">
                  <div className="text-[11px] text-[#625C56]">Parite Boşluğu (Padding)</div>
                  <div className="mt-1 font-mono font-semibold text-[#1C1917] tabular-nums">
                    {previewResult.budgetReport.totalParityPaddingPages} sayfa
                  </div>
                  <div className="mt-0.5 text-[10px] text-[#625C56]">
                    Recto/verso ve sabit başlangıç farkları
                  </div>
                </div>
                <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3">
                  <div className="text-[11px] text-[#625C56]">Kalan Sayfa Bütçesi</div>
                  <div className="mt-1 font-mono font-semibold text-[#1C1917] tabular-nums">
                    {previewResult.budgetReport.remainingMinBudgetPages} (min) / {previewResult.budgetReport.remainingMaxBudgetPages} (maks)
                  </div>
                  <div className="mt-0.5 text-[10px] font-mono text-[#625C56]">
                    nativeLayoutVerified: {String(previewResult.nativeLayoutVerified)}
                  </div>
                </div>
                <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3">
                  <div className="text-[11px] text-[#625C56]">Kısıt ve Bütçe Durumu</div>
                  <div className={`mt-1 font-semibold ${previewResult.budgetReport.feasible ? 'text-[#137A3B]' : 'text-[#B91C1C]'}`}>
                    {previewResult.budgetReport.feasible ? 'Uygun (Sezgisel)' : 'Çakışma / Aşım Tespit Edildi'}
                  </div>
                  <div className="mt-0.5 text-[10px] font-mono text-[#625C56]">
                    {previewResult.budgetReport.diagnostics.length} tanılama · Sürüm v{previewResult.planVersion ?? plan.version} (değişmedi)
                  </div>
                </div>
              </div>

              {previewResult.budgetReport.diagnostics.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-[#1C1917]">Kısıt ve Bütçe Tanılamaları</h3>
                  <ul className="space-y-1.5 text-xs">
                    {previewResult.budgetReport.diagnostics.map((diag, idx) => (
                      <li
                        key={`${diag.code}-${idx}`}
                        className={`rounded border p-2.5 ${
                          diag.severity === 'error'
                            ? 'border-[#FCA5A5] bg-[#FEF2F2] text-[#991B1B]'
                            : 'border-[#FCD34D] bg-[#FFFBEB] text-[#92400E]'
                        }`}
                      >
                        <span className="font-mono font-semibold">[{diag.code}]</span> {diag.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {previewResult.budgetReport.warnings.length > 0 && (
                <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3 text-xs text-[#57534E]">
                  <div className="font-semibold text-[#1C1917] mb-1">Önizleme Uyarıları</div>
                  <ul className="list-disc list-inside space-y-0.5">
                    {previewResult.budgetReport.warnings.map((warning, idx) => (
                      <li key={idx}>{warning}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="overflow-x-auto border border-[#E7E2D8] rounded">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E7E2D8] bg-[#FBF9F5] text-[#57534E]">
                      <th className="py-2 px-3 font-semibold">Sıra</th>
                      <th className="py-2 px-3 font-semibold">Bölüm</th>
                      <th className="py-2 px-3 font-semibold">Makale</th>
                      <th className="py-2 px-3 font-semibold text-right">Tahmini Sayfa (Min–Maks)</th>
                      <th className="py-2 px-3 font-semibold text-right">Parite Boşluğu</th>
                      <th className="py-2 px-3 font-semibold text-right">Kanıt Sınıfı</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E7E2D8] bg-white">
                    {previewResult.placements.map((placement) => (
                      <tr key={placement.articleId}>
                        <td className="py-2 px-3 font-mono tabular-nums font-semibold">#{placement.position}</td>
                        <td className="py-2 px-3 text-[#57534E]">{placement.sectionLabel}</td>
                        <td className="py-2 px-3 font-medium text-[#1C1917]">
                          {articleById.get(placement.articleId)?.title ?? placement.articleId}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">
                          s.{placement.startPageMin}–{placement.endPageMin} / s.{placement.startPageMax}–{placement.endPageMax}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums">
                          +{placement.parityPaddingBeforeMin} s.
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-[11px] text-[#625C56]">
                          {placement.estimatedPages.source}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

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
                  const hasPersistedSectionId = persistedArticleSectionIds.has(item.articleId);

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
                        {sectionConstraints.length > 0 && (
                          <label className="mb-1 block text-[10px] text-[#625C56]">Kalıcı bölüm kimliği
                            <select
                              value={item.sectionId ?? ''}
                              disabled={item.locked || hasPersistedSectionId || Boolean(sectionConstraints.find((section) => section.sectionId === item.sectionId)?.locked) || isBusy || isSaving}
                              title={hasPersistedSectionId ? 'Kaydedilmiş üyeliği değiştirmek için ayrı bir bölüm geçişi incelemesi gerekir.' : undefined}
                              aria-label={`Bölüm kimliği sıra ${item.position}`}
                              onChange={(event) => handleArticleSectionChange(idx, event.target.value)}
                              className="mt-1 w-full rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] disabled:opacity-60"
                            >
                              <option value="">Bölüme atanmamış</option>
                              {sectionConstraints.map((section) => <option key={section.sectionId} value={section.sectionId} disabled={section.locked}>{section.orderIndex ?? 0}. {section.sectionLabel}{section.locked ? ' · kilitli' : ''}</option>)}
                            </select>
                          </label>
                        )}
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
    </div>
  );
};
