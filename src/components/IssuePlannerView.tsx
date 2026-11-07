import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  Lock,
  Plus,
  Save,
  Trash2,
  Unlock,
} from 'lucide-react';
import {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  LayoutArchetype,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  estimateHeuristicPageRange,
  UNASSIGNED_ARCHETYPE_ID,
} from '../../packages/issue-planner/src/index.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';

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
    }
  ) => Promise<{ warnings: string[] }>;
  isBusy: boolean;
  onOpenLayoutSelection?: (selection: DesignerWorkspaceSelection) => void;
}

export const IssuePlannerView: React.FC<IssuePlannerViewProps> = ({
  plan,
  articles,
  archetypes,
  idmlReports,
  onSavePlan,
  isBusy,
  onOpenLayoutSelection,
}) => {
  const [issueTitle, setIssueTitle] = useState(plan?.issueTitle ?? '');
  const [issueNumber, setIssueNumber] = useState(plan?.issueNumber ?? '1');
  const [targetPageBudget, setTargetPageBudget] = useState(plan?.targetPageBudget ?? 64);
  const [items, setItems] = useState<IssuePlanArticleItem[]>(plan?.articles ?? []);
  const [showJsonModal, setShowJsonModal] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [planWarnings, setPlanWarnings] = useState<string[]>([]);

  const hasUnsavedPlanChanges = Boolean(plan && (
    issueTitle !== plan.issueTitle ||
    issueNumber !== plan.issueNumber ||
    targetPageBudget !== plan.targetPageBudget ||
    JSON.stringify(items) !== JSON.stringify(plan.articles)
  ));

  useEffect(() => {
    if (plan) {
      setIssueTitle(plan.issueTitle);
      setIssueNumber(plan.issueNumber);
      setTargetPageBudget(plan.targetPageBudget);
      setItems(plan.articles);
      setSaveError(null);
    }
  }, [plan]);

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
    if (items[index].locked) return;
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
    setSaveMessage(null);
    setSaveError(null);
    try {
      const res = await onSavePlan(plan.planId, {
        expectedVersion: plan.version,
        issueTitle,
        issueNumber,
        targetPageBudget,
        status: plan.status,
        articles: items,
      });
      setPlanWarnings(res.warnings);
      setSaveMessage(`Sayı planı doğrulandı ve v${plan.version + 1} olarak kaydedildi.`);
    } catch (err) {
      setSaveError((err as Error).message);
    }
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
            disabled={isBusy}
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
        <div className="p-3.5 bg-white border border-[#16A34A] rounded-md text-xs text-[#137A3B] flex items-center gap-2">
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
                          onChange={(e) => {
                            const val = e.target.value;
                            setItems((prev) =>
                              prev.map((it, i) => (i === idx ? { ...it, sectionLabel: val } : it))
                            );
                          }}
                          className="text-[11px] font-medium text-[#9A3412] bg-transparent border-b border-transparent hover:border-[#D6CEBE] focus:border-[#9A3412] focus:outline-none mb-0.5 w-full"
                        />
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
                            disabled={item.locked}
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
