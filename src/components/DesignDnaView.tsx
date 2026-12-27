import React, { useEffect, useState } from 'react';
import { AlertTriangle, Plus, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import type { ProjectDesignDnaSummaryDto } from '../lib/api.ts';
import type {
  DesignProfile,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';
import { validateNewDesignEraInput } from '../hooks/useFolioWeaveWorkbench.ts';

function formatReviewBadge(status: string): { label: string; className: string } {
  if (status === 'approved' || status === 'verified') {
    return {
      label: 'Onaylandı',
      className: 'bg-[#E6F4F1] text-[#004F51] border border-[#99D5CF]',
    };
  }
  if (status === 'rejected') {
    return {
      label: 'Reddedildi',
      className: 'bg-[#FEE2E2] text-[#991B1B] border border-[#FCA5A5]',
    };
  }
  if (status === 'sample-only' || status === 'sample') {
    return {
      label: 'Örnek Veri',
      className: 'bg-[#F5EFE6] text-[#57534E] border border-[#E7E2D8]',
    };
  }
  return {
    label: 'İnceleme Bekliyor',
    className: 'bg-[#FFEDD5] text-[#9A3412] border border-[#FDBA74]',
  };
}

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

  const richRulesById = new Map((designDna?.rules ?? []).map((r) => [r.ruleId, r]));
  const richArchetypesById = new Map((designDna?.archetypes ?? []).map((a) => [a.archetypeId, a]));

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

      {/* Tasarım Kuralları Section */}
      <section aria-labelledby="tasarim-kurallari-baslik" className="space-y-3">
        <div className="flex items-center justify-between">
          <h2
            id="tasarim-kurallari-baslik"
            className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
          >
            Tasarım Kuralları
          </h2>
          <span className="font-mono text-xs text-[#57534E] tabular-nums">
            {designProfile.rules.length} kural listeleniyor
          </span>
        </div>
        {designProfile.rules.length === 0 ? (
          <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E]">
            Bu projede henüz kaynakla desteklenen veya onaylanmış tasarım kuralı yok. İçe aktarılan IDML
            kaynağı hazır olduğunda üstteki <strong>Tasarım DNA&apos;sını Çıkar</strong> eylemiyle aday
            kuralları üretebilirsiniz.
          </div>
        ) : (
          <div className="space-y-3">
            {designProfile.rules.map((rule) => {
              const richRule = richRulesById.get(rule.ruleId);
              const badge = formatReviewBadge(richRule?.provenance.reviewLifecycleStatus ?? rule.status);
              const canReviewThisRule =
                canMutateSelectedEra &&
                Boolean(onReviewRule) &&
                Boolean(richRule) &&
                Boolean(designDna) &&
                richRule?.designEraId === selectedEraId;
              return (
                <div
                  key={rule.ruleId}
                  className="bg-white border border-[#E7E2D8] rounded-lg px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="space-y-1 min-w-0">
                    <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                      {rule.title}
                    </h3>
                    <p className="text-xs text-[#57534E]">{rule.rationale}</p>
                    <div className="font-mono text-[11px] text-[#625C56] tabular-nums">
                      {rule.sourceReferences.join(' · ')} · Destek: {rule.supportCount} ·{' '}
                      {rule.enforcement === 'hard' ? 'Katı' : 'Esnek'} · kalibre edilmemiş
                    </div>
                    {richRule?.provenance.reviewedBy && (
                      <div className="font-mono text-[11px] text-[#57534E]">
                        İnceleyen: {richRule.provenance.reviewedBy}
                        {richRule.provenance.reviewNote ? ` · ${richRule.provenance.reviewNote}` : ''}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className={`font-medium text-[11px] px-2.5 py-1 rounded ${badge.className}`}>
                      {badge.label}
                    </span>
                    {!designProfile.isSampleData && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!canReviewThisRule}
                          onClick={() =>
                            designDna &&
                            richRule &&
                            onReviewRule?.(rule.ruleId, {
                              decision: 'approved',
                              actorId: 'editor-workbench',
                              reason: 'Editör tarafından yerel inceleme ile onaylandı.',
                              expectedEraId: richRule.designEraId,
                              expectedStateVersion: designDna.stateVersion,
                            })
                          }
                          className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#1C1917] text-xs font-medium px-3 py-1.5 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                        >
                          Onayla
                        </button>
                        <button
                          type="button"
                          disabled={!canReviewThisRule}
                          onClick={() =>
                            designDna &&
                            richRule &&
                            onReviewRule?.(rule.ruleId, {
                              decision: 'rejected',
                              actorId: 'editor-workbench',
                              reason: 'Editör tarafından yerel inceleme ile reddedildi.',
                              expectedEraId: richRule.designEraId,
                              expectedStateVersion: designDna.stateVersion,
                            })
                          }
                          className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#57534E] text-xs font-medium px-3 py-1.5 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                        >
                          Reddet
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Kayıtlı Mizanpaj Arketipleri Section */}
      <section aria-labelledby="arketip-listesi-baslik" className="space-y-3">
        <div className="flex items-center justify-between">
          <h2
            id="arketip-listesi-baslik"
            className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
          >
            Kayıtlı Mizanpaj Arketipleri
          </h2>
          <span className="font-mono text-xs text-[#57534E] tabular-nums">
            {designProfile.archetypes.length} arketip tanımlı
          </span>
        </div>
        {designProfile.archetypes.length === 0 ? (
          <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E]">
            Bu projede henüz kaynakla desteklenen mizanpaj arketipi yok. Geçerli bir{' '}
            <code className="font-mono">.idml</code> arşivi içe aktarıp çıkarım çalıştırdığınızda
            adaylar burada listelenir.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {designProfile.archetypes.map((arch) => {
              const richArch = richArchetypesById.get(arch.archetypeId);
              const lifecycle = richArch?.provenance.reviewLifecycleStatus ?? arch.status;
              const badge = formatReviewBadge(lifecycle);
              const isApproved = lifecycle === 'approved';
              const canReviewThisArch =
                canMutateSelectedEra &&
                Boolean(onReviewArchetype) &&
                Boolean(richArch) &&
                Boolean(designDna) &&
                richArch?.designEraId === selectedEraId;
              const primaryEv = arch.sourceEvidence[0];
              return (
                <div
                  key={arch.archetypeId}
                  className="bg-white border border-[#E7E2D8] rounded-lg p-5 flex flex-col justify-between gap-4"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                        {arch.label}
                      </h3>
                      <span
                        className={`font-medium text-[11px] px-2.5 py-0.5 rounded shrink-0 ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <p className="text-xs text-[#57534E]">
                      {arch.description || `Rol: ${arch.contentRole} · Yuvalar: ${arch.expectedSlots.join(', ')}`}
                    </p>
                    <div className="font-mono text-[11px] text-[#625C56]">
                      Yuvalar: {arch.expectedSlots.join(' · ')}
                    </div>
                    {!isApproved && !designProfile.isSampleData && (
                      <p className="text-[11px] text-[#9A3412]">
                        Onaylanmamış adaylar katı kısıt eşleşmesine (<code className="font-mono">evaluateHardConstraints</code>) dahil edilmez.
                      </p>
                    )}
                    {richArch?.provenance.reviewedBy && (
                      <div className="font-mono text-[11px] text-[#57534E]">
                        İnceleyen: {richArch.provenance.reviewedBy}
                        {richArch.provenance.reviewNote ? ` · ${richArch.provenance.reviewNote}` : ''}
                      </div>
                    )}
                  </div>
                  <div className="pt-3 border-t border-[#E7E2D8] flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-[#625C56] tabular-nums">
                      {primaryEv
                        ? `${primaryEv.issueId}, s.${primaryEv.pageIndex} · #${primaryEv.sourceFileHash.slice(0, 8)}`
                        : arch.archetypeId}
                    </span>
                    {!designProfile.isSampleData && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!canReviewThisArch}
                          onClick={() =>
                            designDna &&
                            richArch &&
                            onReviewArchetype?.(arch.archetypeId, {
                              decision: 'approved',
                              actorId: 'editor-workbench',
                              reason: 'Editör tarafından yerel inceleme ile onaylandı.',
                              expectedEraId: richArch.designEraId,
                              expectedStateVersion: designDna.stateVersion,
                            })
                          }
                          className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#1C1917] text-[11px] font-medium px-2.5 py-1 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                        >
                          Onayla
                        </button>
                        <button
                          type="button"
                          disabled={!canReviewThisArch}
                          onClick={() =>
                            designDna &&
                            richArch &&
                            onReviewArchetype?.(arch.archetypeId, {
                              decision: 'rejected',
                              actorId: 'editor-workbench',
                              reason: 'Editör tarafından yerel inceleme ile reddedildi.',
                              expectedEraId: richArch.designEraId,
                              expectedStateVersion: designDna.stateVersion,
                            })
                          }
                          className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#57534E] text-[11px] font-medium px-2.5 py-1 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                        >
                          Reddet
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Makale İçin Arketip Önerileri & Editoryal Değişiklik Kaydı */}
      <section
        aria-labelledby="arketip-onerileri-baslik"
        className="bg-white border border-[#E7E2D8] rounded-lg p-6 space-y-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E7E2D8]">
          <div>
            <h2
              id="arketip-onerileri-baslik"
              className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
            >
              Makale İçin Arketip Önerileri
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Editoryal Değişiklik Kaydı — Seçili makale şablonu için aynı dönemden alternatif mizanpaj önerisi
            </p>
          </div>
          <span className="font-mono text-[11px] text-[#57534E]">
            {designDna
              ? designDna.chainVerification.valid
                ? `Açık Kayıt · Zincir Doğrulandı (${designDna.chainVerification.count})`
                : 'Zincir Doğrulama Hatası'
              : 'Açık Kayıt'}
          </span>
        </div>

        {/* Inline Editorial Override Form */}
        {!designProfile.isSampleData && (
          <form onSubmit={handleOverrideSubmit} className="space-y-3">
            {articles.length > 0 && (
              <div>
                <label
                  htmlFor="override-article-select"
                  className="block text-xs font-medium text-[#1C1917] mb-1"
                >
                  Hedef Makale
                </label>
                <select
                  id="override-article-select"
                  value={selectedArticleId}
                  onChange={(e) => setSelectedArticleId(e.target.value)}
                  className="w-full sm:w-auto min-w-[260px] bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                >
                  {articles.map((article) => (
                    <option key={article.articleId} value={article.articleId}>
                      {article.title}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
              <div className="lg:col-span-4">
                <label
                  htmlFor="replacement-archetype"
                  className="block text-xs font-medium text-[#1C1917] mb-1"
                >
                  Yerine Önerilen Arketip
                </label>
                <select
                  id="replacement-archetype"
                  value={selectedOverrideArchetypeId}
                  onChange={(e) => setSelectedOverrideArchetypeId(e.target.value)}
                  disabled={approvedSameEraArchetypes.length === 0 || !canMutateSelectedEra}
                  className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                >
                  {approvedSameEraArchetypes.length === 0 ? (
                    <option value="">Önce aynı dönemden bir arketip onaylayın</option>
                  ) : (
                    approvedSameEraArchetypes.map((arch) => (
                      <option key={arch.archetypeId} value={arch.archetypeId}>
                        {arch.label}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="lg:col-span-6">
                <label
                  htmlFor="editorial-rationale"
                  className="block text-xs font-medium text-[#1C1917] mb-1"
                >
                  Editoryal Gerekçe
                </label>
                <input
                  id="editorial-rationale"
                  type="text"
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  placeholder="Örn: Mimari çizimlerin tam genişlikte okunabilmesi için sütun birleştirme"
                  className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                />
              </div>
              <div className="lg:col-span-2">
                <button
                  type="submit"
                  disabled={!canMutateSelectedEra || approvedSameEraArchetypes.length === 0}
                  className="w-full bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-4 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                >
                  Değişikliği Kaydet
                </button>
              </div>
            </div>

            {overrideFeedback && (
              <p role="status" className="text-xs text-[#00696A] font-medium">
                {overrideFeedback}
              </p>
            )}
            {overrideError && (
              <p role="alert" className="text-xs text-[#991B1B] font-medium">
                {overrideError}
              </p>
            )}
          </form>
        )}

        {/* Override Trace Audit History */}
        {designDna && designDna.overrideTraces.length > 0 && (
          <div className="space-y-2 pt-3 border-t border-[#E7E2D8]">
            <h3 className="text-xs font-semibold text-[#1C1917]">
              Editoryal Değişiklik İzleri (Hash Zinciri · {designDna.overrideTraces.length})
            </h3>
            <div className="space-y-2">
              {designDna.overrideTraces.map((trace) => (
                <div
                  key={trace.traceId}
                  className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-0.5">
                    <div className="font-medium text-[#1C1917]">
                      Seçilen Arketip: <code className="font-mono">{trace.selectedArchetypeId}</code>{' '}
                      <span className="text-[#57534E]">({trace.selectedDesignEraId})</span>
                    </div>
                    <p className="text-[#57534E]">{trace.reason}</p>
                  </div>
                  <div className="font-mono text-[11px] text-[#625C56] tabular-nums shrink-0">
                    #{trace.auditSha256.slice(0, 12)} · mutatesHistoricalVectors: false
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Article Structural Recommendations */}
        <div className="space-y-2 pt-3 border-t border-[#E7E2D8]">
          <h3 className="text-xs font-semibold text-[#1C1917]">
            Makale Bazlı Yapısal Sıralama ({articles.length})
          </h3>
          {articles.length === 0 ? (
            <p className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs text-[#57534E]">
              Öneri oluşturmak için bu projede ayrıştırılmış DOCX makalesi gerekir.
            </p>
          ) : !designProfile.isSampleData && approvedSameEraArchetypes.length === 0 ? (
            <p className="p-3 bg-[#FFF7ED] border border-[#FDBA74] rounded-md text-xs text-[#7C2D12]">
              Seçili dönem (<code className="font-mono">{selectedEraId}</code>) için henüz onaylanmış arketip
              bulunmuyor. Makale önerilerinin sıralanabilmesi için yukarıdaki listeden bu döneme ait en az bir
              arketipi onaylayın.
            </p>
          ) : (
            recommendations.map(({ article, options }) => (
              <article
                key={article.articleId}
                className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-2"
              >
                <h4 className="font-semibold text-xs text-[#1C1917]">{article.title}</h4>
                {options.length === 0 ? (
                  <p className="text-xs text-[#57534E]">
                    Kaynak kanıtı bulunan arketip yok; öneri üretilemedi.
                  </p>
                ) : (
                  options.map((option) => (
                    <div
                      key={option.archetypeId}
                      className="p-2.5 bg-white border border-[#E7E2D8] rounded text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <strong className="text-[#1C1917]">{option.label}</strong>
                        <span className="font-mono text-[#9A3412]">
                          Yapısal puan {option.score} · inceleme gerekli
                        </span>
                      </div>
                      <p className="text-[#57534E]">{option.rationale}</p>
                      <p className="font-mono text-[11px] text-[#625C56]">
                        Kaynak:{' '}
                        {option.sourceEvidence
                          .map((ref) => `${ref.issueId}, s.${ref.pageIndex} (${ref.sourceFileHash.slice(0, 12)}…)`)
                          .join(' · ')}
                      </p>
                    </div>
                  ))
                )}
              </article>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
