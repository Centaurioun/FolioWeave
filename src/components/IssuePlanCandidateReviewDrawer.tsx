import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Lock,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AlternativeIssuePlanProposal,
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssueSectionConstraint,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { IssuePlanOptimizePreviewResponse } from '../lib/api.ts';
import {
  evaluateCandidateSectionCompatibility,
  evaluateCandidateStagingGate,
  stageCandidateIntoDraftItems,
} from '../lib/issue-plan-candidate-staging.ts';

type DrawerStep = 1 | 2 | 3;

export interface IssuePlanCandidateReviewDrawerProps {
  isOpen: boolean;
  preview: IssuePlanOptimizePreviewResponse;
  currentPlanVersion: number;
  externalPlanChanged: boolean;
  previewInputKey: string | null;
  currentInputKey: string;
  currentItems: ReadonlyArray<IssuePlanArticleItem>;
  sectionConstraints: ReadonlyArray<IssueSectionConstraint>;
  articles: ReadonlyArray<StructuredArticle>;
  idmlReports: Record<string, IdmlInspectionReport>;
  isPreviewing: boolean;
  onClose: () => void;
  onRerunPreview?: () => void;
  onReloadPlan?: () => void;
  onStageCandidate: (
    candidate: AlternativeIssuePlanProposal,
    stagedItems: IssuePlanArticleItem[]
  ) => void;
}

const STEP_LABELS: ReadonlyArray<{ step: DrawerStep; title: string }> = [
  { step: 1, title: '1. Adaylar ve Bölümler' },
  { step: 2, title: '2. Erteleme ve Kısıtlar' },
  { step: 3, title: '3. Sezgisel Onay ve Aktarım' },
];

function formatParityLabel(parity: 'any' | 'recto' | 'verso'): string {
  if (parity === 'recto') return 'Recto (sağ)';
  if (parity === 'verso') return 'Verso (sol)';
  return 'Kısıt yok';
}

function formatBudgetBounds(section: AlternativeIssuePlanProposal['sections'][number]): string {
  const parts: string[] = [];
  if (section.lockedStartPage !== undefined) {
    parts.push(`başlangıç: s.${section.lockedStartPage}`);
  }
  if (section.fixedPageCount !== undefined) {
    parts.push(`sabit: ${section.fixedPageCount} s.`);
  }
  if (section.minPageBudget !== undefined) {
    parts.push(`min: ${section.minPageBudget} s.`);
  }
  if (section.maxPageBudget !== undefined) {
    parts.push(`max: ${section.maxPageBudget} s.`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Serbest';
}

export const IssuePlanCandidateReviewDrawer: React.FC<IssuePlanCandidateReviewDrawerProps> = ({
  isOpen,
  preview,
  currentPlanVersion,
  externalPlanChanged,
  previewInputKey,
  currentInputKey,
  currentItems,
  sectionConstraints,
  articles,
  idmlReports,
  isPreviewing,
  onClose,
  onRerunPreview,
  onReloadPlan,
  onStageCandidate,
}) => {
  const candidates = preview.candidatePlans;
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>(
    candidates[0]?.candidateId ?? ''
  );
  const [step, setStep] = useState<DrawerStep>(1);
  const [heuristicAcknowledged, setHeuristicAcknowledged] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setStep(1);
    setHeuristicAcknowledged(false);
    setSelectedCandidateId((prev) =>
      candidates.some((c) => c.candidateId === prev) ? prev : (candidates[0]?.candidateId ?? '')
    );
  }, [isOpen, candidates]);

  useEffect(() => {
    if (!isOpen) return;
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const articleById = useMemo(() => {
    const map = new Map<string, StructuredArticle>();
    for (const article of articles) {
      map.set(article.articleId, article);
    }
    return map;
  }, [articles]);

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.candidateId === selectedCandidateId) ?? candidates[0] ?? null,
    [candidates, selectedCandidateId]
  );

  const sectionCompatibility = useMemo(() => {
    if (!selectedCandidate) {
      return {
        compatible: false,
        emptySectionIds: [],
        emptySectionLabels: [],
        missingLockedArticleIds: [],
        unknownSectionIds: [],
        issues: ['Seçili optimizasyon adayı bulunamadı.'],
        preservedBindings: [],
      };
    }
    return evaluateCandidateSectionCompatibility(
      selectedCandidate,
      currentItems,
      sectionConstraints
    );
  }, [selectedCandidate, currentItems, sectionConstraints]);

  const gate = useMemo(
    () =>
      evaluateCandidateStagingGate({
        previewPlanVersion: preview.planVersion,
        currentPlanVersion,
        externalPlanChanged,
        previewInputKey,
        currentInputKey,
        previewInputDigest: preview.inputDigest,
        sectionCompatibility,
        heuristicAcknowledged,
      }),
    [
      preview.planVersion,
      preview.inputDigest,
      currentPlanVersion,
      externalPlanChanged,
      previewInputKey,
      currentInputKey,
      sectionCompatibility,
      heuristicAcknowledged,
    ]
  );

  if (!isOpen) return null;

  const hasFreshnessBlock =
    gate.isStalePlanVersion || externalPlanChanged || gate.hasDraftInputDrift;

  const handleSelectCandidate = (candidateId: string) => {
    setSelectedCandidateId(candidateId);
    setHeuristicAcknowledged(false);
  };

  const handleStage = () => {
    if (!selectedCandidate || !gate.canStage) return;
    const stagedItems = stageCandidateIntoDraftItems(selectedCandidate, currentItems);
    onStageCandidate(selectedCandidate, stagedItems);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45"
      role="dialog"
      aria-modal="true"
      aria-labelledby="candidate-review-drawer-title"
    >
      <div className="flex h-full w-full max-w-4xl flex-col border-l border-[#D6CEBE] bg-[#FBF9F5] shadow-xl">
        {/* Drawer Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[#E7E2D8] bg-white px-5 py-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#625C56]">
              Rehberli Optimizasyon Adayı İnceleme Çekmecesi
            </p>
            <h2
              id="candidate-review-drawer-title"
              className="mt-0.5 text-lg font-serif-editorial font-semibold text-[#1C1917]"
            >
              Aday Planları İncele ve Yerel Taslağa Aktar
            </h2>
            <p className="mt-1 text-xs text-[#57534E]">
              Bu çekmece yalnızca yerel taslak akışını (<code className="font-mono text-[11px]">items</code>) günceller;{' '}
              <code className="font-mono text-[11px]">PATCH /api/issue-plans</code> isteği göndermez. Kalıcı kayıt için{' '}
              <strong>Doğrula ve Kaydet</strong> adımını kullanın.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Aday inceleme çekmecesini kapat"
            className="inline-flex items-center gap-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
          >
            <X className="h-3.5 w-3.5" />
            <span>Kapat</span>
          </button>
        </div>

        {/* Persistent Non-Native & Human-in-the-Loop Disclosure Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] bg-[#F3EFE6] px-5 py-2 text-[11px] text-[#57534E]">
          <div className="flex flex-wrap items-center gap-2 font-mono">
            <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 text-[#1C1917]">
              heuristic-unmeasured
            </span>
            <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 text-[#1C1917]">
              nativeLayoutVerified: false
            </span>
            <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 text-[#1C1917]">
              humanApprovalRequired: true
            </span>
          </div>
          <div className="font-mono text-[#625C56]">
            Önizleme sürümü: {preview.planVersion !== null ? `v${preview.planVersion}` : 'yok'} · Aktif: v
            {currentPlanVersion}
            {preview.inputDigest ? ` · Özet: ${preview.inputDigest.slice(0, 12)}` : ''}
          </div>
        </div>

        {/* Stepper Navigation */}
        <nav
          aria-label="Aday inceleme adımları"
          className="grid grid-cols-3 gap-2 border-b border-[#E7E2D8] bg-white px-5 py-3"
        >
          {STEP_LABELS.map(({ step: stepNumber, title }) => {
            const isActive = step === stepNumber;
            const isCompleted = step > stepNumber;
            return (
              <button
                key={stepNumber}
                type="button"
                onClick={() => setStep(stepNumber)}
                aria-current={isActive ? 'step' : undefined}
                className={`rounded-md border px-3 py-2 text-left text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${
                  isActive
                    ? 'border-[#9A3412] bg-[#FFF7ED] text-[#7C2D12]'
                    : isCompleted
                    ? 'border-[#16A34A] bg-white text-[#137A3B] hover:bg-[#F3EFE6]'
                    : 'border-[#E7E2D8] bg-[#FBF9F5] text-[#57534E] hover:bg-[#F3EFE6]'
                }`}
              >
                {title}
              </button>
            );
          })}
        </nav>

        {/* Scrollable Body */}
        <div
          tabIndex={0}
          aria-label="Aday inceleme içeriği"
          className="flex-1 space-y-5 overflow-y-auto px-5 py-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
        >
          {/* Freshness / Drift Blocking Banner */}
          {hasFreshnessBlock && (
            <div
              role="alert"
              className="space-y-2 rounded-md border border-[#DC2626] bg-white p-3.5 text-xs text-[#991B1B]"
            >
              <div className="flex items-center gap-2 font-semibold">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Önizleme güncel değil — taslağa aktarım engellendi</span>
              </div>
              <ul className="list-disc list-inside space-y-1 text-[#7C2D12]">
                {gate.isStalePlanVersion && (
                  <li>
                    Önizleme v{preview.planVersion ?? '—'} sürümü için hesaplandı, ancak aktif plan v
                    {currentPlanVersion}.
                  </li>
                )}
                {externalPlanChanged && (
                  <li>
                    Sayı planı başka bir oturumda güncellendi. Güncel planı yükleyip önizlemeyi yeniden çalıştırın.
                  </li>
                )}
                {gate.hasDraftInputDrift && (
                  <li>
                    Önizleme çalıştırıldıktan sonra taslak girdileri değişti. Güncel taslakla yeniden önizleme alın.
                  </li>
                )}
              </ul>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {onRerunPreview && !externalPlanChanged && (
                  <button
                    type="button"
                    disabled={isPreviewing}
                    onClick={onRerunPreview}
                    className="inline-flex items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6] disabled:opacity-50"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{isPreviewing ? 'Önizleniyor…' : 'Önizlemeyi Yenile'}</span>
                  </button>
                )}
                {onReloadPlan && (gate.isStalePlanVersion || externalPlanChanged) && (
                  <button
                    type="button"
                    onClick={onReloadPlan}
                    className="inline-flex items-center gap-1.5 rounded border border-[#D97706] bg-white px-3 py-1.5 text-xs font-medium text-[#7C2D12] hover:bg-[#FFFBEB]"
                  >
                    Güncel Planı Yükle
                  </button>
                )}
              </div>
            </div>
          )}

          {!selectedCandidate ? (
            <div className="rounded-md border border-[#E7E2D8] bg-white p-4 text-xs text-[#57534E]">
              Bu önizleme için incelenebilir optimizasyon adayı döndürülmedi.
            </div>
          ) : step === 1 ? (
            <div className="space-y-5">
              {/* Candidate Cards */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                  Optimizasyon Adayları ({candidates.length})
                </h3>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {candidates.map((candidate) => {
                    const isSelected = candidate.candidateId === selectedCandidate.candidateId;
                    return (
                      <button
                        key={candidate.candidateId}
                        type="button"
                        onClick={() => handleSelectCandidate(candidate.candidateId)}
                        aria-pressed={isSelected}
                        className={`rounded-md border p-3.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412] ${
                          isSelected
                            ? 'border-[#9A3412] bg-[#FFF7ED]'
                            : 'border-[#D6CEBE] bg-white hover:bg-[#FBF9F5]'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[#1C1917]">
                            {candidate.label}
                          </span>
                          <span className="rounded border border-[#D6CEBE] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#57534E]">
                            {candidate.strategy}
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs text-[#57534E]">{candidate.explanation}</p>
                        <div className="mt-2.5 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                          <span className="rounded bg-[#F3EFE6] px-2 py-0.5 text-[#1C1917]">
                            {candidate.totalMinPages}–{candidate.totalMaxPages} s.
                          </span>
                          <span
                            className={`rounded px-2 py-0.5 ${
                              candidate.fitsTargetBudgetAtMin
                                ? 'bg-[#DCFCE7] text-[#137A3B]'
                                : 'bg-[#FEE2E2] text-[#991B1B]'
                            }`}
                          >
                            {candidate.fitsTargetBudgetAtMin ? 'Min bütçeye uygun' : 'Min bütçe aşımı'}
                          </span>
                          <span className="rounded bg-[#F3EFE6] px-2 py-0.5 text-[#57534E]">
                            Ertelenen: {candidate.deferredArticleIds.length}
                          </span>
                        </div>
                        {candidate.resolvedViolationCodes.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1">
                            {candidate.resolvedViolationCodes.map((code) => (
                              <span
                                key={code}
                                className="rounded border border-[#16A34A] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#137A3B]"
                              >
                                Çözülen: {code}
                              </span>
                            ))}
                          </div>
                        )}
                        {candidate.tradeoffs.length > 0 && (
                          <ul className="mt-2 list-disc list-inside space-y-0.5 text-[11px] text-[#625C56]">
                            {candidate.tradeoffs.map((tradeoff, idx) => (
                              <li key={idx}>{tradeoff}</li>
                            ))}
                          </ul>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* PlannedSectionSummary[] Table */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                  Bölüm Özeti — {selectedCandidate.label} ({selectedCandidate.sections.length} Bölüm)
                </h3>
                <div
                  tabIndex={0}
                  aria-label="Seçili aday bölüm özeti tablosu"
                  className="overflow-x-auto rounded border border-[#E7E2D8] bg-white"
                >
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                        <th className="px-3 py-2 font-semibold">Bölüm</th>
                        <th className="px-3 py-2 font-semibold text-right">Makale</th>
                        <th className="px-3 py-2 font-semibold text-right">Sayfa Aralığı</th>
                        <th className="px-3 py-2 font-semibold text-right">Tahmini</th>
                        <th className="px-3 py-2 font-semibold text-right">Parite</th>
                        <th className="px-3 py-2 font-semibold">Bütçe Sınırları</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E7E2D8]">
                      {selectedCandidate.sections.map((section) => (
                        <tr key={section.sectionId}>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5 font-medium text-[#1C1917]">
                              <span>{section.sectionLabel}</span>
                              {section.locked && (
                                <span className="inline-flex items-center gap-0.5 rounded bg-[#FFF7ED] px-1.5 py-0.5 text-[10px] text-[#9A3412]">
                                  <Lock className="h-2.5 w-2.5" />
                                  Kilitli
                                </span>
                              )}
                            </div>
                            <div className="font-mono text-[10px] text-[#625C56]">
                              {section.sectionRole} · {section.sectionId}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {section.articleIds.length}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            s.{section.startPageMin}–{section.endPageMin} / s.{section.startPageMax}–
                            {section.endPageMax}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {section.estimatedMinPages}–{section.estimatedMaxPages} s.
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            +{section.parityPaddingPages} ({formatParityLabel(section.startPageParity)})
                          </td>
                          <td className="px-3 py-2 text-[#57534E]">{formatBudgetBounds(section)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Selected Candidate Placements Table */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                  Seçili Aday Makale Yerleşimi ({selectedCandidate.placements.length} Makale)
                </h3>
                <div
                  tabIndex={0}
                  aria-label="Seçili aday yerleşim tablosu"
                  className="overflow-x-auto rounded border border-[#E7E2D8] bg-white"
                >
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                        <th className="px-3 py-2 font-semibold">Sıra</th>
                        <th className="px-3 py-2 font-semibold">Makale</th>
                        <th className="px-3 py-2 font-semibold">Bölüm</th>
                        <th className="px-3 py-2 font-semibold text-right">Min Aralık</th>
                        <th className="px-3 py-2 font-semibold text-right">Max Aralık</th>
                        <th className="px-3 py-2 font-semibold text-right">Parite</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E7E2D8]">
                      {selectedCandidate.placements.map((placement) => (
                        <tr key={placement.articleId}>
                          <td className="px-3 py-2 font-mono tabular-nums">
                            #{placement.position}
                            {placement.locked ? ' [Kilitli]' : ''}
                          </td>
                          <td className="px-3 py-2 font-medium text-[#1C1917]">
                            {articleById.get(placement.articleId)?.title ?? placement.articleId}
                          </td>
                          <td className="px-3 py-2 text-[#57534E]">{placement.sectionLabel}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            s.{placement.startPageMin}–{placement.endPageMin}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            s.{placement.startPageMax}–{placement.endPageMax}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            +{placement.parityPaddingBeforeMin}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : step === 2 ? (
            <div className="space-y-5">
              {/* Deferred Articles Impact */}
              <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                  Ertelenen Makaleler ({selectedCandidate.deferredArticleIds.length})
                </h3>
                {selectedCandidate.deferredArticleIds.length === 0 ? (
                  <p className="flex items-center gap-2 text-xs text-[#137A3B]">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>
                      Bu aday mevcut taslaktaki hiçbir makaleyi ertelemiyor; tüm makaleler sayıda korunuyor.
                    </span>
                  </p>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-[#7C2D12]">
                      Aşağıdaki kilitsiz makaleler hedef sayfa bütçesini korumak için yerel taslaktan çıkarılarak
                      sonraki sayı havuzuna ertelenecektir:
                    </p>
                    <ul className="list-disc list-inside space-y-1 text-xs text-[#1C1917]">
                      {selectedCandidate.deferredArticleIds.map((articleId) => {
                        const article = articleById.get(articleId);
                        return (
                          <li key={articleId}>
                            <span className="font-medium">{article?.title ?? articleId}</span>{' '}
                            <code className="font-mono text-[11px] text-[#625C56]">({articleId})</code>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>

              {/* Section Constraints Compatibility */}
              <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                  Bölüm Kısıtı Uyumluluğu ({sectionConstraints.length} Kısıt)
                </h3>
                {sectionCompatibility.compatible ? (
                  <p className="flex items-center gap-2 text-xs text-[#137A3B]">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>
                      {sectionConstraints.length > 0
                        ? 'Tüm kalıcı bölüm kısıtları uyumlu; hiçbir bölüm üyesiz kalmıyor ve kilitli makaleler korunuyor.'
                        : 'Tanımlı kalıcı bölüm kısıtı yok; kilitli makale ihlali bulunmadı.'}
                    </span>
                  </p>
                ) : (
                  <div
                    role="alert"
                    className="space-y-1.5 rounded border border-[#DC2626] bg-[#FEF2F2] p-3 text-xs text-[#991B1B]"
                  >
                    <div className="flex items-center gap-1.5 font-semibold">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span>Bölüm kısıtı uyumsuzluğu tespit edildi — aktarım engellendi</span>
                    </div>
                    <ul className="list-disc list-inside space-y-1">
                      {sectionCompatibility.issues.map((issue, idx) => (
                        <li key={idx}>{issue}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {/* Preserved IDML Story Bindings */}
              <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
                  Korunacak IDML Öykü Bağlantıları ({sectionCompatibility.preservedBindings.length})
                </h3>
                <p className="text-xs text-[#57534E]">
                  Sayıda tutulan makalelerdeki mevcut <code className="font-mono text-[11px]">targetIssueFileId</code> ve{' '}
                  <code className="font-mono text-[11px]">targetStoryId</code> bağlantıları (kilitsiz makaleler dahil)
                  taslağa aktarım sırasında korunur.
                </p>
                {sectionCompatibility.preservedBindings.length === 0 ? (
                  <p className="text-xs text-[#625C56]">
                    Korunan makalelerde mevcut bir IDML öykü bağlantısı bulunmuyor.
                  </p>
                ) : (
                  <div
                    tabIndex={0}
                    aria-label="Korunacak IDML öykü bağlantıları tablosu"
                    className="overflow-x-auto rounded border border-[#E7E2D8]"
                  >
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#E7E2D8] bg-[#F3EFE6] text-[#57534E]">
                          <th className="px-3 py-2 font-semibold">Makale</th>
                          <th className="px-3 py-2 font-semibold">IDML Dosyası</th>
                          <th className="px-3 py-2 font-semibold">Story</th>
                          <th className="px-3 py-2 font-semibold">Durum</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8]">
                        {sectionCompatibility.preservedBindings.map((binding) => (
                          <tr key={binding.articleId}>
                            <td className="px-3 py-2 font-medium text-[#1C1917]">
                              {articleById.get(binding.articleId)?.title ?? binding.articleId}
                            </td>
                            <td className="px-3 py-2 font-mono text-[11px] text-[#57534E]">
                              {idmlReports[binding.targetIssueFileId]?.fileName ??
                                binding.targetIssueFileId}
                            </td>
                            <td className="px-3 py-2 font-mono text-[11px] text-[#1C1917]">
                              {binding.targetStoryId}
                            </td>
                            <td className="px-3 py-2 font-mono text-[11px] text-[#137A3B]">
                              {binding.bindingStatus} · korunacak
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Step 3 Summary */}
              <div className="space-y-3 rounded-md border border-[#E7E2D8] bg-white p-4 text-xs">
                <div className="flex items-center gap-2 font-semibold text-[#1C1917]">
                  <ShieldCheck className="h-4 w-4 text-[#9A3412]" />
                  <span>Taslağa Aktarım Özeti</span>
                </div>
                <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
                    <dt className="text-[#625C56]">Seçili Aday</dt>
                    <dd className="mt-0.5 font-semibold text-[#1C1917]">
                      {selectedCandidate.label}{' '}
                      <span className="font-mono text-[11px] font-normal text-[#57534E]">
                        ({selectedCandidate.strategy})
                      </span>
                    </dd>
                  </div>
                  <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
                    <dt className="text-[#625C56]">Sezgisel Sayfa Aralığı</dt>
                    <dd className="mt-0.5 font-mono font-semibold text-[#1C1917]">
                      {selectedCandidate.totalMinPages}–{selectedCandidate.totalMaxPages} s. (hedef:{' '}
                      {preview.budgetReport.targetPageBudget} s.)
                    </dd>
                  </div>
                  <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
                    <dt className="text-[#625C56]">Sayıda Tutulan / Ertelenen</dt>
                    <dd className="mt-0.5 font-mono font-semibold text-[#1C1917]">
                      {selectedCandidate.plan.articles.length} tutulan ·{' '}
                      {selectedCandidate.deferredArticleIds.length} ertelenen
                    </dd>
                  </div>
                  <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
                    <dt className="text-[#625C56]">Korunan IDML Öykü Bağlantısı</dt>
                    <dd className="mt-0.5 font-mono font-semibold text-[#137A3B]">
                      {sectionCompatibility.preservedBindings.length} bağlantı korunacak
                    </dd>
                  </div>
                </dl>
              </div>

              {/* Explicit Heuristic Estimate Acknowledgment */}
              <div className="space-y-3 rounded-md border border-[#D97706] bg-[#FFFBEB] p-4 text-xs text-[#7C2D12]">
                <p className="font-semibold">Zorunlu Sezgisel Tahmin ve İnsan Onayı Beyanı</p>
                <p>
                  Bu adaydaki sayfa sayıları gerçek Adobe InDesign dizgisiyle ölçülmemiştir (
                  <code className="font-mono text-[11px]">heuristic-unmeasured</code>,{' '}
                  <code className="font-mono text-[11px]">nativeLayoutVerified: false</code>,{' '}
                  <code className="font-mono text-[11px]">humanApprovalRequired: true</code>). Taslağa
                  aktarma işlemi sunucuya kayıt göndermez; kalıcı kayıt için ana ekrandaki{' '}
                  <strong>Doğrula ve Kaydet</strong> düğmesiyle sürüm denetimli kayıt yapılmalıdır.
                </p>
                <label className="flex items-start gap-2.5 rounded border border-[#E7E2D8] bg-white p-3 text-[#1C1917]">
                  <input
                    type="checkbox"
                    checked={heuristicAcknowledged}
                    onChange={(event) => setHeuristicAcknowledged(event.target.checked)}
                    className="mt-0.5 accent-[#9A3412]"
                  />
                  <span>
                    Aktarılacak sayfa tahminlerinin{' '}
                    <code className="font-mono text-[11px]">heuristic-unmeasured</code>,{' '}
                    <code className="font-mono text-[11px]">nativeLayoutVerified: false</code> ve{' '}
                    <code className="font-mono text-[11px]">humanApprovalRequired: true</code>{' '}
                    koşullarına tabi olduğunu, yerel taslağa aktarımın otomatik kaydetme yapmadığını
                    onaylıyorum.
                  </span>
                </label>
              </div>

              {gate.blockingReasons.length > 0 && !heuristicAcknowledged && !hasFreshnessBlock && !gate.hasSectionIncompatibility && (
                <p className="text-xs text-[#625C56]">
                  Devam etmek için yukarıdaki sezgisel tahmin onay kutusunu işaretleyin.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Drawer Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E7E2D8] bg-white px-5 py-3.5">
          <div className="flex items-center gap-2">
            {step > 1 && (
              <button
                type="button"
                onClick={() => setStep((prev) => (prev === 3 ? 2 : 1))}
                className="inline-flex items-center gap-1 rounded-md border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#F3EFE6]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>Önceki Adım</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md bg-[#EBE6DF] px-3.5 py-2 text-xs font-medium text-[#1C1917] hover:bg-[#DFD9CE]"
            >
              İptal
            </button>
            {step < 3 ? (
              <button
                type="button"
                disabled={!selectedCandidate}
                onClick={() => setStep((prev) => (prev === 1 ? 2 : 3))}
                className="inline-flex items-center gap-1 rounded-md bg-[#1C1917] px-4 py-2 text-xs font-medium text-white hover:bg-[#292524] disabled:opacity-50"
              >
                <span>Sonraki Adım</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!gate.canStage}
                onClick={handleStage}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#9A3412] px-4 py-2 text-xs font-medium text-white hover:bg-[#7C2D12] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>Adayı Taslağa Aktar</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
