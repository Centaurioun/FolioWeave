import React, { useEffect, useState } from 'react';
import type { ProjectDesignDnaSummaryDto } from '../lib/api.ts';
import {
  AlertTriangle,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  DesignProfile,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';
import { validateNewDesignEraInput } from '../hooks/workbench-helpers.ts';
import {
  DesignDnaArchetypesSection,
  DesignDnaOverrideAndRecommendationsSection,
  DesignDnaRulesSection,
} from './DesignDnaReviewPanels.tsx';

function formatDriftClassification(classification: 'identical' | 'compatible-evolution' | 'breaking-redesign'): string {
  if (classification === 'identical') return 'Özdeş Dönem';
  if (classification === 'compatible-evolution') return 'Uyumlu Evrim';
  return 'Kırıcı Yeniden Tasarım';
}

export const DesignDnaView: React.FC<{
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  articles?: StructuredArticle[];
  idmlCount?: number;
  isBusy?: boolean;
  selectedEraId?: string;
  isLoadingEra?: boolean;
  isEraSynced?: boolean;
  eraError?: string | null;
  actionError?: string | null;
  onSelectEra?: (eraId: string) => void;
  onRetryEraLoad?: () => void;
  onDismissActionError?: () => void;
  onExtractDesignDna?: (options?: { eraId?: string; eraLabel?: string }) => Promise<boolean | void> | void;
  onReviewRule?: (
    ruleId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) => Promise<void> | void;
  onReviewArchetype?: (
    archetypeId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) => Promise<void> | void;
  onRecordOverride?: (payload: {
    articleId?: string;
    targetDesignEraId: string;
    selectedDesignEraId: string;
    selectedArchetypeId: string;
    actorId: string;
    reason: string;
    overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
    expectedStateVersion: number;
  }) => Promise<unknown> | void;
}> = ({
  designProfile,
  designDna,
  articles = [],
  idmlCount = 0,
  isBusy = false,
  selectedEraId: controlledSelectedEraId,
  isLoadingEra = false,
  isEraSynced = true,
  eraError = null,
  actionError = null,
  onSelectEra,
  onRetryEraLoad,
  onDismissActionError,
  onExtractDesignDna,
  onReviewRule,
  onReviewArchetype,
  onRecordOverride,
}) => {
  const activeEraId = designDna?.activeEraId ?? 'era-2026-default';
  const [uncontrolledSelectedEraId, setUncontrolledSelectedEraId] = useState<string>(activeEraId);
  const selectedEraId = controlledSelectedEraId?.trim() || uncontrolledSelectedEraId;
  const [showNewEraForm, setShowNewEraForm] = useState<boolean>(false);
  const [newEraId, setNewEraId] = useState<string>('');
  const [newEraLabel, setNewEraLabel] = useState<string>('');
  const [newEraValidationError, setNewEraValidationError] = useState<string | null>(null);
  const [selectedArticleId, setSelectedArticleId] = useState<string>(articles[0]?.articleId ?? '');
  const [selectedOverrideArchetypeId, setSelectedOverrideArchetypeId] = useState<string>('');
  const [overrideReason, setOverrideReason] = useState<string>('');
  const [overrideFeedback, setOverrideFeedback] = useState<string | null>(null);
  const [overrideError, setOverrideError] = useState<string | null>(null);

  useEffect(() => {
    if (!controlledSelectedEraId) {
      setUncontrolledSelectedEraId(activeEraId);
    }
  }, [activeEraId, controlledSelectedEraId]);

  useEffect(() => {
    if (articles.length > 0 && !articles.some((a) => a.articleId === selectedArticleId)) {
      setSelectedArticleId(articles[0].articleId);
    }
  }, [articles, selectedArticleId]);

  const approvedSameEraArchetypes = (designDna?.archetypes ?? []).filter(
    (arch) =>
      arch.designEraId === selectedEraId &&
      arch.status === 'approved' &&
      arch.provenance.reviewLifecycleStatus === 'approved'
  );
  const approvedSameEraArchetypeIds = new Set(
    approvedSameEraArchetypes.map((arch) => arch.archetypeId)
  );

  useEffect(() => {
    if (
      approvedSameEraArchetypes.length > 0 &&
      !approvedSameEraArchetypes.some((a) => a.archetypeId === selectedOverrideArchetypeId)
    ) {
      setSelectedOverrideArchetypeId(approvedSameEraArchetypes[0].archetypeId);
    } else if (approvedSameEraArchetypes.length === 0 && selectedOverrideArchetypeId) {
      setSelectedOverrideArchetypeId('');
    }
  }, [approvedSameEraArchetypes, selectedOverrideArchetypeId]);

  const recommendationCandidateArchetypes = designProfile.isSampleData
    ? designProfile.archetypes
    : designProfile.archetypes.filter((arch) => approvedSameEraArchetypeIds.has(arch.archetypeId));

  const recommendations = articles.map((article) => ({
    article,
    options: designProfile.isSampleData
      ? recommendArchetypes(article, recommendationCandidateArchetypes)
      : recommendArchetypes(article, recommendationCandidateArchetypes, 3, { approvedOnly: true }),
  }));

  const eraLabelById = new Map((designDna?.eras ?? []).map((era) => [era.eraId, era.label]));
  const combinedEraIds = Array.from(
    new Set([
      ...(designDna?.eras.map((era) => era.eraId) ?? []),
      ...(designDna?.availableEraIds ?? []),
      activeEraId,
      selectedEraId,
    ].filter(Boolean))
  );
  const selectableEraOptions = combinedEraIds.map((id) => ({
    id,
    label: eraLabelById.get(id) ?? id,
  }));

  const canMutateProject = !designProfile.isSampleData && !isBusy && !isLoadingEra;
  const canMutateSelectedEra = canMutateProject && isEraSynced && !eraError;

  const handleEraChange = (nextEraId: string) => {
    setOverrideFeedback(null);
    setOverrideError(null);
    if (onSelectEra) {
      onSelectEra(nextEraId);
    } else {
      setUncontrolledSelectedEraId(nextEraId);
    }
  };

  const handleCreateEraSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setNewEraValidationError(null);
    if (!onExtractDesignDna) return;
    const validation = validateNewDesignEraInput({
      eraId: newEraId,
      eraLabel: newEraLabel,
    });
    if (!validation.valid) {
      setNewEraValidationError(validation.error);
      return;
    }
    const result = await onExtractDesignDna({
      eraId: validation.eraId,
      eraLabel: validation.eraLabel,
    });
    if (result !== false) {
      setNewEraId('');
      setNewEraLabel('');
      setShowNewEraForm(false);
    }
  };

  const handleOverrideSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setOverrideFeedback(null);
    setOverrideError(null);
    if (!onRecordOverride || !designDna) return;
    if (!canMutateSelectedEra) {
      setOverrideError('Seçili dönem verileri yüklenmeden editoryal değişiklik kaydedilemez.');
      return;
    }
    if (!selectedOverrideArchetypeId) {
      setOverrideError('Değişiklik kaydı için aynı dönemden onaylı bir arketip seçilmelidir.');
      return;
    }
    if (!overrideReason.trim()) {
      setOverrideError('Lütfen kısa bir editoryal gerekçe girin.');
      return;
    }
    try {
      await onRecordOverride({
        ...(selectedArticleId ? { articleId: selectedArticleId } : {}),
        targetDesignEraId: selectedEraId,
        selectedDesignEraId: selectedEraId,
        selectedArchetypeId: selectedOverrideArchetypeId,
        actorId: 'editor-workbench',
        reason: overrideReason.trim(),
        expectedStateVersion: designDna.stateVersion,
      });
      setOverrideReason('');
      setOverrideFeedback('Editoryal değişiklik kaydı yerel oturuma ve özet zincirine işlendi.');
    } catch (err) {
      setOverrideError((err as Error).message);
    }
  };

  return (
    <div className="space-y-6 max-w-[1120px]">
      {/* Top Workspace Header */}
      <div className="pb-5 border-b border-[#E7E2D8] flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4">
        <div>
          <span className="inline-block font-mono text-[11px] font-medium text-[#9A3412] bg-[#FFEDD5] px-2 py-0.5 rounded mb-2">
            03 / TASARIM DNA&apos;SI VE MİZANPAJ ARKETİP KÜTÜPHANESİ
          </span>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            {designProfile.publicationName}
          </h1>
          <p className="text-sm text-[#57534E] mt-1">
            Ölçümlenmiş tipografi, sayfa geometrisi ve ızgara kuralları
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <label className="sr-only" htmlFor="design-dna-era-select">
            Dönem Seçimi
          </label>
          <select
            id="design-dna-era-select"
            aria-label="Dönem Seçimi"
            value={selectedEraId}
            disabled={isBusy}
            onChange={(e) => handleEraChange(e.target.value)}
            className="bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs font-medium text-[#1C1917] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
          >
            {selectableEraOptions.map((era) => (
              <option key={era.id} value={era.id}>
                Dönem: {era.label}
              </option>
            ))}
          </select>
          {!designProfile.isSampleData && (
            <button
              type="button"
              aria-expanded={showNewEraForm}
              aria-controls="design-dna-new-era-form"
              disabled={!canMutateProject || !onExtractDesignDna || idmlCount === 0}
              onClick={() => {
                setNewEraValidationError(null);
                setShowNewEraForm((open) => !open);
              }}
              className="inline-flex items-center gap-1.5 border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 disabled:cursor-not-allowed text-[#1C1917] text-xs font-medium px-3 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Yeni Dönem Oluştur</span>
            </button>
          )}
          <button
            type="button"
            disabled={!canMutateProject || !onExtractDesignDna || idmlCount === 0}
            onClick={() => void onExtractDesignDna?.({ eraId: selectedEraId })}
            className="inline-flex items-center gap-2 bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-4 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412] focus:ring-offset-1"
          >
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Tasarım DNA&apos;sını Çıkar</span>
          </button>
        </div>
      </div>

      {/* Inline Collapsible New Era Form */}
      {showNewEraForm && !designProfile.isSampleData && (
        <form
          id="design-dna-new-era-form"
          onSubmit={(e) => void handleCreateEraSubmit(e)}
          className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#1C1917]">Yeni Tasarım Dönemi Oluştur</h2>
              <p className="text-xs text-[#57534E]">
                Mevcut IDML kaynaklarını yeni bir dönem kimliğiyle çıkararak dönemler arası stil kaymasını izleyin.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setNewEraValidationError(null);
                setShowNewEraForm(false);
              }}
              className="text-xs text-[#57534E] hover:text-[#1C1917]"
            >
              İptal
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-4">
              <label
                htmlFor="design-dna-new-era-id"
                className="block text-xs font-medium text-[#1C1917] mb-1"
              >
                Dönem Kimliği (eraId) *
              </label>
              <input
                id="design-dna-new-era-id"
                type="text"
                value={newEraId}
                onChange={(e) => {
                  setNewEraId(e.target.value);
                  if (newEraValidationError) setNewEraValidationError(null);
                }}
                placeholder="Örn: era-2026-sonbahar"
                className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs font-mono text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
              />
            </div>
            <div className="md:col-span-5">
              <label
                htmlFor="design-dna-new-era-label"
                className="block text-xs font-medium text-[#1C1917] mb-1"
              >
                Dönem Etiketi *
              </label>
              <input
                id="design-dna-new-era-label"
                type="text"
                value={newEraLabel}
                onChange={(e) => {
                  setNewEraLabel(e.target.value);
                  if (newEraValidationError) setNewEraValidationError(null);
                }}
                placeholder="Örn: 2026 Sonbahar Yeniden Tasarım"
                className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
              />
            </div>
            <div className="md:col-span-3">
              <button
                type="submit"
                disabled={!canMutateProject || !onExtractDesignDna || idmlCount === 0}
                className="w-full inline-flex items-center justify-center gap-1.5 bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-4 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
              >
                <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Yeni Dönemi Çıkar</span>
              </button>
            </div>
          </div>
          {newEraValidationError && (
            <p role="alert" className="text-xs text-[#991B1B] font-medium">
              {newEraValidationError}
            </p>
          )}
        </form>
      )}

      {/* Era Loading & Error Feedback */}
      {isLoadingEra && (
        <div
          role="status"
          className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E] flex items-center gap-2"
        >
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#9A3412]" aria-hidden="true" />
          <span>
            <strong className="font-semibold text-[#1C1917]">{selectedEraId}</strong> dönemi verileri
            yükleniyor; bu sırada inceleme işlemleri geçici olarak devre dışıdır…
          </span>
        </div>
      )}

      {eraError && (
        <div
          role="alert"
          className="p-3.5 bg-[#FEF2F2] border border-[#FCA5A5] rounded-lg text-xs text-[#991B1B] flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>
              <strong>Dönem verisi yüklenemedi:</strong> {eraError}
            </span>
          </div>
          {onRetryEraLoad && (
            <button
              type="button"
              onClick={onRetryEraLoad}
              className="inline-flex items-center gap-1.5 bg-white border border-[#FCA5A5] hover:bg-[#FEE2E2] text-[#991B1B] text-xs font-medium px-3 py-1 rounded-md transition-colors"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" />
              <span>Tekrar Dene</span>
            </button>
          )}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="p-3.5 bg-[#FEF2F2] border border-[#FCA5A5] rounded-lg text-xs text-[#991B1B] flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>
              <strong>Tasarım DNA işlem hatası:</strong> {actionError}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {onRetryEraLoad && (
              <button
                type="button"
                onClick={onRetryEraLoad}
                className="inline-flex items-center gap-1 bg-white border border-[#FCA5A5] hover:bg-[#FEE2E2] text-[#991B1B] text-xs font-medium px-2.5 py-1 rounded-md transition-colors"
              >
                <RefreshCw className="w-3 h-3" aria-hidden="true" />
                <span>Yenile</span>
              </button>
            )}
            {onDismissActionError && (
              <button
                type="button"
                onClick={onDismissActionError}
                className="text-xs underline text-[#991B1B]"
              >
                Kapat
              </button>
            )}
          </div>
        </div>
      )}

      {/* Evidence Boundary Banner */}
      <div className="p-4 bg-[#FFF7ED] border border-[#FDBA74] rounded-lg text-xs text-[#7C2D12] flex items-start gap-3">
        <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[#9A3412]" aria-hidden="true" />
        <div className="space-y-1">
          {designProfile.isSampleData ? (
            <p>
              <strong className="font-semibold">Kanıt Sınırı (Örnek Veri):</strong> Aşağıdaki{' '}
              <code className="font-mono">DesignProfile</code> ve arketipler örnek şablon verisidir (
              <code className="font-mono">status: &quot;sample-only&quot;</code>). Gerçek bir kullanıcı projesi
              oluşturup <code className="font-mono">.idml</code> dosyası içe aktardığınızda deterministik
              Tasarım DNA çıkarımı ve inceleme kontrolleri etkinleşir.
            </p>
          ) : (
            <p>
              <strong className="font-semibold">Kanıt Sınırı:</strong> Bu çalışma gerçek bir kullanıcı
              projesidir (<code className="font-mono">isSampleData: false</code>). Tüm ölçümler IDML
              kaynağından deterministik olarak çıkarılmıştır; çevrimdışı köken doğrulaması yerel InDesign
              incelemesi tamamlanana kadar doğrulanmamış kabul edilir (
              <code className="font-mono">
                isVerifiedRealProvenance: {String(designDna?.offlineProvenanceVerified ?? false)} ·
                calibratedNativeMeasurement: false
              </code>
              ).
            </p>
          )}
        </div>
      </div>

      {/* Era Drift Readout */}
      {designDna && designDna.driftReports.length > 0 && (
        <section
          aria-labelledby="era-drift-heading"
          className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 id="era-drift-heading" className="text-sm font-semibold text-[#1C1917]">
              Dönemler Arası Stil Kayması (Era Drift)
            </h2>
            <span className="font-mono text-[11px] text-[#57534E]">
              Aynı dönem yalıtımı etkin · {designDna.driftReports.length} karşılaştırma
            </span>
          </div>
          <div className="space-y-2">
            {designDna.driftReports.map((report) => (
              <div
                key={report.reportId}
                className="p-3 bg-white border border-[#E7E2D8] rounded-md text-xs space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono font-medium text-[#1C1917]">
                    {report.fromEraId} → {report.toEraId}
                  </span>
                  <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[#FFEDD5] text-[#9A3412]">
                    {formatDriftClassification(report.classification)} · skor:{' '}
                    {report.compositeDriftScore}
                  </span>
                </div>
                {report.warnings.length > 0 && (
                  <ul className="list-disc pl-4 text-[#57534E] space-y-0.5">
                    {report.warnings.map((warning, idx) => (
                      <li key={idx}>{warning}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Measured Style Readout Strip */}
      <section aria-label="Ölçümlenmiş Stil Değerleri">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white border border-[#E7E2D8] rounded-lg px-4 py-3">
            <span className="text-[11px] font-medium text-[#57534E] block mb-1">Sayfa Boyutu</span>
            <span className="text-sm font-mono tabular-nums font-semibold text-[#1C1917]">
              {designProfile.pageDimensionsMm
                ? `${designProfile.pageDimensionsMm.width} × ${designProfile.pageDimensionsMm.height} mm`
                : 'Henüz ölçülmedi'}
            </span>
          </div>
          <div className="bg-white border border-[#E7E2D8] rounded-lg px-4 py-3">
            <span className="text-[11px] font-medium text-[#57534E] block mb-1">
              Ana Metin / Satır Aralığı
            </span>
            <span className="text-sm font-mono tabular-nums font-semibold text-[#1C1917]">
              {designProfile.globalTokens.primaryBodySizePt !== null &&
              designProfile.globalTokens.primaryLeadingPt !== null
                ? `${designProfile.globalTokens.primaryBodySizePt} pt / ${designProfile.globalTokens.primaryLeadingPt} pt`
                : 'Henüz ölçülmedi'}
            </span>
          </div>
          <div className="bg-white border border-[#E7E2D8] rounded-lg px-4 py-3">
            <span className="text-[11px] font-medium text-[#57534E] block mb-1">Yazıtipi Ailesi</span>
            <span className="text-sm font-mono font-semibold text-[#1C1917]">
              {designProfile.globalTokens.fontFamilies.length > 0
                ? designProfile.globalTokens.fontFamilies.join(' · ')
                : 'Henüz çıkarılmadı'}
            </span>
          </div>
          <div className="bg-white border border-[#E7E2D8] rounded-lg px-4 py-3">
            <span className="text-[11px] font-medium text-[#57534E] block mb-1">
              Izgara ve Kenar Boşluğu
            </span>
            <span className="text-sm font-mono tabular-nums font-semibold text-[#1C1917]">
              {designProfile.globalTokens.columnGrid}
            </span>
          </div>
        </div>
      </section>

      <DesignDnaRulesSection
        designProfile={designProfile}
        designDna={designDna}
        selectedEraId={selectedEraId}
        canMutateSelectedEra={canMutateSelectedEra}
        onReviewRule={onReviewRule}
      />

      <DesignDnaArchetypesSection
        designProfile={designProfile}
        designDna={designDna}
        selectedEraId={selectedEraId}
        canMutateSelectedEra={canMutateSelectedEra}
        onReviewArchetype={onReviewArchetype}
      />

      <DesignDnaOverrideAndRecommendationsSection
        designProfile={designProfile}
        designDna={designDna}
        articles={articles}
        selectedEraId={selectedEraId}
        canMutateSelectedEra={canMutateSelectedEra}
        approvedSameEraArchetypes={approvedSameEraArchetypes}
        selectedArticleId={selectedArticleId}
        onSelectArticleId={setSelectedArticleId}
        selectedOverrideArchetypeId={selectedOverrideArchetypeId}
        onSelectOverrideArchetypeId={setSelectedOverrideArchetypeId}
        overrideReason={overrideReason}
        onOverrideReasonChange={setOverrideReason}
        overrideFeedback={overrideFeedback}
        overrideError={overrideError}
        onOverrideSubmit={handleOverrideSubmit}
        recommendations={recommendations}
      />
    </div>
  );
};
