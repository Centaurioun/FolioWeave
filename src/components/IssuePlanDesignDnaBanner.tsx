import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import type {
  IssuePlanDesignDnaPolicy,
  IssuePlanDesignDnaRebind,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { api, type DesignDnaConstraintBundleDto } from '../lib/api.ts';

interface IssuePlanDesignDnaBannerProps {
  projectId: string;
  isSampleProject: boolean;
  plan: VersionedIssuePlan;
  availableEraIds: string[];
  activeEraId?: string;
  isBusy: boolean;
  onRebindPlan: (rebind: IssuePlanDesignDnaRebind) => Promise<void>;
}

export const IssuePlanDesignDnaBanner: React.FC<IssuePlanDesignDnaBannerProps> = ({
  projectId,
  isSampleProject,
  plan,
  availableEraIds,
  activeEraId,
  isBusy,
  onRebindPlan,
}) => {
  const initialEra = plan.targetDesignEraId ?? activeEraId ?? availableEraIds[0] ?? '';
  const [selectedEraId, setSelectedEraId] = useState<string>(initialEra);
  const [selectedPolicy, setSelectedPolicy] = useState<IssuePlanDesignDnaPolicy>(
    plan.designDnaPolicy ?? 'allow-inferred-review'
  );
  const [bundle, setBundle] = useState<DesignDnaConstraintBundleDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const [rebinding, setRebinding] = useState(false);
  const [rebindError, setRebindError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedEraId(plan.targetDesignEraId ?? activeEraId ?? availableEraIds[0] ?? '');
    setSelectedPolicy(plan.designDnaPolicy ?? 'allow-inferred-review');
  }, [plan.planId, plan.targetDesignEraId, plan.designDnaPolicy, activeEraId, availableEraIds]);

  useEffect(() => {
    if (isSampleProject || !projectId) {
      setBundle(null);
      setBundleError(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setBundleError(null);
    api
      .getDesignDnaBundle(projectId, selectedEraId || undefined, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setBundle(res);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setBundle(null);
        setBundleError((err as Error).message || 'Tasarım DNA kısıt paketi yüklenemedi.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, isSampleProject, selectedEraId, plan.version]);

  if (isSampleProject) return null;

  const isBound = Boolean(plan.targetDesignEraId && plan.designDnaBundleSha256);
  const eraMatches = Boolean(bundle && plan.targetDesignEraId === bundle.designEraId);
  const digestMatches = Boolean(
    bundle &&
      eraMatches &&
      plan.designDnaBundleSha256?.toLowerCase() === bundle.contentSha256.toLowerCase()
  );
  const hasDrift = Boolean(bundle && isBound && (!eraMatches || !digestMatches));
  const needsPolicyUpdate = Boolean(
    bundle && isBound && digestMatches && selectedPolicy !== (plan.designDnaPolicy ?? 'allow-inferred-review')
  );

  const eraChoices = Array.from(
    new Set([
      ...(plan.targetDesignEraId ? [plan.targetDesignEraId] : []),
      ...(activeEraId ? [activeEraId] : []),
      ...availableEraIds,
    ].filter(Boolean))
  );

  const handleRebind = async () => {
    if (!bundle) return;
    setRebinding(true);
    setRebindError(null);
    try {
      await onRebindPlan({
        targetDesignEraId: bundle.designEraId,
        designDnaBundleSha256: bundle.contentSha256,
        designDnaPolicy: selectedPolicy,
        reason: hasDrift
          ? 'Tasarım DNA kural/paket özeti sapması incelenerek güncel pakete yeniden bağlandı.'
          : 'Sayı planı seçili Tasarım DNA dönem paketine açık olarak bağlandı.',
        confirmed: true,
      });
    } catch (err) {
      setRebindError((err as Error).message || 'Yeniden bağlama başarısız oldu.');
    } finally {
      setRebinding(false);
    }
  };

  return (
    <section
      aria-label="Tasarım DNA Dönem Bağı"
      className={`p-3.5 rounded-md border text-xs space-y-2.5 ${
        hasDrift
          ? 'bg-[#FFFBEB] border-[#D97706] text-[#78350F]'
          : digestMatches
            ? 'bg-white border-[#D6CEBE] text-[#1C1917]'
            : 'bg-[#FBF9F5] border-[#D6CEBE] text-[#44403C]'
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          {hasDrift ? (
            <ShieldAlert className="w-4 h-4 text-[#B45309] shrink-0" />
          ) : digestMatches ? (
            <CheckCircle2 className="w-4 h-4 text-[#15803D] shrink-0" />
          ) : (
            <Lock className="w-4 h-4 text-[#57534E] shrink-0" />
          )}
          <span className="font-semibold">Tasarım DNA Dönem Kilidi</span>
          <span className="px-2 py-0.5 rounded bg-[#F3EFE6] border border-[#E7E2D8] font-mono text-[11px]">
            {plan.targetDesignEraId ?? 'Bağlı dönem yok (eski plan)'}
          </span>
          {digestMatches && (
            <span className="px-2 py-0.5 rounded bg-[#DCFCE7] text-[#166534] font-medium">
              Paket Özeti Eşleşiyor ({plan.designDnaBundleSha256?.slice(0, 12)})
            </span>
          )}
          {hasDrift && (
            <span className="px-2 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] font-semibold">
              Paket Sapması Tespit Edildi
            </span>
          )}
        </div>
        <div className="text-[11px] text-[#57534E]">
          Kalibrasyon: <code className="font-mono">calibratedNativeMeasurement: false</code>
        </div>
      </div>

      {loading && <div className="text-[#57534E]">Tasarım DNA kısıt paketi denetleniyor…</div>}
      {!loading && bundleError && (
        <div className="text-[#57534E] flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{bundleError}</span>
        </div>
      )}

      {!loading && bundle && (
        <div className="space-y-2">
          {hasDrift && (
            <div role="alert" className="p-2.5 bg-white border border-[#F59E0B] rounded text-[#92400E]">
              Kayıtlı paket özeti (<code className="font-mono">{plan.designDnaBundleSha256?.slice(0, 12)}</code>)
              güncel <code className="font-mono">{bundle.designEraId}</code> paketiyle (
              <code className="font-mono">{bundle.contentSha256.slice(0, 12)}</code>) eşleşmiyor.
              Kaydetme, önizleme ve öykü akışı yeniden hesaplamaları güncel pakete yeniden bağlanana kadar engellenir.
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {eraChoices.length > 0 && (
              <label className="flex items-center gap-1.5">
                <span className="text-[#57534E]">Dönem:</span>
                <select
                  aria-label="Hedef Tasarım DNA Dönemi"
                  value={selectedEraId}
                  onChange={(e) => setSelectedEraId(e.target.value)}
                  className="px-2 py-1 bg-white border border-[#D6CEBE] rounded text-xs font-mono"
                >
                  {eraChoices.map((era) => (
                    <option key={era} value={era}>
                      {era}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="flex items-center gap-1.5">
              <span className="text-[#57534E]">Politika:</span>
              <select
                aria-label="Tasarım DNA Arketip Politikası"
                value={selectedPolicy}
                onChange={(e) => setSelectedPolicy(e.target.value as IssuePlanDesignDnaPolicy)}
                className="px-2 py-1 bg-white border border-[#D6CEBE] rounded text-xs"
              >
                <option value="allow-inferred-review">Çıkarımlı + İnceleme (allow-inferred-review)</option>
                <option value="strict-approved-only">Yalnızca Onaylı (strict-approved-only)</option>
              </select>
            </label>
            {(hasDrift || !isBound || needsPolicyUpdate) && (
              <button
                type="button"
                disabled={isBusy || rebinding}
                onClick={() => void handleRebind()}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 text-white font-medium"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isBound ? 'Güncel Pakete Yeniden Bağla' : 'Dönem Paketine Bağla'}</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#E7E2D8] text-[11px] text-[#57534E]">
            <span className="font-medium text-[#1C1917]">Aktif Rol–Stil Eşlemeleri:</span>
            {bundle.roleStyleMappings.length === 0 ? (
              <span>Henüz çıkarılmış paragraf stili eşlemesi yok.</span>
            ) : (
              bundle.roleStyleMappings.map((m) => (
                <span
                  key={`${m.role}-${m.paragraphStyleId ?? m.characterStyleId ?? ''}`}
                  className="px-1.5 py-0.5 rounded bg-[#F3EFE6] border border-[#E7E2D8] font-mono text-[10px]"
                >
                  {m.role}→{m.paragraphStyleId ?? m.characterStyleId}
                </span>
              ))
            )}
          </div>
        </div>
      )}

      {rebindError && (
        <div role="alert" className="p-2 bg-white border border-[#DC2626] rounded text-[#DC2626]">
          Yeniden bağlama hatası: {rebindError}
        </div>
      )}
    </section>
  );
};
