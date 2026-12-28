import React, { useEffect, useState } from 'react';
import type {
  DesignDnaBundleSummaryDto,
  IssuePlanOptimizePreviewResponse,
  ProjectDesignDnaSummaryDto,
} from '../lib/api.ts';

interface IssuePlannerDesignDnaPanelProps {
  designDna?: ProjectDesignDnaSummaryDto | null;
  selectedEraId?: string;
  onSelectEra?: (eraId: string) => void;
  isSampleProject?: boolean;
  onLoadDesignDnaBundle?: (
    eraId?: string,
    signal?: AbortSignal
  ) => Promise<DesignDnaBundleSummaryDto>;
  optimizationPreview?: IssuePlanOptimizePreviewResponse | null;
  disabled?: boolean;
}

export const IssuePlannerDesignDnaPanel: React.FC<IssuePlannerDesignDnaPanelProps> = ({
  designDna,
  selectedEraId,
  onSelectEra,
  isSampleProject = false,
  onLoadDesignDnaBundle,
  optimizationPreview,
  disabled = false,
}) => {
  const [bundle, setBundle] = useState<DesignDnaBundleSummaryDto | null>(null);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const [isLoadingBundle, setIsLoadingBundle] = useState(false);

  const availableEras = designDna?.availableEraIds ?? [];
  const effectiveEraId = selectedEraId?.trim() || designDna?.activeEraId || availableEras[0] || '';
  const hasExtractedDesignDna = Boolean(designDna && !isSampleProject && availableEras.length > 0);

  useEffect(() => {
    if (!hasExtractedDesignDna || !onLoadDesignDnaBundle || !effectiveEraId) {
      setBundle(null);
      setBundleError(null);
      setIsLoadingBundle(false);
      return;
    }

    const controller = new AbortController();
    setIsLoadingBundle(true);
    setBundleError(null);

    void onLoadDesignDnaBundle(effectiveEraId, controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) {
          setBundle(loaded);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setBundle(null);
          setBundleError((err as Error).message);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingBundle(false);
        }
      });

    return () => controller.abort();
  }, [effectiveEraId, hasExtractedDesignDna, onLoadDesignDnaBundle]);

  const eraLabelById = new Map((designDna?.eras ?? []).map((era) => [era.eraId, era.label]));

  return (
    <section
      aria-labelledby="planner-design-dna-heading"
      className="rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4 space-y-3"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 id="planner-design-dna-heading" className="text-sm font-semibold text-[#1C1917]">
            Tasarım DNA Dönemi ve Kısıt Paketi (Salt-Okunur)
          </h2>
          <p className="text-xs text-[#57534E] mt-0.5">
            Optimizasyon önizlemesi seçili dönemin onaylı kısıt paketini (<code className="font-mono text-[11px]">LiveDesignDnaAdapter</code>) kullanır; dönem dışı arketipler reddedilir. Tüm ölçütler <code className="font-mono text-[11px]">calibratedNativeMeasurement: false</code>.
          </p>
        </div>

        {hasExtractedDesignDna && (
          <div className="flex items-center gap-2 shrink-0">
            <label
              htmlFor="planner-target-era-select"
              className="text-xs font-medium text-[#57534E] whitespace-nowrap"
            >
              Hedef Dönem:
            </label>
            <select
              id="planner-target-era-select"
              value={effectiveEraId}
              disabled={disabled}
              onChange={(e) => onSelectEra?.(e.target.value)}
              className="px-2.5 py-1.5 text-xs font-mono bg-white border border-[#D6CEBE] rounded text-[#1C1917] focus:outline-none focus:border-[#9A3412]"
            >
              {availableEras.map((eraId) => {
                const label = eraLabelById.get(eraId);
                return (
                  <option key={eraId} value={eraId}>
                    {label && label !== eraId ? `${label} (${eraId})` : eraId}
                  </option>
                );
              })}
            </select>
          </div>
        )}
      </div>

      {!hasExtractedDesignDna ? (
        <div className="p-2.5 rounded border border-dashed border-[#D6CEBE] bg-white text-xs text-[#625C56]">
          <strong>Çevrimdışı Yedek Mod (offline-fallback):</strong>{' '}
          {isSampleProject
            ? 'Örnek projede çıkarılmış Design DNA kısıt paketi kullanılmaz; temel şablon havuzu devrededir.'
            : 'Bu proje için henüz çıkarılmış Design DNA kısıt paketi yok; önizleme çevrimdışı yedek arketip havuzuyla çalışır.'}
        </div>
      ) : isLoadingBundle ? (
        <div role="status" className="text-xs text-[#57534E]">
          Dönem kısıt paketi yükleniyor…
        </div>
      ) : bundleError ? (
        <div role="alert" className="p-2.5 rounded border border-[#D97706] bg-white text-xs text-[#92400E]">
          Kısıt paketi okunamadı: {bundleError}
        </div>
      ) : bundle ? (
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
            <div className="p-2.5 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#625C56]">Mod</div>
              <div className="font-mono font-semibold text-[#137A3B] mt-0.5">live-bundle</div>
            </div>
            <div className="p-2.5 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#625C56]">Dönem</div>
              <div className="font-mono font-semibold text-[#1C1917] mt-0.5 truncate" title={bundle.designEraId}>
                {bundle.designEraId}
              </div>
            </div>
            <div className="p-2.5 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#625C56]">Arketip / Kural</div>
              <div className="font-mono font-semibold text-[#1C1917] mt-0.5">
                {bundle.archetypes.length} arketip · {bundle.rules.length} kural
              </div>
            </div>
            <div className="p-2.5 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#625C56]">Rol-Stil Eşlemesi</div>
              <div className="font-mono font-semibold text-[#1C1917] mt-0.5">
                {bundle.roleStyleMappings.length} rol
              </div>
            </div>
            <div className="p-2.5 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#625C56]">Paket SHA-256</div>
              <div
                className="font-mono text-[11px] font-semibold text-[#1C1917] mt-0.5 truncate"
                title={bundle.contentSha256}
              >
                {bundle.contentSha256.slice(0, 12)}…
              </div>
            </div>
          </div>

          {bundle.roleStyleMappings.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#57534E]">
              <span className="font-semibold text-[#1C1917]">Stil Eşlemeleri:</span>
              {bundle.roleStyleMappings.map((mapping, idx) => (
                <span
                  key={`${mapping.role}-${mapping.sourceStyleName ?? idx}`}
                  className="px-2 py-0.5 rounded bg-white border border-[#E7E2D8] font-mono"
                >
                  {mapping.role} → {mapping.paragraphStyleId ?? mapping.characterStyleId}
                </span>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {optimizationPreview && (
        <div className="pt-2 border-t border-[#E7E2D8] flex flex-wrap items-center gap-3 text-[11px] font-mono text-[#57534E]">
          <span>
            Son Önizleme Modu: <strong className="text-[#1C1917]">{optimizationPreview.designDnaMode}</strong>
          </span>
          {optimizationPreview.targetDesignEraId && (
            <span>
              Dönem: <strong className="text-[#1C1917]">{optimizationPreview.targetDesignEraId}</strong>
            </span>
          )}
          {optimizationPreview.designDnaBundleSha256 && (
            <span title={optimizationPreview.designDnaBundleSha256}>
              SHA-256: <strong className="text-[#1C1917]">{optimizationPreview.designDnaBundleSha256.slice(0, 12)}…</strong>
            </span>
          )}
        </div>
      )}
    </section>
  );
};
