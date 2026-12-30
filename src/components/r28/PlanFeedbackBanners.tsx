import React from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { StagedCandidateNotice } from '../../lib/issue-plan-staging.ts';

export interface PlanFeedbackBannersProps {
  saveMessage: string | null;
  saveError: string | null;
  planWarnings: readonly string[];
  externalPlanChanged: boolean;
  sectionValidationErrors: readonly string[];
  stagedCandidate?: StagedCandidateNotice | null;
  onReloadCurrentPlan: () => void;
}

export const PlanFeedbackBanners: React.FC<PlanFeedbackBannersProps> = ({
  saveMessage,
  saveError,
  planWarnings,
  externalPlanChanged,
  sectionValidationErrors,
  stagedCandidate,
  onReloadCurrentPlan,
}) => {
  return (
    <>
      {saveMessage && (
        <div
          role="status"
          className="p-3.5 bg-white border border-[#16A34A] rounded-md text-xs text-[#137A3B] flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{saveMessage}</span>
        </div>
      )}
      {saveError && (
        <div className="p-3.5 bg-white border border-[#DC2626] rounded-md text-xs text-[#DC2626] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>Doğrulama Hatası: {saveError}</span>
        </div>
      )}
      {planWarnings.length > 0 && (
        <div className="p-3.5 bg-[#FBF9F5] border border-[#D97706] rounded-md text-xs text-[#B45309] space-y-1">
          <div className="font-semibold">Planlama Uyarıları:</div>
          <ul className="list-disc list-inside">
            {planWarnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {externalPlanChanged && (
        <div
          className="p-3.5 bg-white border border-[#D97706] rounded-md text-xs text-[#7C2D12]"
          role="alert"
        >
          <p className="font-semibold">
            Sayı planı başka bir işlemle güncellendi; taslak değişiklikleriniz korundu.
          </p>
          <p className="mt-1">
            Sürüm çakışmasını çözmek için taslağı kopyalayın veya güncel planı yükleyin.
          </p>
          <button
            type="button"
            onClick={onReloadCurrentPlan}
            className="mt-2 rounded border border-[#D6CEBE] px-3 py-1.5 font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
          >
            Güncel planı yükle ve taslağı bırak
          </button>
        </div>
      )}
      {sectionValidationErrors.length > 0 && (
        <div
          className="p-3.5 bg-white border border-[#DC2626] rounded-md text-xs text-[#991B1B]"
          role="alert"
          aria-live="assertive"
        >
          <p className="font-semibold">Bölüm kısıtlarında kaydetmeyi engelleyen çelişkiler var.</p>
          <ul className="mt-1 list-disc list-inside">
            {sectionValidationErrors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        </div>
      )}
      {stagedCandidate && (
        <div
          role="status"
          data-testid="staged-candidate-banner"
          className="p-3.5 bg-[#FFFBEB] border border-[#D97706] rounded-md text-xs text-[#7C2D12] space-y-1"
        >
          <div className="font-semibold flex flex-wrap items-center gap-2">
            <span>Aday yerel taslağa aktarıldı: {stagedCandidate.label}</span>
            <span className="font-mono text-[11px] px-1.5 py-0.5 rounded border border-[#D97706] bg-white text-[#7C2D12]">
              {stagedCandidate.strategy}
            </span>
          </div>
          <p>
            Değişiklikler yalnızca yerel taslaktadır; kalıcı olarak kaydetmek için{' '}
            <strong>Doğrula ve Kaydet</strong> düğmesini kullanın veya{' '}
            <strong>Taslağı bırak</strong> ile kayıtlı plana dönün.
            {stagedCandidate.deferredArticleIds.length > 0 && (
              <>
                {' '}
                Ertelenen {stagedCandidate.deferredArticleIds.length} makale planlanmamış makaleler listesine alındı.
              </>
            )}
          </p>
          <p className="text-[11px] text-[#57534E]">
            Kanıt sınıfı: <code className="font-mono">heuristic-unmeasured</code> ·{' '}
            <code className="font-mono">nativeLayoutVerified: false</code> ·{' '}
            <code className="font-mono">humanApprovalRequired: true</code>
          </p>
        </div>
      )}
    </>
  );
};
