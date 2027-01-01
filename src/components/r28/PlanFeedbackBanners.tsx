import React from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { AlternativeIssuePlanProposal } from '../../../packages/contracts/src/index.ts';

export type StagedCandidateNotice = {
  candidateId: string;
  label: string;
  strategy: AlternativeIssuePlanProposal['strategy'];
  deferredCount: number;
  keptCount: number;
};

export interface PlanFeedbackBannersProps {
  saveMessage: string | null;
  stagedCandidateNotice?: StagedCandidateNotice | null;
  saveError: string | null;
  planWarnings: readonly string[];
  externalPlanChanged: boolean;
  sectionValidationErrors: readonly string[];
  onReloadCurrentPlan: () => void;
}

export const PlanFeedbackBanners: React.FC<PlanFeedbackBannersProps> = ({
  saveMessage,
  stagedCandidateNotice,
  saveError,
  planWarnings,
  externalPlanChanged,
  sectionValidationErrors,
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
      {stagedCandidateNotice && (
        <div
          role="status"
          aria-live="polite"
          className="p-3.5 bg-[#FFFBEB] border border-[#D97706] rounded-md text-xs text-[#7C2D12] space-y-1"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">
              Yerel Taslağa Aktarılan Aday: {stagedCandidateNotice.label}
            </span>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <span className="rounded border border-[#D6CEBE] bg-white px-1.5 py-0.5 text-[#1C1917]">
                {stagedCandidateNotice.strategy}
              </span>
              <span className="rounded border border-[#D6CEBE] bg-white px-1.5 py-0.5 text-[#1C1917]">
                heuristic-unmeasured
              </span>
              <span className="rounded border border-[#D6CEBE] bg-white px-1.5 py-0.5 text-[#1C1917]">
                nativeLayoutVerified: false
              </span>
              <span className="rounded border border-[#D6CEBE] bg-white px-1.5 py-0.5 text-[#1C1917]">
                humanApprovalRequired: true
              </span>
            </div>
          </div>
          <p className="text-[#57534E]">
            {stagedCandidateNotice.keptCount} makale taslakta tutuldu,{' '}
            {stagedCandidateNotice.deferredCount} makale ertelendi. Henüz sunucuya kaydedilmedi —
            kalıcı kayıt için <strong>Doğrula ve Kaydet</strong> veya iptal için{' '}
            <strong>Taslağı bırak</strong> düğmesini kullanın.
          </p>
        </div>
      )}
      {saveError && (
        <div role="alert" className="p-3.5 bg-white border border-[#DC2626] rounded-md text-xs text-[#991B1B] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          {saveError === 'APPROVAL_CANNOT_SURVIVE_CONSTRAINT_CHANGE' ? (
            <span>
              Plan onaylı. Taslak kaydedilmedi. Mevcut onayı korumak için bölüm etiketlerini,
              kısıtları, makale sırasını ve bölüm üyeliklerini kayıtlı hâline getirip yeniden deneyin.
              Tüm yerel değişikliklerden vazgeçmek için <strong>Taslağı bırak</strong> düğmesini kullanın.
            </span>
          ) : (
            <span>Doğrulama Hatası: {saveError}</span>
          )}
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
    </>
  );
};
