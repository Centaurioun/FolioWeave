import React from 'react';
import { AlertTriangle, CheckCircle2, Lock, Unlock } from 'lucide-react';
import type {
  AlternativeIssuePlanProposal,
  PlannedArticlePlacement,
  PlannedSectionSummary,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../../lib/api.ts';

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

interface CandidatePlanCardProps {
  candidate: AlternativeIssuePlanProposal;
  isSelected: boolean;
  articleById: ReadonlyMap<string, StructuredArticle>;
  onSelect: (candidateId: string) => void;
}

const CandidatePlanCard: React.FC<CandidatePlanCardProps> = ({
  candidate,
  isSelected,
  articleById,
  onSelect,
}) => {
  const budgetBadge = getCandidateBudgetFitBadge(candidate);
  return (
    <button
      type="button"
      aria-pressed={isSelected}
      data-testid={`candidate-card-${candidate.strategy}`}
      onClick={() => onSelect(candidate.candidateId)}
      className={`text-left p-3.5 rounded-md border transition-colors flex flex-col gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${
        isSelected
          ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]'
          : 'border-[#D6CEBE] bg-white hover:bg-[#F3EFE6]/60'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <span className="text-xs font-semibold text-[#1C1917] leading-snug">{candidate.label}</span>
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

      <p className="text-[11px] text-[#57534E] leading-relaxed">{candidate.explanation}</p>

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
};

interface PreviewSectionSummaryTableProps {
  sections: readonly PlannedSectionSummary[];
  selectedCandidate: AlternativeIssuePlanProposal | null;
}

const PreviewSectionSummaryTable: React.FC<PreviewSectionSummaryTableProps> = ({
  sections,
  selectedCandidate,
}) => {
  if (sections.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid="preview-section-summary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
          Bölüm Özeti ({sections.length} Bölüm)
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
            {sections.map((section) => (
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
  );
};

interface PreviewPlacementsTableProps {
  placements: readonly PlannedArticlePlacement[];
  selectedCandidate: AlternativeIssuePlanProposal | null;
  articleById: ReadonlyMap<string, StructuredArticle>;
}

const PreviewPlacementsTable: React.FC<PreviewPlacementsTableProps> = ({
  placements,
  selectedCandidate,
  articleById,
}) => {
  if (placements.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid="preview-placements-table">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
          Yerleşim Sırası ({placements.length} Makale)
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
            {placements.map((placement) => (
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
  );
};

export interface OptimizationPreviewPanelProps {
  previewError: string | null;
  optimizationPreview: IssuePlanOptimizePreviewResponse | null;
  selectedCandidate: AlternativeIssuePlanProposal | null;
  isPreviewStale: boolean;
  canStageSelectedCandidate: boolean;
  articleById: ReadonlyMap<string, StructuredArticle>;
  onSelectCandidate: (candidateId: string) => void;
  onStageSelectedCandidate: () => void;
  onClose: () => void;
}

export const OptimizationPreviewPanel: React.FC<OptimizationPreviewPanelProps> = ({
  previewError,
  optimizationPreview,
  selectedCandidate,
  isPreviewStale,
  canStageSelectedCandidate,
  articleById,
  onSelectCandidate,
  onStageSelectedCandidate,
  onClose,
}) => {
  if (!previewError && !optimizationPreview) return null;

  const activePreviewSections =
    selectedCandidate?.sections ?? optimizationPreview?.sections ?? [];
  const activePreviewPlacements =
    selectedCandidate?.placements ?? optimizationPreview?.placements ?? [];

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
                  onClick={onStageSelectedCandidate}
                  className="self-start sm:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Seçili Adayı Taslağa Aktar</span>
                </button>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                {optimizationPreview.candidatePlans.map((candidate) => (
                  <CandidatePlanCard
                    key={candidate.candidateId}
                    candidate={candidate}
                    isSelected={selectedCandidate?.candidateId === candidate.candidateId}
                    articleById={articleById}
                    onSelect={onSelectCandidate}
                  />
                ))}
              </div>
            </div>
          )}

          <PreviewSectionSummaryTable
            sections={activePreviewSections}
            selectedCandidate={selectedCandidate}
          />

          <PreviewPlacementsTable
            placements={activePreviewPlacements}
            selectedCandidate={selectedCandidate}
            articleById={articleById}
          />
        </div>
      )}
    </section>
  );
};
