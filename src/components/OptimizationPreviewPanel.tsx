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
  PlannedArticlePlacement,
  PlannedSectionSummary,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../lib/api.ts';
import {
  type ArticleDiffRow,
  buildArticleDiffRows,
  formatBindingSummary,
  formatParityLabel,
  formatSectionConstraints,
  getBudgetFitPresentation,
  getDiffRowClassName,
  getDiffRowStatusBadge,
  getPageDeltaPresentation,
  getPositionDeltaPresentation,
} from './optimization-preview-helpers.ts';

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

interface PreviewHeaderProps {
  planVersion: number | null | undefined;
  onClose: () => void;
}

const PreviewHeader: React.FC<PreviewHeaderProps> = ({ planVersion, onClose }) => {
  const versionSuffix = planVersion !== null && planVersion !== undefined ? ` · Plan v${planVersion}` : '';
  return (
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
          {versionSuffix}.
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
  );
};

interface BudgetSummaryTilesProps {
  budgetReport: IssuePlanOptimizePreviewResponse['budgetReport'];
}

const BudgetSummaryTiles: React.FC<BudgetSummaryTilesProps> = ({ budgetReport }) => {
  const tiles = [
    {
      label: 'Sezgisel Toplam',
      value: `${budgetReport.totalMinPages} – ${budgetReport.totalMaxPages} s.`,
      valueClass: 'font-mono font-semibold text-[#1C1917]',
    },
    {
      label: 'Hedef Bütçe',
      value: `${budgetReport.targetPageBudget} s.`,
      valueClass: 'font-mono font-semibold text-[#1C1917]',
    },
    {
      label: 'Parite Boşluğu',
      value: `${budgetReport.totalParityPaddingPages} s.`,
      valueClass: 'font-mono font-semibold text-[#1C1917]',
    },
    {
      label: 'Kalan Bütçe (Min)',
      value: `${budgetReport.remainingMinBudgetPages} s.`,
      valueClass: 'font-mono font-semibold text-[#1C1917]',
    },
    {
      label: 'Bütçe Durumu',
      value: budgetReport.feasible ? 'Uygun (Sezgisel)' : 'Çakışma / Aşım',
      valueClass: `font-semibold ${budgetReport.feasible ? 'text-[#137A3B]' : 'text-[#DC2626]'}`,
    },
  ];

  return (
    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
      {tiles.map((tile) => (
        <div key={tile.label} className="p-3 bg-white border border-[#E7E2D8] rounded">
          <div className="text-[#625C56]">{tile.label}</div>
          <div className={`${tile.valueClass} mt-1`}>{tile.value}</div>
        </div>
      ))}
    </div>
  );
};

interface BudgetDiagnosticsAlertProps {
  diagnostics: IssuePlanOptimizePreviewResponse['budgetReport']['diagnostics'];
}

const BudgetDiagnosticsAlert: React.FC<BudgetDiagnosticsAlertProps> = ({ diagnostics }) => {
  if (diagnostics.length === 0) return null;
  return (
    <div className="p-3 bg-white border border-[#D97706] rounded text-xs space-y-1">
      <div className="font-semibold text-[#7C2D12]">
        Kısıt ve Bütçe Tanıları ({diagnostics.length})
      </div>
      <ul className="list-disc list-inside space-y-1 text-[#57534E]">
        {diagnostics.map((diag, index) => (
          <li key={`${diag.code}-${index}`}>
            <span className="font-mono text-[11px] font-semibold text-[#1C1917]">[{diag.code}]</span>{' '}
            {diag.message}
          </li>
        ))}
      </ul>
    </div>
  );
};

interface CandidatePlanCardProps {
  candidate: AlternativeIssuePlanProposal;
  isSelected: boolean;
  isCurrentlyStaged: boolean;
  onSelect: (candidateId: string) => void;
}

const CandidatePlanCard: React.FC<CandidatePlanCardProps> = ({
  candidate,
  isSelected,
  isCurrentlyStaged,
  onSelect,
}) => {
  const budgetFit = getBudgetFitPresentation(candidate);
  const borderClass = isSelected
    ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/30'
    : 'border-[#E7E2D8] bg-white/80 hover:bg-white hover:border-[#D6CEBE]';

  return (
    <button
      type="button"
      aria-pressed={isSelected}
      data-testid={`candidate-card-${candidate.strategy}`}
      onClick={() => onSelect(candidate.candidateId)}
      className={`text-left p-3.5 rounded-md border transition-colors space-y-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${borderClass}`}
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
          <div className={`text-[10px] font-medium ${budgetFit.className}`}>{budgetFit.label}</div>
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
          <span key={code} className="px-1.5 py-0.5 rounded bg-[#DCFCE7] text-[#137A3B] font-mono">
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
};

interface StagingStatusNoticeProps {
  externalPlanChanged: boolean;
  isPreviewStale: boolean;
  stagedInfo: StagedPreviewInfo | null;
}

const StagingStatusNotice: React.FC<StagingStatusNoticeProps> = ({
  externalPlanChanged,
  isPreviewStale,
  stagedInfo,
}) => {
  if (externalPlanChanged) {
    return (
      <div role="alert" className="flex items-center gap-2 text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded px-2.5 py-1.5">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>Plan dışarıdan güncellendiği için aday aktarımı engellendi. Önce güncel planı yükleyin.</span>
      </div>
    );
  }
  if (isPreviewStale && !stagedInfo) {
    return (
      <div role="alert" className="flex items-center gap-2 text-xs text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded px-2.5 py-1.5">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>Taslak önizleme alındıktan sonra değişti. Adayı aktarmadan önce &quot;Bütçe ve Yerleşim Önizle&quot; işlemini yeniden çalıştırın.</span>
      </div>
    );
  }
  if (!stagedInfo) return null;
  return (
    <div role="status" className="flex items-center gap-2 text-xs text-[#137A3B] bg-[#F0FDF4] border border-[#BBF7D0] rounded px-2.5 py-1.5">
      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      <span>
        <strong>{stagedInfo.candidateLabel}</strong> taslağa aktarıldı (kaydedilmedi ·{' '}
        <code className="font-mono text-[11px]">heuristic-unmeasured</code> ·{' '}
        <code className="font-mono text-[11px]">nativeLayoutVerified: false</code>). Önceki taslağa dönmek için &quot;Önizleme Aktarımını Geri Al&quot; kullanabilirsiniz.
      </span>
    </div>
  );
};

interface CandidateStagingBarProps {
  selectedCandidate: AlternativeIssuePlanProposal;
  undoDisabled: boolean;
  stageDisabled: boolean;
  externalPlanChanged: boolean;
  isPreviewStale: boolean;
  stagedInfo: StagedPreviewInfo | null;
  canUndoStage: boolean;
  onStageCandidate: (candidate: AlternativeIssuePlanProposal) => void;
  onUndoStage: () => void;
}

const CandidateStagingBar: React.FC<CandidateStagingBarProps> = ({
  selectedCandidate,
  undoDisabled,
  stageDisabled,
  externalPlanChanged,
  isPreviewStale,
  stagedInfo,
  canUndoStage,
  onStageCandidate,
  onUndoStage,
}) => (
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
            disabled={undoDisabled}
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

    <StagingStatusNotice
      externalPlanChanged={externalPlanChanged}
      isPreviewStale={isPreviewStale}
      stagedInfo={stagedInfo}
    />
  </div>
);

interface CandidatePlansSectionProps {
  candidates: readonly AlternativeIssuePlanProposal[];
  selectedCandidate: AlternativeIssuePlanProposal | null;
  stagedInfo: StagedPreviewInfo | null;
  undoDisabled: boolean;
  stageDisabled: boolean;
  externalPlanChanged: boolean;
  isPreviewStale: boolean;
  canUndoStage: boolean;
  onSelectCandidate: (candidateId: string) => void;
  onStageCandidate: (candidate: AlternativeIssuePlanProposal) => void;
  onUndoStage: () => void;
}

const CandidatePlansSection: React.FC<CandidatePlansSectionProps> = ({
  candidates,
  selectedCandidate,
  stagedInfo,
  undoDisabled,
  stageDisabled,
  externalPlanChanged,
  isPreviewStale,
  canUndoStage,
  onSelectCandidate,
  onStageCandidate,
  onUndoStage,
}) => {
  if (candidates.length === 0) return null;
  return (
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
        {candidates.map((candidate) => (
          <CandidatePlanCard
            key={candidate.candidateId}
            candidate={candidate}
            isSelected={selectedCandidate?.candidateId === candidate.candidateId}
            isCurrentlyStaged={stagedInfo?.candidateId === candidate.candidateId}
            onSelect={onSelectCandidate}
          />
        ))}
      </div>

      {selectedCandidate && (
        <CandidateStagingBar
          selectedCandidate={selectedCandidate}
          undoDisabled={undoDisabled}
          stageDisabled={stageDisabled}
          externalPlanChanged={externalPlanChanged}
          isPreviewStale={isPreviewStale}
          stagedInfo={stagedInfo}
          canUndoStage={canUndoStage}
          onStageCandidate={onStageCandidate}
          onUndoStage={onUndoStage}
        />
      )}
    </div>
  );
};

interface SectionSummaryTableProps {
  sections: readonly PlannedSectionSummary[];
}

const SectionSummaryTable: React.FC<SectionSummaryTableProps> = ({ sections }) => {
  if (sections.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-[#57534E]">
        Bölüm Özeti (Seçili Aday · {sections.length} bölüm)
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
            {sections.map((sec) => (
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
                  {formatSectionConstraints(sec)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

interface ArticleSnapshotCellProps {
  item?: IssuePlanArticleItem;
  sectionTextClass: string;
  emptyLabel: string;
  emptyClassName: string;
}

const ArticleSnapshotCell: React.FC<ArticleSnapshotCellProps> = ({
  item,
  sectionTextClass,
  emptyLabel,
  emptyClassName,
}) => {
  if (!item) {
    return <span className={emptyClassName}>{emptyLabel}</span>;
  }
  return (
    <div>
      <div>
        #{item.position} · {item.estimatedPages.min}–{item.estimatedPages.max} s.
      </div>
      <div className={`text-[10px] ${sectionTextClass}`}>{item.sectionLabel}</div>
    </div>
  );
};

interface SectionAndBindingCellProps {
  row: ArticleDiffRow;
}

const SectionAndBindingCell: React.FC<SectionAndBindingCellProps> = ({ row }) => {
  const showTransition = row.sectionChanged && row.draftItem && row.candidateItem;
  const fallbackSection = row.candidateItem?.sectionLabel ?? row.draftItem?.sectionLabel ?? '—';
  return (
    <td className="py-2 px-3 text-[11px]">
      {showTransition ? (
        <div className="text-[#9A3412] font-medium">
          {row.draftItem!.sectionLabel} → {row.candidateItem!.sectionLabel}
        </div>
      ) : (
        <div className="text-[#57534E]">{fallbackSection}</div>
      )}
      <div className="font-mono text-[10px] text-[#625C56] mt-0.5">
        {formatBindingSummary(row)}
      </div>
    </td>
  );
};

interface DraftCandidateDiffRowProps {
  row: ArticleDiffRow;
}

const DraftCandidateDiffRow: React.FC<DraftCandidateDiffRowProps> = ({ row }) => {
  const positionDelta = getPositionDeltaPresentation(row);
  const pageDelta = getPageDeltaPresentation(row);
  const statusBadge = getDiffRowStatusBadge(row);

  return (
    <tr data-testid={`diff-row-${row.articleId}`} className={getDiffRowClassName(row)}>
      <td className="py-2 px-3">
        <div className="font-medium text-[#1C1917]">{row.title}</div>
        <div className="font-mono text-[10px] text-[#625C56]">{row.articleId}</div>
      </td>
      <td className="py-2 px-3 font-mono text-[11px] text-[#57534E]">
        <ArticleSnapshotCell
          item={row.draftItem}
          sectionTextClass="text-[#625C56]"
          emptyLabel="Yok"
          emptyClassName="text-[#9CA3AF]"
        />
      </td>
      <td className="py-2 px-3 font-mono text-[11px] text-[#1C1917]">
        <ArticleSnapshotCell
          item={row.candidateItem}
          sectionTextClass="text-[#57534E]"
          emptyLabel="Sonraki sayıya ertelendi"
          emptyClassName="text-[#92400E] font-sans font-medium"
        />
      </td>
      <td className="py-2 px-3 font-mono tabular-nums text-right">
        <span className={positionDelta.className}>{positionDelta.text}</span>
      </td>
      <td className="py-2 px-3 font-mono tabular-nums text-right">
        <span className={pageDelta.className}>{pageDelta.text}</span>
      </td>
      <SectionAndBindingCell row={row} />
      <td className="py-2 px-3 text-right">
        <span className={`inline-block px-2 py-0.5 rounded text-[10px] ${statusBadge.className}`}>
          {statusBadge.label}
        </span>
      </td>
    </tr>
  );
};

interface DraftCandidateDiffTableProps {
  diffRows: readonly ArticleDiffRow[];
  changedCount: number;
  deferredCount: number;
}

const DraftCandidateDiffTable: React.FC<DraftCandidateDiffTableProps> = ({
  diffRows,
  changedCount,
  deferredCount,
}) => {
  if (diffRows.length === 0) return null;
  return (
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
              <DraftCandidateDiffRow key={row.articleId} row={row} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

interface CandidatePlacementsTableProps {
  placements: readonly PlannedArticlePlacement[];
  articleById: ReadonlyMap<string, StructuredArticle>;
}

const CandidatePlacementsTable: React.FC<CandidatePlacementsTableProps> = ({
  placements,
  articleById,
}) => {
  if (placements.length === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-[#57534E]">
          Sezgisel Sayfa Yerleşim Çizelgesi ({placements.length} makale)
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

function useSelectedCandidate(optimizationPreview: IssuePlanOptimizePreviewResponse | null) {
  const candidates = optimizationPreview?.candidatePlans ?? [];
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(
    candidates[0]?.candidateId ?? null
  );

  useEffect(() => {
    const nextCandidates = optimizationPreview?.candidatePlans ?? [];
    if (nextCandidates.length === 0) {
      setSelectedCandidateId(null);
      return;
    }
    setSelectedCandidateId((prev) =>
      prev && nextCandidates.some((c) => c.candidateId === prev)
        ? prev
        : nextCandidates[0].candidateId
    );
  }, [optimizationPreview]);

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.candidateId === selectedCandidateId) ?? candidates[0] ?? null,
    [candidates, selectedCandidateId]
  );

  return { candidates, selectedCandidate, setSelectedCandidateId };
}

interface OptimizationPreviewBodyProps {
  optimizationPreview: IssuePlanOptimizePreviewResponse;
  candidates: readonly AlternativeIssuePlanProposal[];
  selectedCandidate: AlternativeIssuePlanProposal | null;
  diffRows: readonly ArticleDiffRow[];
  articleById: ReadonlyMap<string, StructuredArticle>;
  undoDisabled: boolean;
  stageDisabled: boolean;
  externalPlanChanged: boolean;
  isPreviewStale: boolean;
  stagedInfo: StagedPreviewInfo | null;
  canUndoStage: boolean;
  onSelectCandidate: (candidateId: string) => void;
  onStageCandidate: (candidate: AlternativeIssuePlanProposal) => void;
  onUndoStage: () => void;
}

const OptimizationPreviewBody: React.FC<OptimizationPreviewBodyProps> = ({
  optimizationPreview,
  candidates,
  selectedCandidate,
  diffRows,
  articleById,
  undoDisabled,
  stageDisabled,
  externalPlanChanged,
  isPreviewStale,
  stagedInfo,
  canUndoStage,
  onSelectCandidate,
  onStageCandidate,
  onUndoStage,
}) => {
  const changedCount = diffRows.filter((r) => r.hasAnyChange).length;
  const deferredCount = diffRows.filter((r) => r.isDeferred).length;
  const activeSections = selectedCandidate?.sections ?? optimizationPreview.sections;
  const activePlacements = selectedCandidate?.placements ?? optimizationPreview.placements;

  return (
    <div className="space-y-5">
      <BudgetSummaryTiles budgetReport={optimizationPreview.budgetReport} />
      <BudgetDiagnosticsAlert diagnostics={optimizationPreview.budgetReport.diagnostics} />
      <CandidatePlansSection
        candidates={candidates}
        selectedCandidate={selectedCandidate}
        stagedInfo={stagedInfo}
        undoDisabled={undoDisabled}
        stageDisabled={stageDisabled}
        externalPlanChanged={externalPlanChanged}
        isPreviewStale={isPreviewStale}
        canUndoStage={canUndoStage}
        onSelectCandidate={onSelectCandidate}
        onStageCandidate={onStageCandidate}
        onUndoStage={onUndoStage}
      />
      <SectionSummaryTable sections={activeSections} />
      {selectedCandidate && (
        <DraftCandidateDiffTable
          diffRows={diffRows}
          changedCount={changedCount}
          deferredCount={deferredCount}
        />
      )}
      <CandidatePlacementsTable placements={activePlacements} articleById={articleById} />
    </div>
  );
};

interface StageGuardFlags {
  undoDisabled: boolean;
  externalPlanChanged: boolean;
  isPreviewStale: boolean;
  hasSelectedCandidate: boolean;
}

function isStageActionDisabled(flags: StageGuardFlags): boolean {
  return (
    flags.undoDisabled ||
    flags.externalPlanChanged ||
    flags.isPreviewStale ||
    !flags.hasSelectedCandidate
  );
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
  const { candidates, selectedCandidate, setSelectedCandidateId } =
    useSelectedCandidate(optimizationPreview);

  const diffRows = useMemo(
    () => buildArticleDiffRows(draftItems, selectedCandidate, articleById),
    [draftItems, selectedCandidate, articleById]
  );

  if (!previewError && !optimizationPreview) return null;

  const undoDisabled = isBusy || isSaving;
  const stageDisabled = isStageActionDisabled({
    undoDisabled,
    externalPlanChanged,
    isPreviewStale,
    hasSelectedCandidate: Boolean(selectedCandidate),
  });

  return (
    <section
      aria-labelledby="optimization-preview-heading"
      className="space-y-4 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4"
    >
      <PreviewHeader planVersion={optimizationPreview?.planVersion} onClose={onClose} />

      {previewError && (
        <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626]">
          Önizleme Hatası: {previewError}
        </div>
      )}

      {optimizationPreview && (
        <OptimizationPreviewBody
          optimizationPreview={optimizationPreview}
          candidates={candidates}
          selectedCandidate={selectedCandidate}
          diffRows={diffRows}
          articleById={articleById}
          undoDisabled={undoDisabled}
          stageDisabled={stageDisabled}
          externalPlanChanged={externalPlanChanged}
          isPreviewStale={isPreviewStale}
          stagedInfo={stagedInfo}
          canUndoStage={canUndoStage}
          onSelectCandidate={setSelectedCandidateId}
          onStageCandidate={onStageCandidate}
          onUndoStage={onUndoStage}
        />
      )}
    </section>
  );
};
