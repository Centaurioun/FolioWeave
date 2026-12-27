import React, { useEffect, useRef, useState } from 'react';
import { JobProgressPanel } from './JobProgressPanel.tsx';
import { OperatorStatusAndDiagnosticsPanel } from './OperatorStatusAndDiagnosticsPanel.tsx';
import {
  api,
  type HealthResponse,
  type IssuePlanGuardVerificationResponse,
  type NativeJobSummary,
  type ProjectDesignDnaSummaryDto,
  type ProjectTypographyAuditResponse,
} from '../lib/api.ts';
import { normalizeHealthDiagnostics } from '../lib/health-diagnostics.ts';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  HardDrive,
  Info,
  Play,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  DesignProfile,
  IdmlInspectionReport,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';
import { validateNewDesignEraInput } from '../hooks/useFolioWeaveWorkbench.ts';

export function resolveFindingWorkspaceSelection(report: IdmlInspectionReport, targetId?: string): DesignerWorkspaceSelection | null {
  if (!targetId) return null;
  const frame = report.textFrames.find((candidate) => candidate.frameId === targetId)
    ?? report.imageFrames.find((candidate) => candidate.frameId === targetId);
  if (frame) {
    if (!report.spreads.some((candidate) => candidate.spreadId === frame.spreadId)) return null;
    const story = report.stories.find((candidate) => candidate.storyId === ('parentStoryId' in frame ? frame.parentStoryId : undefined));
    return {
      fileId: report.fileId, spreadId: frame.spreadId, frameId: frame.frameId,
      ...(story?.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}),
    };
  }
  const story = report.stories.find((candidate) => candidate.storyId === targetId);
  if (story) {
    const storyFrame = story.referencedByFrameIds.map((frameId) => report.textFrames.find((candidate) => candidate.frameId === frameId)).find(Boolean);
    if (storyFrame && report.spreads.some((candidate) => candidate.spreadId === storyFrame.spreadId)) return { fileId: report.fileId, spreadId: storyFrame.spreadId, frameId: storyFrame.frameId, ...(story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}) };
    const storySpreadId = [...story.referencedOnSpreadIds, ...story.referencedOnMasterSpreadIds].find((spreadId) => report.spreads.some((candidate) => candidate.spreadId === spreadId));
    if (!storySpreadId) return null;
    return { fileId: report.fileId, spreadId: storySpreadId, ...(story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}) };
  }
  const spread = report.spreads.find((candidate) => candidate.spreadId === targetId || candidate.pages.some((page) => page.pageId === targetId));
  return spread ? { fileId: report.fileId, spreadId: spread.spreadId } : null;
}

// ---------------------------------------------------------------------------
// 03. TASARIM DNA'SI VIEW
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 07. KALİTE KONTROL (PREFLIGHT & CONSISTENCY) VIEW
// ---------------------------------------------------------------------------

export interface DocxAccountabilitySummary {
  articleCount: number;
  totalSourceBlocks: number;
  preservedBlocks: number;
  reviewRequiredBlocks: number;
  unsupportedBlocks: number;
  unlinkedFootnotesCount: number;
  warningsCount: number;
  inconsistentArticlesCount: number;
  hasIssues: boolean;
  status: 'empty' | 'complete' | 'review-required';
  label: string;
  detail: string;
  toneClass: string;
}

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

export function summarizeDocxAccountability(
  articles: readonly StructuredArticle[],
): DocxAccountabilitySummary {
  if (articles.length === 0) {
    return {
      articleCount: 0,
      totalSourceBlocks: 0,
      preservedBlocks: 0,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      unlinkedFootnotesCount: 0,
      warningsCount: 0,
      inconsistentArticlesCount: 0,
      hasIssues: false,
      status: 'empty',
      label: 'Henüz DOCX yazması yok',
      detail: '',
      toneClass: 'text-[#625C56]',
    };
  }

  let totalSourceBlocks = 0;
  let preservedBlocks = 0;
  let reviewRequiredBlocks = 0;
  let unsupportedBlocks = 0;
  let unlinkedFootnotesCount = 0;
  let unlinkedEndnotesCount = 0;
  let warningsCount = 0;
  let inconsistentArticlesCount = 0;

  for (const article of articles) {
    const la = article?.lossAccounting as Partial<StructuredArticle['lossAccounting']> | undefined;
    const hasValidTotals =
      Boolean(la) &&
      isNonNegativeInt(la?.totalSourceBlocks) &&
      isNonNegativeInt(la?.preservedBlocks) &&
      isNonNegativeInt(la?.reviewRequiredBlocks) &&
      isNonNegativeInt(la?.unsupportedBlocks) &&
      (la?.unlinkedFootnotesCount === undefined || isNonNegativeInt(la.unlinkedFootnotesCount)) &&
      (la?.unlinkedEndnotesCount === undefined || isNonNegativeInt(la.unlinkedEndnotesCount)) &&
      Array.isArray(la?.warnings);

    if (isNonNegativeInt(la?.totalSourceBlocks)) totalSourceBlocks += la.totalSourceBlocks;
    if (isNonNegativeInt(la?.preservedBlocks)) preservedBlocks += la.preservedBlocks;
    if (isNonNegativeInt(la?.reviewRequiredBlocks)) reviewRequiredBlocks += la.reviewRequiredBlocks;
    if (isNonNegativeInt(la?.unsupportedBlocks)) unsupportedBlocks += la.unsupportedBlocks;
    if (isNonNegativeInt(la?.unlinkedFootnotesCount)) unlinkedFootnotesCount += la.unlinkedFootnotesCount;
    if (isNonNegativeInt(la?.unlinkedEndnotesCount)) unlinkedEndnotesCount += la.unlinkedEndnotesCount;
    if (Array.isArray(la?.warnings)) warningsCount += la.warnings.length;

    if (!hasValidTotals) {
      inconsistentArticlesCount += 1;
      continue;
    }

    const accountedBlocks =
      la!.preservedBlocks! + la!.reviewRequiredBlocks! + la!.unsupportedBlocks!;
    if (la!.totalSourceBlocks! === 0 || accountedBlocks !== la!.totalSourceBlocks!) {
      inconsistentArticlesCount += 1;
    }
  }

  const issueParts: string[] = [];
  if (unsupportedBlocks > 0) issueParts.push(`${unsupportedBlocks} desteklenmeyen blok`);
  if (reviewRequiredBlocks > 0) issueParts.push(`${reviewRequiredBlocks} inceleme gereken blok`);
  if (unlinkedFootnotesCount > 0) issueParts.push(`${unlinkedFootnotesCount} eşleşmemiş dipnot`);
  if (unlinkedEndnotesCount > 0) issueParts.push(`${unlinkedEndnotesCount} eşleşmemiş sonnot`);
  if (warningsCount > 0) issueParts.push(`${warningsCount} uyarı`);
  if (inconsistentArticlesCount > 0) {
    issueParts.push(`${inconsistentArticlesCount} makalede tutarsız blok muhasebesi`);
  }

  if (issueParts.length > 0 || totalSourceBlocks === 0 || preservedBlocks !== totalSourceBlocks) {
    return {
      articleCount: articles.length,
      totalSourceBlocks,
      preservedBlocks,
      reviewRequiredBlocks,
      unsupportedBlocks,
      unlinkedFootnotesCount,
      warningsCount,
      inconsistentArticlesCount,
      hasIssues: true,
      status: 'review-required',
      label: 'İnceleme Gerekli',
      detail: issueParts.length > 0 ? issueParts.join(' · ') : 'Blok muhasebesi doğrulanamadı',
      toneClass: 'text-[#B45309]',
    };
  }

  return {
    articleCount: articles.length,
    totalSourceBlocks,
    preservedBlocks,
    reviewRequiredBlocks: 0,
    unsupportedBlocks: 0,
    unlinkedFootnotesCount: 0,
    warningsCount: 0,
    inconsistentArticlesCount: 0,
    hasIssues: false,
    status: 'complete',
    label: '%100 (Sessiz silme yok)',
    detail: '',
    toneClass: 'text-[#137A3B]',
  };
}

export interface RenderStatusPresentation {
  panelState: string;
  statusClassName: string;
  badgeLabel: string;
  isVisuallyVerified: boolean;
  isNativeAppVerified: boolean;
  notice: string | null;
}

export function getRenderStatusPresentation(
  status: string,
  jobState?: string,
): RenderStatusPresentation {
  if (status === 'visually-verified') {
    return {
      panelState: jobState ?? 'succeeded',
      statusClassName: 'text-[#137A3B] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: true,
      isNativeAppVerified: false,
      notice: null,
    };
  }
  if (status === 'native-app-verified') {
    return {
      panelState: jobState ?? 'succeeded',
      statusClassName: 'text-[#137A3B] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: false,
      isNativeAppVerified: true,
      notice: null,
    };
  }
  if (status === 'structurally-validated') {
    return {
      panelState: jobState && jobState !== 'succeeded' ? jobState : 'structurally-validated',
      statusClassName: 'text-[#B45309] font-semibold',
      badgeLabel: `${status} (Yerel InDesign doğrulaması yapılmadı)`,
      isVisuallyVerified: false,
      isNativeAppVerified: false,
      notice: 'Yapısal ön doğrulama tamamlandı; yerel Adobe InDesign doğrulaması henüz yapılmadı.',
    };
  }
  if (status === 'failed') {
    return {
      panelState: jobState ?? 'failed',
      statusClassName: 'text-[#DC2626] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: false,
      isNativeAppVerified: false,
      notice: null,
    };
  }
  return {
    panelState: jobState ?? status,
    statusClassName: 'text-[#B45309] font-semibold',
    badgeLabel: status,
    isVisuallyVerified: false,
    isNativeAppVerified: false,
    notice: null,
  };
}

export const QualityControlView: React.FC<{
  projectId?: string;
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  plan: VersionedIssuePlan | null;
  onOpenFinding?: (selection: DesignerWorkspaceSelection) => void;
}> = ({ projectId, idmlReports, articles, plan, onOpenFinding }) => {
  const [typographyAudit, setTypographyAudit] = useState<ProjectTypographyAuditResponse | null>(null);
  const [typographyLoading, setTypographyLoading] = useState(false);
  const [typographyError, setTypographyError] = useState<string | null>(null);
  const [typographyReloadToken, setTypographyReloadToken] = useState(0);

  const [planGuardReport, setPlanGuardReport] = useState<IssuePlanGuardVerificationResponse | null>(null);
  const [planGuardLoading, setPlanGuardLoading] = useState(false);
  const [planGuardError, setPlanGuardError] = useState<string | null>(null);
  const [planGuardReloadToken, setPlanGuardReloadToken] = useState(0);

  const articleFingerprintKey = articles.map((a) => `${a.articleId}:${a.sourceSha256}`).join('|');

  useEffect(() => {
    if (!projectId) {
      setTypographyAudit(null);
      setTypographyLoading(false);
      setTypographyError(null);
      return;
    }
    const controller = new AbortController();
    setTypographyLoading(true);
    setTypographyError(null);
    api
      .getProjectTypographyAudit(projectId, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) {
          setTypographyAudit(report);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setTypographyAudit(null);
        setTypographyError(error instanceof Error ? error.message : 'Tipografi denetimi yüklenemedi.');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setTypographyLoading(false);
        }
      });
    return () => controller.abort();
  }, [projectId, articleFingerprintKey, typographyReloadToken]);

  useEffect(() => {
    if (!plan) {
      setPlanGuardReport(null);
      setPlanGuardLoading(false);
      setPlanGuardError(null);
      return;
    }
    const controller = new AbortController();
    setPlanGuardLoading(true);
    setPlanGuardError(null);
    api
      .verifyIssuePlanGuards(plan.planId, { expectedVersion: plan.version }, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) {
          setPlanGuardReport(report);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPlanGuardReport(null);
        setPlanGuardError(error instanceof Error ? error.message : 'Plan koruma doğrulaması çalıştırılamadı.');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setPlanGuardLoading(false);
        }
      });
    return () => controller.abort();
  }, [plan?.planId, plan?.version, planGuardReloadToken]);

  const reportList = Object.values(idmlReports);
  const allFindings = reportList.flatMap((r) =>
    r.findings.map((f) => ({ ...f, fileName: r.fileName, report: r }))
  );
  const totalOrphanStories = reportList.reduce((s, r) => s + r.counts.storiesOrphan, 0);
  const docxAccountability = summarizeDocxAccountability(articles);
  const totalDocxWarnings = docxAccountability.warningsCount;

  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          07. Kalite Kontrol ve Kaynak Bütünlüğü Denetimi
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Yapısal Tutarlılık, Kayıp Muhasebesi ve Baskı Öncesi (Preflight) Özeti
        </h1>
      </div>

      {/* Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs">
        <div>
          <span className="text-[#625C56] block">IDML Yapısal Bulgular</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
            {allFindings.length} bulgu ({totalOrphanStories} yetim öykü)
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">DOCX Metin Hesap Verebilirliği</span>
          <span className={`text-base font-mono tabular-nums font-semibold ${docxAccountability.toneClass}`}>
            {docxAccountability.label}
          </span>
          {docxAccountability.detail && (
            <span className="block mt-0.5 text-[11px] font-mono tabular-nums text-[#92400E]">
              {docxAccountability.detail}
            </span>
          )}
        </div>
        <div>
          <span className="text-[#625C56] block">DOCX İnceleme Uyarıları</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[var(--color-warning-text)]">
            {totalDocxWarnings} uyarı
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">Yerel InDesign Preflight</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#625C56]">
            Bağlı Değil (Faz D)
          </span>
        </div>
      </div>

      {/* IDML Findings List */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-3">
        <h2 className="text-base font-semibold text-[#1C1917]">
          1. IDML Yapısal ve Referans Bulguları ({allFindings.length})
        </h2>
        {reportList.length === 0 ? (
          <p className="text-xs text-[#57534E] flex items-center gap-1.5">
            <Info className="w-4 h-4 shrink-0" aria-hidden="true" />
            Henüz gerçek IDML sayısı içe aktarılmadı (No real IDML issue imported).
          </p>
        ) : allFindings.length === 0 ? (
          <p className="text-xs text-[#137A3B] flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" />
            Tüm IDML paketleri hatasız doğrulandı.
          </p>
        ) : (
          <div className="space-y-2">
            {allFindings.map((f, idx) => (
              <div
                key={`${f.fileName}-${f.findingId}-${idx}`}
                className="p-3 bg-white border border-[#E7E2D8] rounded text-xs flex items-start gap-2.5"
              >
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    f.severity === 'error' ? 'text-[#DC2626]' : 'text-[#D97706]'
                  }`}
                />
                <div className="min-w-0">
                  <div className="font-mono font-semibold text-[#1C1917]">
                    {f.fileName} · [{f.severity.toUpperCase()}] {f.code}
                  </div>
                  <p className="text-[#44403C] mt-0.5">{f.message}</p>
                  {onOpenFinding && resolveFindingWorkspaceSelection(f.report, f.targetId) && <button type="button" onClick={() => onOpenFinding(resolveFindingWorkspaceSelection(f.report, f.targetId)!)} className="mt-2 rounded border border-[#D6CEBE] px-2 py-1 text-[#9A3412] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]">
                    Bulgunun nesnesini mizanpaj alanında aç
                  </button>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* DOCX Loss Accounting Audit */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-3">
        <h2 className="text-base font-semibold text-[#1C1917]">
          2. DOCX Kaynak Bütünlüğü ve Kayıp Muhasebesi ({articles.length} Makale)
        </h2>
        <div className="overflow-x-auto border border-[#E7E2D8] rounded">
          <table className="w-full text-left border-collapse text-xs bg-white">
            <thead>
              <tr className="bg-[#F3EFE6] border-b border-[#E7E2D8] text-[#57534E]">
                <th className="py-2.5 px-3 font-semibold">Makale</th>
                <th className="py-2.5 px-3 font-semibold">SHA-256</th>
                <th className="py-2.5 px-3 font-semibold text-right">Toplam Blok</th>
                <th className="py-2.5 px-3 font-semibold text-right">Korunan</th>
                <th className="py-2.5 px-3 font-semibold text-right">İnceleme Gerektiren</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E7E2D8]">
              {articles.map((a) => (
                <tr key={a.articleId}>
                  <td className="py-2.5 px-3 font-medium text-[#1C1917]">{a.title}</td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-[#57534E]">
                    {a.sourceSha256.slice(0, 14)}…
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right">
                    {isNonNegativeInt(a.lossAccounting?.totalSourceBlocks)
                      ? a.lossAccounting.totalSourceBlocks
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#137A3B]">
                    {isNonNegativeInt(a.lossAccounting?.preservedBlocks)
                      ? a.lossAccounting.preservedBlocks
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[var(--color-warning-text)]">
                    {isNonNegativeInt(a.lossAccounting?.reviewRequiredBlocks)
                      ? a.lossAccounting.reviewRequiredBlocks
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* 3. Turkish Typography & BiDi Preflight Audit */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              3. Türkçe Tipografi, NFC ve BiDi / Yönlülük Denetimi (Salt Okunur)
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Sentetik / yerel olmayan (non-native) preflight kontrolüdür; kaynak metni değiştirmez.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#137A3B]">
              proseUnchanged: true
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeLayoutVerified: false
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeHyphenationVerified: false
            </span>
            {projectId && (
              <button
                type="button"
                disabled={typographyLoading}
                onClick={() => setTypographyReloadToken((n) => n + 1)}
                className="px-2.5 py-1 rounded border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] text-[#1C1917] font-sans font-medium"
              >
                {typographyLoading ? 'Denetleniyor…' : 'Yenile'}
              </button>
            )}
          </div>
        </div>

        {!projectId ? (
          <p className="text-xs text-[#57534E]">
            Tipografi ve BiDi denetimi aktif bir proje bağlamında çalıştırılır.
          </p>
        ) : typographyLoading && !typographyAudit ? (
          <p role="status" className="text-xs text-[#57534E]">
            Türkçe tipografi ve BiDi yönlülük raporu yükleniyor…
          </p>
        ) : typographyError ? (
          <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626] flex items-center justify-between gap-3">
            <span>Tipografi denetimi alınamadı: {typographyError}</span>
            <button
              type="button"
              onClick={() => setTypographyReloadToken((n) => n + 1)}
              className="underline whitespace-nowrap"
            >
              Tekrar Dene
            </button>
          </div>
        ) : !typographyAudit || typographyAudit.articles.length === 0 ? (
          <p className="text-xs text-[#57534E]">
            Bu projede henüz denetlenecek DOCX makalesi bulunmuyor.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Denetlenen Makale</span>
                <span className="font-mono font-semibold text-[#1C1917]">{typographyAudit.articleCount}</span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">NFC Dışı Makale</span>
                <span className={`font-mono font-semibold ${typographyAudit.summary.nonNfcArticleCount > 0 ? 'text-[#D97706]' : 'text-[#137A3B]'}`}>
                  {typographyAudit.summary.nonNfcArticleCount}
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Yumuşak Tire Uyarısı</span>
                <span className={`font-mono font-semibold ${typographyAudit.summary.softHyphenWarningArticleCount > 0 ? 'text-[#D97706]' : 'text-[#137A3B]'}`}>
                  {typographyAudit.summary.softHyphenWarningArticleCount}
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">BiDi İnceleme Gerekli</span>
                <span className={`font-mono font-semibold ${typographyAudit.summary.bidiReviewRequiredCount > 0 ? 'text-[#D97706]' : 'text-[#137A3B]'}`}>
                  {typographyAudit.summary.bidiReviewRequiredCount}
                </span>
              </div>
            </div>

            <div className="space-y-2">
              {typographyAudit.articles.map((item) => (
                <div key={item.articleId} className="p-3.5 bg-white border border-[#E7E2D8] rounded text-xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-[#1C1917]">{item.title}</span>
                      <span className="ml-2 font-mono text-[11px] text-[#625C56]">{item.sourceFileName}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                      <span className={item.turkishTypography.isNfcNormalized ? 'text-[#137A3B]' : 'text-[#D97706]'}>
                        NFC: {item.turkishTypography.isNfcNormalized ? 'Tamam' : `Uyarı (${item.turkishTypography.nonNfcSequenceCount})`}
                      </span>
                      <span className="text-[#57534E]">
                        Yön: {item.scriptDirectionality.detectedDirection.toUpperCase()} ({item.scriptDirectionality.resolvedDirection})
                      </span>
                      <span className="text-[#57534E]">
                        Yumuşak Tire: {item.turkishTypography.hyphenation.softHyphenCount}
                      </span>
                    </div>
                  </div>
                  {(item.turkishTypography.diagnostics.length > 0 || item.scriptDirectionality.diagnostics.length > 0) && (
                    <ul className="space-y-1 text-[#44403C] border-t border-[#F3EFE6] pt-2">
                      {item.turkishTypography.diagnostics.map((d, idx) => (
                        <li key={`tr-${item.articleId}-${d.code}-${idx}`} className="flex items-start gap-1.5">
                          <span className={`font-mono font-semibold ${d.severity === 'warning' ? 'text-[#D97706]' : 'text-[#57534E]'}`}>
                            [{d.code}]
                          </span>
                          <span>{d.detail}</span>
                        </li>
                      ))}
                      {item.scriptDirectionality.diagnostics.map((d, idx) => (
                        <li key={`bidi-${item.articleId}-${d.code}-${idx}`} className="flex items-start gap-1.5">
                          <span className={`font-mono font-semibold ${d.severity === 'warning' ? 'text-[#D97706]' : 'text-[#57534E]'}`}>
                            [{d.code}]
                          </span>
                          <span>{d.detail}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 4. Issue Plan Pagination & Layout Constraint Contract Guards */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              4. Sayı Planı Sayfalama ve Kısıt Sözleşmesi Korumaları (Sentetik Preflight)
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Sürüm uyumu, kaynak metin bütünlüğü, sezgisel taşma (overset) riski ve kanonik SHA-256 kısıt özetini doğrular.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#137A3B]">
              proseUnchanged: true
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeLayoutVerified: false
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeHyphenationVerified: false
            </span>
            {plan && (
              <button
                type="button"
                disabled={planGuardLoading}
                onClick={() => setPlanGuardReloadToken((n) => n + 1)}
                className="px-2.5 py-1 rounded border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] text-[#1C1917] font-sans font-medium"
              >
                {planGuardLoading ? 'Doğrulanıyor…' : 'Plan Korumalarını Doğrula'}
              </button>
            )}
          </div>
        </div>

        {!plan ? (
          <p className="text-xs text-[#57534E]">
            Bu projede henüz doğrulanacak aktif bir sayı planı bulunmuyor.
          </p>
        ) : planGuardLoading && !planGuardReport ? (
          <p role="status" className="text-xs text-[#57534E]">
            Sayı planı sayfalama ve kısıt sözleşmesi korumaları doğrulanıyor…
          </p>
        ) : planGuardError ? (
          <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626] flex items-center justify-between gap-3">
            <span>Plan korumaları doğrulanamadı: {planGuardError}</span>
            <button
              type="button"
              onClick={() => setPlanGuardReloadToken((n) => n + 1)}
              className="underline whitespace-nowrap"
            >
              Tekrar Dene
            </button>
          </div>
        ) : planGuardReport ? (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Plan / Sürüm</span>
                <span className="font-mono font-semibold text-[#1C1917]">
                  {planGuardReport.planId} (v{planGuardReport.planVersion})
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Metin Koruma Durumu</span>
                <span className="font-mono font-semibold text-[#137A3B]">
                  Kayıp Yok (proseLossDetected: false)
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Sezgisel Sayfa / Bütçe</span>
                <span className={`font-mono font-semibold ${planGuardReport.paginationGuard.oversetDetected ? 'text-[#DC2626]' : 'text-[#137A3B]'}`}>
                  {planGuardReport.paginationGuard.totalEstimatedMinPages}–{planGuardReport.paginationGuard.totalEstimatedMaxPages} s. / {planGuardReport.layoutConstraintContract.targetPageBudget} s.
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Taşma (Overset) Riski</span>
                <span className={`font-mono font-semibold ${planGuardReport.paginationGuard.oversetDetected ? 'text-[#DC2626]' : 'text-[#137A3B]'}`}>
                  {planGuardReport.paginationGuard.oversetDetected ? 'Tespit Edildi (Sezgisel)' : 'Tespit Edilmedi (Sezgisel)'}
                </span>
              </div>
            </div>

            <div className="p-3 bg-white border border-[#E7E2D8] rounded space-y-1">
              <div className="text-[#625C56]">Kanonik Kısıt Sözleşmesi SHA-256 (expectedLayoutConstraintSha256)</div>
              <div className="font-mono text-[11px] break-all text-[#1C1917]">
                {planGuardReport.canonicalSha256}
              </div>
            </div>

            {planGuardReport.paginationGuard.warnings.length > 0 && (
              <div className="space-y-1.5">
                {planGuardReport.paginationGuard.warnings.map((warning, idx) => (
                  <div key={`plan-guard-warn-${idx}`} className="p-3 bg-white border border-[#D97706] rounded text-[#92400E] flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" />
                    <span>{warning}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* Native InDesign Preflight Notice */}
      <div className="p-4 bg-white border border-[#E7E2D8] rounded-md text-xs text-[#57534E] space-y-1">
        <div className="font-semibold text-[#1C1917]">
          5. Yerel Baskı Öncesi Kontrol (DPI, CMYK Renk Profilleri ve Metin Taşması / Overset)
        </div>
        <p>
          Gerçek satır sonu taşma (overset text) ölçümü, efektif görsel DPI kontrolü ve lisanslı font doğrulaması yalnızca yerel Adobe InDesign UXP adaptörü (Faz D) bağlandığında kesinleşir. Tarayıcı içinden sahte &quot;Baskıya Hazır (Press Ready)&quot; onayı verilmez.
        </p>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 08. DIŞA AKTARIM (EXPORTS & RENDER ADAPTERS) VIEW
// ---------------------------------------------------------------------------

type DurableInspectionResult = {
  jobId: string;
  status: string;
  job?: { jobId: string; state: string; jobVersion: number };
  artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string }>;
  warnings: string[];
};

export const ExportView: React.FC<{
  projectId: string;
  plan: VersionedIssuePlan | null;
  idmlReports: Record<string, IdmlInspectionReport>;
  files: UploadedFileRecord[];
  health?: HealthResponse | null;
  onRunRenderJob: (adapterId: string, sourceFileId: string, idempotencyKey: string) => Promise<DurableInspectionResult>;
  onGenerateProductionOutput: (sourceFileId: string, idempotencyKey: string) => Promise<{
    jobId: string;
    status: string;
    job?: { jobId: string; state: string; jobVersion: number };
    artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string; fileName?: string }>;
    warnings: string[];
  }>;
  onLoadJobHistory: (projectId: string) => Promise<NativeJobSummary[]>;
  isBusy: boolean;
}> = ({ projectId, plan, idmlReports, files, health = null, onRunRenderJob, onGenerateProductionOutput, onLoadJobHistory, isBusy }) => {
  const [renderResult, setRenderResult] = useState<{
    projectId: string;
    result: DurableInspectionResult;
  } | null>(null);
  const [renderError, setRenderError] = useState<{
    projectId: string;
    message: string;
  } | null>(null);
  const [runningInspectionProjectId, setRunningInspectionProjectId] = useState<string | null>(null);
  const [productionResult, setProductionResult] = useState<{
    jobId: string;
    status: string;
    job?: { jobId: string; state: string; jobVersion: number };
    artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string; fileName?: string }>;
    warnings: string[];
  } | null>(null);
  const [productionError, setProductionError] = useState<string | null>(null);
  const [isGeneratingProduction, setIsGeneratingProduction] = useState(false);
  const [jobHistory, setJobHistory] = useState<NativeJobSummary[]>([]);
  const [isLoadingJobHistory, setIsLoadingJobHistory] = useState(false);
  const [jobHistoryError, setJobHistoryError] = useState<string | null>(null);
  const jobHistoryRequestId = useRef(0);
  const projectEpochRef = useRef(0);
  const inspectionRequestIdRef = useRef(0);

  const visibleRenderResult = renderResult?.projectId === projectId ? renderResult.result : null;
  const visibleRenderError = renderError?.projectId === projectId ? renderError.message : null;
  const isRunningInspection = runningInspectionProjectId === projectId;

  const refreshJobHistory = async () => {
    const requestId = ++jobHistoryRequestId.current;
    setIsLoadingJobHistory(true);
    setJobHistoryError(null);
    try {
      const jobs = await onLoadJobHistory(projectId);
      if (requestId === jobHistoryRequestId.current) setJobHistory(jobs);
    } catch (error) {
      if (requestId === jobHistoryRequestId.current) setJobHistoryError((error as Error).message);
    } finally {
      if (requestId === jobHistoryRequestId.current) setIsLoadingJobHistory(false);
    }
  };

  useEffect(() => {
    projectEpochRef.current += 1;
    inspectionRequestIdRef.current += 1;
    setRenderResult(null);
    setRenderError(null);
    setRunningInspectionProjectId(null);
    setProductionResult(null);
    setProductionError(null);
    setIsGeneratingProduction(false);
    setJobHistory([]);
    void refreshJobHistory();
    return () => {
      jobHistoryRequestId.current += 1;
      projectEpochRef.current += 1;
      inspectionRequestIdRef.current += 1;
    };
  }, [projectId]);

  const reportList = Object.values(idmlReports);
  const sourceFileId = plan?.articles.find((article) => article.targetIssueFileId)?.targetIssueFileId ??
    files.find((file) => file.kind === 'idml')?.fileId;
  const handleGenerateProductionOutput = async () => {
    if (!sourceFileId) return;
    const operationEpoch = projectEpochRef.current;
    setProductionError(null);
    setIsGeneratingProduction(true);
    try {
      const result = await onGenerateProductionOutput(sourceFileId, globalThis.crypto.randomUUID());
      if (operationEpoch !== projectEpochRef.current) return;
      setProductionResult(result);
      await refreshJobHistory();
    } catch (error) {
      if (operationEpoch !== projectEpochRef.current) return;
      setProductionError((error as Error).message);
    } finally {
      if (operationEpoch === projectEpochRef.current) {
        setIsGeneratingProduction(false);
      }
    }
  };
  const handleRunDurableInspection = async (adapterId: string) => {
    const targetProjectId = projectId;
    const operationEpoch = projectEpochRef.current;
    const requestId = ++inspectionRequestIdRef.current;
    if (!sourceFileId) {
      setRenderError({ projectId: targetProjectId, message: 'IDML kaynak dosyası bulunamadı.' });
      return;
    }
    setRenderError(null);
    setRunningInspectionProjectId(targetProjectId);
    try {
      const result = await onRunRenderJob(adapterId, sourceFileId, globalThis.crypto.randomUUID());
      if (operationEpoch !== projectEpochRef.current || requestId !== inspectionRequestIdRef.current) return;
      setRenderResult({ projectId: targetProjectId, result });
      await refreshJobHistory();
    } catch (error) {
      if (operationEpoch !== projectEpochRef.current || requestId !== inspectionRequestIdRef.current) return;
      setRenderError({
        projectId: targetProjectId,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (operationEpoch === projectEpochRef.current && requestId === inspectionRequestIdRef.current) {
        setRunningInspectionProjectId(null);
      }
    }
  };

  const handleDownloadReport = (rep: IdmlInspectionReport) => {
    const blob = new Blob([JSON.stringify(rep, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `idml-inspection-${rep.fileName}-${rep.sha256.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          08. Dışa Aktarım ve Üretim Adaptörü Durumu
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Doğrulanmış Rapor Çıktıları ve Yerel InDesign Köprüsü Sınırları
        </h1>
        <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
          İçe aktarılan özgün dosyalar asla üzerine yazılmaz. Tüm taslak ve denetim çıktıları yeni dosya adları ve doğrulama durumu (<code className="font-mono text-xs">validationStatus</code>) taşır.
        </p>
      </div>

      {/* Supported Phase A Exports */}
      <section className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4" aria-labelledby="production-package-heading">
        <div>
          <h2 id="production-package-heading" className="text-base font-semibold text-[#1C1917]">Kaynak Koruyan Sayı Teslim Paketi</h2>
          <p className="mt-1 text-xs text-[#57534E]">Özgün IDML/DOCX baytları, sayı planı, sıralı makale içerik defterleri, Story/frame eşleme kaydı, uyarılar ve SHA-256 manifesti. İçerik IDML Story'lerine yazılmaz; paket tasarımcıya inceleme ve yerel InDesign uygulaması için hazırlanır, PDF provası değildir.</p>
        </div>
        <button type="button" disabled={isBusy || isGeneratingProduction || !plan || !sourceFileId} onClick={() => void handleGenerateProductionOutput()} className="px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 rounded-md">{isGeneratingProduction ? 'Teslim paketi hazırlanıyor…' : 'Yeni Sayı Teslim Paketi Oluştur'}</button>
        {productionError && <p role="alert" className="text-xs text-[#DC2626]">{productionError}</p>}
        {productionResult && <div className="space-y-2 p-3 bg-white border border-[#D6CEBE] rounded-md text-xs">
          <JobProgressPanel jobId={productionResult.job?.jobId ?? productionResult.jobId} state={productionResult.job?.state ?? (productionResult.status === 'completed' ? 'succeeded' : productionResult.status)} jobVersion={productionResult.job?.jobVersion} warnings={productionResult.warnings} />
          {productionResult.artifacts.map((artifact) => <div key={artifact.fileId} className="flex flex-wrap items-center gap-3">
            <a className="underline text-[#9A3412]" href={`/api/artifacts/${encodeURIComponent(artifact.fileId)}/download`}>{artifact.fileName ?? 'Üretim paketini indir'}</a>
            <code>{artifact.sha256}</code><span>{artifact.validationStatus}</span>
          </div>)}
          {productionResult.warnings.map((warning, index) => <p key={index} className="text-[#92400E]">Uyarı: {warning}</p>)}
        </div>}
      </section>

      <section className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4" aria-labelledby="job-history-heading">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 id="job-history-heading" className="text-base font-semibold text-[#1C1917]">Kalıcı iş geçmişi</h2>
            <p className="text-xs text-[#57534E]">Kurtarılan işler ve belirsiz sonuçlar bu listede sayfa yenilemesinden sonra da görünür.</p>
          </div>
          <button type="button" onClick={() => void refreshJobHistory()} disabled={isLoadingJobHistory} className="rounded border border-[#D6CEBE] px-3 py-2 text-xs disabled:opacity-50">
            {isLoadingJobHistory ? 'Geçmiş yenileniyor…' : 'İş geçmişini yenile'}
          </button>
        </div>
        {jobHistoryError && <p role="alert">İş geçmişi yüklenemedi: {jobHistoryError}</p>}
        {!jobHistoryError && !isLoadingJobHistory && jobHistory.length === 0 && <p role="status">Bu projede kalıcı iş kaydı yok.</p>}
        <p className="text-xs text-[#625C56]">İş geçmişi salt okunurdur. İptal, otomatik yeniden deneme veya sonucu operatörce değiştirme desteklenmiyor; belirsiz sonuçlarda kayıt ve mevcut çıktıları inceleyin.</p>
        <div className="space-y-3">
          {jobHistory.map((job) => <article key={job.jobId} className="rounded border border-[#D6CEBE] bg-white p-3 space-y-2">
            <JobProgressPanel jobId={job.jobId} state={job.state} jobVersion={job.jobVersion} failureCode={job.failureCode} />
            <p className="text-xs text-[#57534E]">Oluşturuldu: {new Date(job.createdAt).toLocaleString()} · Güncellendi: {new Date(job.updatedAt).toLocaleString()}</p>
            {job.resultArtifactIds.length > 0 ? <ul className="list-disc pl-5 text-xs">{job.resultArtifactIds.map((artifactId) => <li key={artifactId}><a className="underline text-[#9A3412]" href={`/api/artifacts/${encodeURIComponent(artifactId)}/download`}>İş çıktısını indir · {artifactId}</a></li>)}</ul> : <p className="text-xs text-[#625C56]">Bu iş kaydında indirilebilir çıktı kimliği yok.</p>}
          </article>)}
        </div>
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#1C1917]">
              1. Şema Doğrulamalı Sayı Planı JSON (Aktif)
            </h2>
            <span className="text-xs font-mono text-[#137A3B] font-semibold">Destekleniyor</span>
          </div>
          <p className="text-xs text-[#57534E]">
            Makale sıralaması, arketip adayları, sezgisel sayfa bütçesi ve SHA-256 doğrulama özetini içeren sürüm kontrollü JSON çıktısı.
          </p>
          {plan ? (
            <a
              href={`/api/issue-plans/${encodeURIComponent(plan.planId)}/export`}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Sayı Planını İndir ({plan.planId} · v{plan.version})</span>
            </a>
          ) : (
            <p className="text-xs text-[#625C56]">Aktif sayı planı bulunamadı.</p>
          )}
        </div>

        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#1C1917]">
              2. IDML Yapısal Denetim Manifestoları (Aktif)
            </h2>
            <span className="text-xs font-mono text-[#137A3B] font-semibold">Destekleniyor</span>
          </div>
          <p className="text-xs text-[#57534E]">
            Her IDML arşivi için çıkarılan Story/TextFrame grafiği, stil kimlikleri ve doğrulama bulgularını içeren tam JSON raporu.
          </p>
          <div className="flex flex-wrap gap-2">
            {reportList.map((rep) => (
              <button
                key={rep.fileId}
                type="button"
                onClick={() => handleDownloadReport(rep)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{rep.fileName} Raporu</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Explicit Unavailability & RendererAdapter Execution Section (Rule 1, 2, 6) */}
      <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              3. Dizgi Motoru ve Yerel Adobe InDesign Çıktıları (.indd / Üretilmiş PDF Provası)
            </h2>
            <p className="text-xs text-[#57534E]">
              Sahte <code className="font-mono">.indd</code> veya sahte dizgi PDF&apos;i üretilmez. Aşağıdaki adaptörler gerçek yetenek durumlarını raporlar:
            </p>
          </div>
          <span className="text-xs font-mono text-[#B45309] font-semibold whitespace-nowrap">
            Native InDesign integration not yet connected
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div className="p-4 bg-white border border-[#E7E2D8] rounded space-y-2.5">
            <div className="font-mono font-semibold text-[#1C1917]">
              Adaptör A: dry-run-structural-validator
            </div>
            <p className="text-[#57534E]">
              Yalnızca sayı planı ve EditOperation ön koşullarını doğrular; yapısal doğrulama raporu üretir.
            </p>
            <button
              type="button"
              disabled={isBusy || isRunningInspection}
              onClick={() => void handleRunDurableInspection('dry-run-structural-validator')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] disabled:opacity-50 rounded whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Yapısal Dry-Run Doğrulamasını Çalıştır</span>
            </button>
          </div>

          <div className="p-4 bg-white border border-[#E7E2D8] rounded space-y-2.5">
            <div className="font-mono font-semibold text-[#9A3412]">
              Adaptör B: adobe-indesign-uxp-bridge (Faz D)
            </div>
            <p className="text-[#57534E]">
              Yerel Adobe InDesign bağlantısı henüz yapılandırılmadı (<code className="font-mono">not-configured</code>). <code className="font-mono">.indd</code> ve dizgi doğrulanmış PDF provası için Faz D yerel UXP köprüsü gereklidir.
            </p>
            <button
              type="button"
              disabled={isBusy || isRunningInspection}
              onClick={() => void handleRunDurableInspection('adobe-indesign-uxp-bridge')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#9A3412] border border-[#9A3412] hover:bg-[#FFEDD5] disabled:opacity-50 rounded whitespace-nowrap"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>InDesign Adaptör Durumunu Sorgula</span>
            </button>
            <OperatorStatusAndDiagnosticsPanel health={health} mode="compact" />
          </div>
        </div>

        {visibleRenderError && (
          <p role="alert" className="text-xs text-[#DC2626]">
            {visibleRenderError}
          </p>
        )}

        {visibleRenderResult && (() => {
          const presentation = getRenderStatusPresentation(
            visibleRenderResult.status,
            visibleRenderResult.job?.state,
          );
          return (
            <div className="p-4 bg-[#F3EFE6] border border-[#D6CEBE] rounded font-mono text-xs space-y-1.5">
              <JobProgressPanel
                jobId={visibleRenderResult.job?.jobId ?? visibleRenderResult.jobId}
                state={presentation.panelState}
                jobVersion={visibleRenderResult.job?.jobVersion}
                warnings={visibleRenderResult.warnings}
              />
              <div>
                <strong>İş Kimliği (jobId):</strong> {visibleRenderResult.jobId} ·{' '}
                <strong>Durum (RenderStatus):</strong>{' '}
                <span className={presentation.statusClassName}>
                  {presentation.badgeLabel}
                </span>
              </div>
              {presentation.notice && (
                <div className="text-[#92400E]">
                  {presentation.notice}
                </div>
              )}
              <div>
                <strong>Üretilen Çıktılar (Artifacts):</strong>{' '}
                {visibleRenderResult.artifacts.length === 0
                  ? 'Yok (Yerel InDesign bağlı değil)'
                  : visibleRenderResult.artifacts
                      .map((a) => `${a.fileId} [${a.kind} / ${a.validationStatus}]`)
                      .join(', ')}
              </div>
              {visibleRenderResult.warnings.map((w, i) => (
                <div key={i} className="text-[#92400E]">
                  Uyarı: {w}
                </div>
              ))}
            </div>
          );
        })()}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 09. AYARLAR (SETTINGS, PRIVACY & MCP ARCHITECTURE) VIEW
// ---------------------------------------------------------------------------

export const SettingsView: React.FC<{
  health: HealthResponse | null;
}> = ({ health }) => {
  const healthVm = normalizeHealthDiagnostics(health);

  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          09. Sistem Ayarları, Sunucu Gizliliği ve MCP Mimarisi
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Çalışma Ortamı Sınırları ve Uzantı Noktaları
        </h1>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 text-xs">
        {/* Server-Side AI Provider Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3 min-w-0">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <Server className="w-4 h-4 text-[#9A3412] shrink-0" />
            <span>Sunucu Taraflı Gemini Sağlayıcısı</span>
          </div>
          <div className="font-mono tabular-nums text-[#44403C] space-y-1">
            <div>
              Durum:{' '}
              <strong
                className={
                  healthVm.aiStatus.isNeutral
                    ? 'text-[#625C56]'
                    : healthVm.aiStatus.available
                    ? 'text-[#137A3B]'
                    : 'text-[#B45309]'
                }
              >
                {healthVm.aiStatus.isNeutral
                  ? 'Sunucu Durumu Bekleniyor'
                  : healthVm.aiStatus.available
                  ? 'AI Hazır (Server Key Mevcut)'
                  : 'AI Devre Dışı (Anahtar Tanımlı Değil)'}
              </strong>
            </div>
            <div className="break-words [overflow-wrap:anywhere]">
              Model: {health?.aiProvider.configuredModel ?? 'gemini-4-argon'}
            </div>
            <div className="break-words [overflow-wrap:anywhere]">
              Çalışma Modu: {health?.aiProvider.mode ?? 'server-side-opt-in'}
            </div>
          </div>
          <p className="text-[#57534E] leading-relaxed break-words [overflow-wrap:anywhere]">
            {health?.aiProvider.notice ??
              'GEMINI_API_KEY yalnızca sunucu ortamında okunur; tarayıcıya asla gönderilmez ve uygulama açılışında otomatik model çağrısı yapılmaz.'}
          </p>
        </div>

        {/* Ephemeral Storage Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3 min-w-0">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <HardDrive className="w-4 h-4 text-[#9A3412] shrink-0" />
            <span>Yerel Kalıcı Saklama & Dağıtım Sınırı</span>
          </div>
          <div className="font-mono text-[#44403C] space-y-1">
            <div className="break-words [overflow-wrap:anywhere]">
              Depolama Modu: <strong>{healthVm.storageModeLabel}</strong>
            </div>
            <div className="break-words [overflow-wrap:anywhere]">
              Dağıtım Kapsamı: <strong>{healthVm.deploymentScopeLabel}</strong>
            </div>
          </div>
          <p className="text-[#57534E] leading-relaxed break-words [overflow-wrap:anywhere]">
            Projeler, özgün kaynak baytları ve üretim çıktıları bu bilgisayarda SHA-256 doğrulamasıyla kalıcı tutulur. Depolama yerel kullanıcı hesabı kapsamındadır ve şifrelenmiş değildir; uygulama yalnızca loopback üzerinde çalışır.
          </p>
        </div>

        {/* Read-Only STDIO MCP Server Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <FileCode2 className="w-4 h-4 text-[#9A3412]" />
            <span>Harici Ajan &amp; Salt Okunur STDIO MCP Sunucusu</span>
          </div>
          <div className="font-mono text-[#1C1917] font-semibold">
            Durum: Salt Okunur STDIO MCP Hazır · İsteğe Bağlı Yerel Başlatma
          </div>
          <p className="text-[#57534E] leading-relaxed">
            <code className="font-mono">@modelcontextprotocol/sdk</code> tabanlı isteğe bağlı salt okunur STDIO MCP sunucusu (<code className="font-mono">bun run mcp:stdio</code> / <code className="font-mono">bun run mcp:stdio:dev</code>, <code className="font-mono">src/server/mcp/stdio.ts</code>) yerel <code className="font-mono">FOLIOWEAVE_DATA_DIR</code> ön kontrolüyle <code className="font-mono">list_projects</code> ve <code className="font-mono">get_project_overview</code> araçlarını sunar; yazma metinlerini veya ikili kaynakları dışa açmaz ve yerel belge değişikliği yapmaz.
          </p>
        </div>
      </div>

      <OperatorStatusAndDiagnosticsPanel health={health} mode="full" />
    </div>
  );
};
