import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitCompareArrows,
  Layers,
  Lock,
  RotateCcw,
} from 'lucide-react';
import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  PlannedSectionSummary,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../lib/api.ts';

export interface StagedPreviewInfo {
  candidateId: string;
  candidateLabel: string;
  strategy: AlternativeIssuePlanProposal['strategy'];
  deferredCount: number;
}

export interface OptimizationPreviewPanelProps {
  optimizationPreview: IssuePlanOptimizePreviewResponse | null;
  previewError: string | null;
  draftItems: readonly IssuePlanArticleItem[];
  articleById: ReadonlyMap<string, StructuredArticle>;
  isBusy: boolean;
  isSaving: boolean;
  externalPlanChanged: boolean;
  isPreviewStale: boolean;
  stagedInfo: StagedPreviewInfo | null;
  canUndoStage: boolean;
  onStageCandidate: (candidate: AlternativeIssuePlanProposal) => void;
  onUndoStage: () => void;
  onClose: () => void;
}

interface ArticleDiffRow {
  articleId: string;
  title: string;
  draftItem?: IssuePlanArticleItem;
  candidateItem?: IssuePlanArticleItem;
  isDeferred: boolean;
  positionDelta: number | null;
  minPageDelta: number | null;
  maxPageDelta: number | null;
  sectionChanged: boolean;
  hasAnyChange: boolean;
  bindingPreserved: boolean | null;
}

function formatSignedDelta(delta: number): string {
  if (delta === 0) return '0';
  return delta > 0 ? `+${delta}` : `${delta}`;
}

function formatParityLabel(parity: PlannedSectionSummary['startPageParity']): string {
  if (parity === 'recto') return 'Recto (Tek)';
  if (parity === 'verso') return 'Verso (Çift)';
  return 'Serbest';
}

function formatBindingLabel(item?: IssuePlanArticleItem): string {
  if (!item?.targetStoryId) return 'Bağlı değil';
  return `${item.targetStoryId} (${item.bindingStatus})`;
}

export const OptimizationPreviewPanel: React.FC<OptimizationPreviewPanelProps> = ({
  optimizationPreview,
  previewError,
  draftItems,
  articleById,
  isBusy,
  isSaving,
  externalPlanChanged,
  isPreviewStale,
  stagedInfo,
  canUndoStage,
  onStageCandidate,
  onUndoStage,
  onClose,
}) => {
  const candidates = optimizationPreview?.candidatePlans ?? [];
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(
    candidates[0]?.candidateId ?? null
  );

  useEffect(() => {
    if (!optimizationPreview || optimizationPreview.candidatePlans.length === 0) {
      setSelectedCandidateId(null);
      return;
    }
    setSelectedCandidateId((prev) =>
      prev && optimizationPreview.candidatePlans.some((c) => c.candidateId === prev)
        ? prev
        : optimizationPreview.candidatePlans[0].candidateId
    );
  }, [optimizationPreview]);

  const selectedCandidate: AlternativeIssuePlanProposal | null = useMemo(() => {
    if (candidates.length === 0) return null;
    return candidates.find((c) => c.candidateId === selectedCandidateId) ?? candidates[0];
  }, [candidates, selectedCandidateId]);

  const diffRows: ArticleDiffRow[] = useMemo(() => {
    if (!selectedCandidate) return [];
    const draftById = new Map<string, IssuePlanArticleItem>();
    for (const item of draftItems) {
      draftById.set(item.articleId, item);
    }
    const candidateById = new Map<string, IssuePlanArticleItem>();
    for (const item of selectedCandidate.plan.articles) {
      candidateById.set(item.articleId, item);
    }
    const deferredSet = new Set(selectedCandidate.deferredArticleIds);

    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const item of draftItems) {
      if (!seen.has(item.articleId)) {
        seen.add(item.articleId);
        orderedIds.push(item.articleId);
      }
    }
    for (const item of selectedCandidate.plan.articles) {
      if (!seen.has(item.articleId)) {
        seen.add(item.articleId);
        orderedIds.push(item.articleId);
      }
    }

    return orderedIds.map((articleId) => {
      const draftItem = draftById.get(articleId);
      const candidateItem = candidateById.get(articleId);
      const isDeferred = deferredSet.has(articleId) || (Boolean(draftItem) && !candidateItem);
      const positionDelta =
        draftItem && candidateItem ? candidateItem.position - draftItem.position : null;
      const minPageDelta =
        draftItem && candidateItem
          ? candidateItem.estimatedPages.min - draftItem.estimatedPages.min
          : null;
      const maxPageDelta =
        draftItem && candidateItem
          ? candidateItem.estimatedPages.max - draftItem.estimatedPages.max
          : null;
      const sectionChanged = Boolean(
        draftItem &&
          candidateItem &&
          (draftItem.sectionLabel !== candidateItem.sectionLabel ||
            (draftItem.sectionId ?? '') !== (candidateItem.sectionId ?? ''))
      );
      const hasAnyChange =
        isDeferred ||
        !draftItem ||
        positionDelta !== 0 ||
        minPageDelta !== 0 ||
        maxPageDelta !== 0 ||
        sectionChanged;

      let bindingPreserved: boolean | null = null;
      if (draftItem?.targetStoryId && candidateItem) {
        bindingPreserved =
          draftItem.targetIssueFileId === candidateItem.targetIssueFileId &&
          draftItem.targetStoryId === candidateItem.targetStoryId;
      }

      return {
        articleId,
        title: articleById.get(articleId)?.title ?? articleId,
        draftItem,
        candidateItem,
        isDeferred,
        positionDelta,
        minPageDelta,
        maxPageDelta,
        sectionChanged,
        hasAnyChange,
        bindingPreserved,
      };
    });
  }, [draftItems, selectedCandidate, articleById]);

  if (!previewError && !optimizationPreview) return null;

  const changedCount = diffRows.filter((r) => r.hasAnyChange).length;
  const deferredCount = diffRows.filter((r) => r.isDeferred).length;
  const activeSections = selectedCandidate?.sections ?? optimizationPreview?.sections ?? [];
  const activePlacements = selectedCandidate?.placements ?? optimizationPreview?.placements ?? [];
  const stageDisabled =
    isBusy || isSaving || externalPlanChanged || isPreviewStale || !selectedCandidate;

  return (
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
            Salt-okunur taslak önizlemesi (<code className="font-mono text-[11px]">readOnlyPreview: true</code>) — kaydedilmiş plan değiştirilmedi. Tüm sayfa tahminleri{' '}
            <code className="font-mono text-[11px]">heuristic-unmeasured</code> sınıfındadır;{' '}
            <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> ·{' '}
            <code className="font-mono text-[11px]">humanApprovalRequired: true</code>
            {optimizationPreview?.planVersion !== null && optimizationPreview?.planVersion !== undefined
              ? ` · Plan v${optimizationPreview.planVersion}`
              : ''}
            .
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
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
        <div className="space-y-5">
          {/* Summary Budget Tiles */}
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

          {/* Diagnostics */}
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

          {/* Candidate Plan Cards */}
          {candidates.length > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[#57534E] flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-[#9A3412]" />
                  <span>Aday Plan Alternatifleri ({candidates.length})</span>
                </h3>
                <span className="text-[11px] font-mono text-[#625C56]">
                  heuristic-unmeasured · humanApprovalRequired: true
                </span>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3" role="group" aria-label="Aday plan seçenekleri">
                {candidates.map((candidate) => {
                  const isSelected = selectedCandidate?.candidateId === candidate.candidateId;
                  const isCurrentlyStaged = stagedInfo?.candidateId === candidate.candidateId;
                  return (
                    <button
                      key={candidate.candidateId}
                      type="button"
                      aria-pressed={isSelected}
                      data-testid={`candidate-card-${candidate.strategy}`}
                      onClick={() => setSelectedCandidateId(candidate.candidateId)}
                      className={`text-left p-3.5 rounded-md border transition-colors space-y-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${
                        isSelected
                          ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/30'
                          : 'border-[#E7E2D8] bg-white/80 hover:bg-white hover:border-[#D6CEBE]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-[#1C1917]">{candidate.label}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                            <span className="inline-block px-1.5 py-0.5 rounded bg-[#F3EFE6] text-[#57534E] font-mono text-[10px]">
                              {candidate.strategy}
                            </span>
                            {isCurrentlyStaged && (
                              <span className="inline-block px-1.5 py-0.5 rounded bg-[#DCFCE7] text-[#137A3B] font-medium text-[10px]">
                                Taslakta Aktif
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="font-mono text-xs font-semibold text-[#1C1917]">
                            {candidate.totalMinPages}–{candidate.totalMaxPages} s.
                          </div>
                          <div
                            className={`text-[10px] font-medium ${
                              candidate.fitsTargetBudgetAtMax
                                ? 'text-[#137A3B]'
                                : candidate.fitsTargetBudgetAtMin
                                ? 'text-[#B45309]'
                                : 'text-[#DC2626]'
                            }`}
                          >
                            {candidate.fitsTargetBudgetAtMax
                              ? 'Min/Max Uygun'
                              : candidate.fitsTargetBudgetAtMin
                              ? 'Min Uygun (Max Riskli)'
                              : 'Bütçeyi Aşıyor'}
                          </div>
                        </div>
                      </div>

                      <p className="text-[11px] leading-relaxed text-[#57534E]">{candidate.explanation}</p>

                      <div className="flex flex-wrap gap-1.5 text-[10px]">
                        <span className="px-1.5 py-0.5 rounded bg-[#FBF9F5] border border-[#E7E2D8] font-mono text-[#625C56]">
                          {candidate.plan.articles.length} makale
                        </span>
                        {candidate.deferredArticleIds.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] font-medium">
                            {candidate.deferredArticleIds.length} ertelenen
                          </span>
                        )}
                        {candidate.resolvedViolationCodes.map((code) => (
                          <span
                            key={code}
                            className="px-1.5 py-0.5 rounded bg-[#DCFCE7] text-[#137A3B] font-mono"
                          >
                            Çözülen: {code}
                          </span>
                        ))}
                      </div>

                      {candidate.tradeoffs.length > 0 && (
                        <ul className="list-disc list-inside text-[11px] text-[#625C56] space-y-0.5 pt-1 border-t border-[#F3EFE6]">
                          {candidate.tradeoffs.map((tradeoff, idx) => (
                            <li key={idx}>{tradeoff}</li>
                          ))}
                        </ul>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Staging Action Bar */}
              {selectedCandidate && (
                <div className="p-3 bg-white border border-[#D6CEBE] rounded-md space-y-2">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="text-xs text-[#57534E]">
                      <span className="font-semibold text-[#1C1917]">Seçili aday:</span>{' '}
                      {selectedCandidate.label} (<code className="font-mono text-[11px]">{selectedCandidate.strategy}</code>).{' '}
                      Aktarım yalnızca yerel taslağı günceller; kaydetme işlemi <strong className="text-[#1C1917]">Doğrula ve Kaydet</strong> ile açık insan onayı (<code className="font-mono text-[11px]">humanApprovalRequired: true</code>) gerektirir.
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {canUndoStage && (
                        <button
                          type="button"
                          disabled={isBusy || isSaving}
                          onClick={onUndoStage}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#7C2D12] border border-[#D97706] bg-[#FFFBEB] hover:bg-[#FEF3C7] rounded-md transition-colors disabled:opacity-50"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Önizleme Aktarımını Geri Al</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={stageDisabled}
                        onClick={() => onStageCandidate(selectedCandidate)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors disabled:opacity-50"
                      >
                        <ArrowRight className="w-3.5 h-3.5" />
                        <span>Seçili Adayı Taslağa Aktar</span>
                      </button>
                    </div>
                  </div>

                  {externalPlanChanged && (
                    <div role="alert" className="flex items-center gap-2 text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded px-2.5 py-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>Plan dışarıdan güncellendiği için aday aktarımı engellendi. Önce güncel planı yükleyin.</span>
                    </div>
                  )}

                  {!externalPlanChanged && isPreviewStale && !stagedInfo && (
                    <div role="alert" className="flex items-center gap-2 text-xs text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded px-2.5 py-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>Taslak önizleme alındıktan sonra değişti. Adayı aktarmadan önce &quot;Bütçe ve Yerleşim Önizle&quot; işlemini yeniden çalıştırın.</span>
                    </div>
                  )}

                  {!externalPlanChanged && stagedInfo && (
                    <div role="status" className="flex items-center gap-2 text-xs text-[#137A3B] bg-[#F0FDF4] border border-[#BBF7D0] rounded px-2.5 py-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        <strong>{stagedInfo.candidateLabel}</strong> taslağa aktarıldı (kaydedilmedi ·{' '}
                        <code className="font-mono text-[11px]">heuristic-unmeasured</code> ·{' '}
                        <code className="font-mono text-[11px]">nativeLayoutVerified: false</code>). Önceki taslağa dönmek için &quot;Önizleme Aktarımını Geri Al&quot; kullanabilirsiniz.
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Section Summary Table from selectedCandidate.sections */}
          {activeSections.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[#57534E]">
                Bölüm Özeti (Seçili Aday · {activeSections.length} bölüm)
              </h3>
              <div className="overflow-x-auto bg-white border border-[#E7E2D8] rounded">
                <table className="w-full text-left border-collapse text-xs" aria-label="Seçili aday bölüm özeti">
                  <thead>
                    <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                      <th className="py-2 px-3 font-semibold">Bölüm</th>
                      <th className="py-2 px-3 font-semibold text-right">Makale</th>
                      <th className="py-2 px-3 font-semibold text-right">Min Aralık</th>
                      <th className="py-2 px-3 font-semibold text-right">Max Aralık</th>
                      <th className="py-2 px-3 font-semibold text-right">Sezgisel Sayfa</th>
                      <th className="py-2 px-3 font-semibold text-right">Parite / Boşluk</th>
                      <th className="py-2 px-3 font-semibold">Kısıtlar</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E7E2D8]">
                    {activeSections.map((sec) => (
                      <tr key={sec.sectionId}>
                        <td className="py-2 px-3 font-medium text-[#1C1917]">
                          <div className="flex items-center gap-1.5">
                            {sec.locked && <Lock className="w-3 h-3 text-[#9A3412] shrink-0" />}
                            <span>{sec.sectionLabel}</span>
                          </div>
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">{sec.articleIds.length}</td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          s.{sec.startPageMin}–{sec.endPageMin}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          s.{sec.startPageMax}–{sec.endPageMax}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          {sec.estimatedMinPages}–{sec.estimatedMaxPages} s.
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right text-[#57534E]">
                          {formatParityLabel(sec.startPageParity)} (+{sec.parityPaddingPages})
                        </td>
                        <td className="py-2 px-3 text-[#57534E] text-[11px]">
                          {[
                            sec.locked ? 'Kilitli' : null,
                            sec.lockedStartPage !== undefined ? `Başlangıç: s.${sec.lockedStartPage}` : null,
                            sec.fixedPageCount !== undefined ? `Sabit: ${sec.fixedPageCount} s.` : null,
                            sec.minPageBudget !== undefined || sec.maxPageBudget !== undefined
                              ? `Bütçe: ${sec.minPageBudget ?? '–'}..${sec.maxPageBudget ?? '–'} s.`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ') || 'Standart'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Side-by-Side Draft vs Candidate Diff Table */}
          {selectedCandidate && diffRows.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[#57534E] flex items-center gap-1.5">
                  <GitCompareArrows className="w-3.5 h-3.5 text-[#9A3412]" />
                  <span>Taslak ↔ Aday Karşılaştırma Farkları</span>
                </h3>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="px-2 py-0.5 rounded bg-white border border-[#E7E2D8] font-mono text-[#57534E]">
                    {changedCount} değişiklik
                  </span>
                  {deferredCount > 0 && (
                    <span className="px-2 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] font-medium">
                      {deferredCount} ertelenen makale
                    </span>
                  )}
                  <span className="px-2 py-0.5 rounded bg-[#F3EFE6] font-mono text-[#625C56]">
                    heuristic-unmeasured
                  </span>
                </div>
              </div>

              <div className="overflow-x-auto bg-white border border-[#E7E2D8] rounded">
                <table className="w-full text-left border-collapse text-xs" aria-label="Taslak ve aday karşılaştırma tablosu">
                  <thead>
                    <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                      <th className="py-2 px-3 font-semibold">Makale</th>
                      <th className="py-2 px-3 font-semibold">Mevcut Taslak</th>
                      <th className="py-2 px-3 font-semibold">Seçili Aday</th>
                      <th className="py-2 px-3 font-semibold text-right">Sıra Farkı</th>
                      <th className="py-2 px-3 font-semibold text-right">Min/Max Sayfa Farkı</th>
                      <th className="py-2 px-3 font-semibold">Bölüm &amp; Bağlantı</th>
                      <th className="py-2 px-3 font-semibold text-right">Durum</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E7E2D8]">
                    {diffRows.map((row) => (
                      <tr
                        key={row.articleId}
                        data-testid={`diff-row-${row.articleId}`}
                        className={
                          row.isDeferred
                            ? 'bg-[#FFFBEB]/70'
                            : row.hasAnyChange
                            ? 'bg-[#FBF9F5]/80'
                            : ''
                        }
                      >
                        <td className="py-2 px-3">
                          <div className="font-medium text-[#1C1917]">{row.title}</div>
                          <div className="font-mono text-[10px] text-[#625C56]">{row.articleId}</div>
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px] text-[#57534E]">
                          {row.draftItem ? (
                            <div>
                              <div>
                                #{row.draftItem.position} · {row.draftItem.estimatedPages.min}–{row.draftItem.estimatedPages.max} s.
                              </div>
                              <div className="text-[10px] text-[#625C56]">{row.draftItem.sectionLabel}</div>
                            </div>
                          ) : (
                            <span className="text-[#9CA3AF]">Yok</span>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px] text-[#1C1917]">
                          {row.candidateItem ? (
                            <div>
                              <div>
                                #{row.candidateItem.position} · {row.candidateItem.estimatedPages.min}–{row.candidateItem.estimatedPages.max} s.
                              </div>
                              <div className="text-[10px] text-[#57534E]">{row.candidateItem.sectionLabel}</div>
                            </div>
                          ) : (
                            <span className="text-[#92400E] font-sans font-medium">Sonraki sayıya ertelendi</span>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          {row.isDeferred ? (
                            <span className="text-[#92400E]">—</span>
                          ) : row.positionDelta === 0 ? (
                            <span className="text-[#625C56]">0</span>
                          ) : row.positionDelta !== null ? (
                            <span className="font-semibold text-[#9A3412]">
                              {formatSignedDelta(row.positionDelta)}
                            </span>
                          ) : (
                            <span className="text-[#137A3B]">Yeni</span>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right">
                          {row.isDeferred ? (
                            <span className="text-[#92400E]">—</span>
                          ) : row.minPageDelta === 0 && row.maxPageDelta === 0 ? (
                            <span className="text-[#625C56]">0 / 0</span>
                          ) : row.minPageDelta !== null && row.maxPageDelta !== null ? (
                            <span className="font-semibold text-[#9A3412]">
                              min {formatSignedDelta(row.minPageDelta)} / max {formatSignedDelta(row.maxPageDelta)}
                            </span>
                          ) : (
                            <span className="text-[#625C56]">—</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-[11px]">
                          {row.sectionChanged && row.draftItem && row.candidateItem ? (
                            <div className="text-[#9A3412] font-medium">
                              {row.draftItem.sectionLabel} → {row.candidateItem.sectionLabel}
                            </div>
                          ) : (
                            <div className="text-[#57534E]">
                              {row.candidateItem?.sectionLabel ?? row.draftItem?.sectionLabel ?? '—'}
                            </div>
                          )}
                          <div className="font-mono text-[10px] text-[#625C56] mt-0.5">
                            {row.bindingPreserved === true
                              ? `IDML bağ korundu: ${formatBindingLabel(row.candidateItem)}`
                              : row.draftItem?.targetStoryId && row.isDeferred
                              ? `Ertelenen bağ: ${formatBindingLabel(row.draftItem)}`
                              : formatBindingLabel(row.candidateItem ?? row.draftItem)}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right">
                          {row.isDeferred ? (
                            <span className="inline-block px-2 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] font-semibold text-[10px]">
                              Ertelendi
                            </span>
                          ) : row.hasAnyChange ? (
                            <span className="inline-block px-2 py-0.5 rounded bg-[#FFEDD5] text-[#9A3412] font-semibold text-[10px]">
                              Güncellendi
                            </span>
                          ) : (
                            <span className="inline-block px-2 py-0.5 rounded bg-[#F3EFE6] text-[#57534E] text-[10px]">
                              Değişmedi
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Selected Candidate Placements Table */}
          {activePlacements.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[#57534E]">
                  Sezgisel Sayfa Yerleşim Çizelgesi ({activePlacements.length} makale)
                </h3>
                <span className="px-2 py-0.5 rounded bg-[#F3EFE6] font-mono text-[11px] text-[#625C56]">
                  heuristic-unmeasured
                </span>
              </div>
              <div className="overflow-x-auto bg-white border border-[#E7E2D8] rounded">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                      <th className="py-2 px-3 font-semibold">Sıra</th>
                      <th className="py-2 px-3 font-semibold">Makale</th>
                      <th className="py-2 px-3 font-semibold">Bölüm</th>
                      <th className="py-2 px-3 font-semibold text-right">Min Aralık</th>
                      <th className="py-2 px-3 font-semibold text-right">Max Aralık</th>
                      <th className="py-2 px-3 font-semibold text-right">Parite</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E7E2D8]">
                    {activePlacements.map((placement) => (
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
  );
};
