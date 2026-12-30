import React from 'react';
import { Sparkles } from 'lucide-react';
import type { StructuredArticle } from '../../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../../lib/api.ts';

export interface OptimizationPreviewPanelProps {
  previewError: string | null;
  optimizationPreview: IssuePlanOptimizePreviewResponse | null;
  articleById: ReadonlyMap<string, StructuredArticle>;
  candidateDrawerTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  onOpenCandidateDrawer?: () => void;
  onClose: () => void;
}

export const OptimizationPreviewPanel: React.FC<OptimizationPreviewPanelProps> = ({
  previewError,
  optimizationPreview,
  articleById,
  candidateDrawerTriggerRef,
  onOpenCandidateDrawer,
  onClose,
}) => {
  if (!previewError && !optimizationPreview) return null;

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
            Salt-okunur taslak önizlemesi — kaydedilmiş plan değiştirilmedi. Tüm sayfa tahminleri{' '}
            <code className="font-mono text-[11px]">heuristic-unmeasured</code> sınıfındadır;{' '}
            <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> ·{' '}
            <code className="font-mono text-[11px]">humanApprovalRequired: true</code>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          {optimizationPreview && onOpenCandidateDrawer && (
            <button
              ref={candidateDrawerTriggerRef}
              type="button"
              onClick={onOpenCandidateDrawer}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Adayları İncele ve Aktar</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1.5 text-xs text-[#57534E] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded"
          >
            Önizlemeyi Kapat
          </button>
        </div>
      </div>

      {previewError && (
        <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626]">
          Önizleme Hatası: {previewError}
        </div>
      )}

      {optimizationPreview && (
        <div className="space-y-4">
          {/* Compact Candidate & Section Summary Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#E7E2D8] bg-white px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-3 text-[#1C1917]">
              <span>
                <strong className="font-mono">{optimizationPreview.candidatePlans.length}</strong> aday plan
              </span>
              <span aria-hidden="true" className="text-[#D6CEBE]">·</span>
              <span>
                <strong className="font-mono">{optimizationPreview.sections.length}</strong> bölüm özeti
              </span>
              <span aria-hidden="true" className="text-[#D6CEBE]">·</span>
              <span className="font-mono text-[11px] text-[#57534E]">
                Plan sürümü: {optimizationPreview.planVersion !== null ? `v${optimizationPreview.planVersion}` : 'yok'}
              </span>
            </div>
            <span className="text-[11px] text-[#625C56]">
              Aday karşılaştırması, bölüm özeti ve erteleme kontrolleri için inceleme çekmecesini açın.
            </span>
          </div>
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
              <div
                className={`font-semibold mt-1 ${
                  optimizationPreview.budgetReport.feasible ? 'text-[#137A3B]' : 'text-[#DC2626]'
                }`}
              >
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
                    <span className="font-mono text-[11px] font-semibold text-[#1C1917]">
                      [{diag.code}]
                    </span>{' '}
                    {diag.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {optimizationPreview.placements.length > 0 && (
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
                  {optimizationPreview.placements.map((placement) => (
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
          )}
        </div>
      )}
    </section>
  );
};
