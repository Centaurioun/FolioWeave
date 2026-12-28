import React from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { StoryFlowContinuationResponse } from '../lib/api.ts';

export interface StoryFlowContinuationHandoffContext {
  planId: string;
  planVersion: number;
  planDigest: string;
  articleId: string;
  articleTitle: string;
  sourceFileId: string;
  sourceIdmlSha256: string;
  targetStoryId: string;
  proposalId: string;
  alternativeKind: StoryFlowContinuationResponse['result']['alternatives'][number]['kind'];
  pageDelta: number;
  projectedTotalMaxPages: number;
  targetPageBudget: number;
  humanReviewRequired: boolean;
  nativeVerificationRequired: boolean;
  constraints: string[];
  unknownMeasurements: string[];
}

interface StoryFlowContinuationHandoffBannerProps {
  handoff: StoryFlowContinuationHandoffContext;
  currentPlan: VersionedIssuePlan;
  onDismiss?: () => void;
}

export const StoryFlowContinuationHandoffBanner: React.FC<StoryFlowContinuationHandoffBannerProps> = ({
  handoff,
  currentPlan,
  onDismiss,
}) => {
  const isStalePlan =
    currentPlan.planId !== handoff.planId || currentPlan.version !== handoff.planVersion;
  const alternativeLabel =
    handoff.alternativeKind === 'preserve-existing-threading'
      ? 'Mevcut zinciri koru'
      : 'İnceleme gerektiren devam sayfası';

  return (
    <section
      aria-labelledby="story-flow-handoff-title"
      data-testid="story-flow-continuation-handoff-banner"
      className="p-4 bg-[#FFFBEB] border border-[#D97706] rounded-md space-y-2 text-xs text-[#7C2D12]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="story-flow-handoff-title" className="text-sm font-semibold text-[#1C1917]">
            Öykü Akışı Devam İnceleme Bağlamı (Salt Okunur)
          </h2>
          <p className="text-[11px] text-[#7C2D12] mt-0.5">
            Bu aktarım salt okunur inceleme rehberidir; sayı planında otomatik değişiklik, kaydetme veya onay yapılmaz.
          </p>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className="rounded border border-[#D97706] bg-white px-2.5 py-1 text-xs font-medium text-[#7C2D12] hover:bg-[#FEF3C7]"
          >
            Bağlamı kapat
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
        <div className="p-2.5 bg-white border border-[#F3DFC1] rounded">
          <div className="text-[11px] text-[#57534E]">Makale / Story</div>
          <div className="font-semibold text-[#1C1917]">{handoff.articleTitle}</div>
          <div className="font-mono text-[11px] text-[#57534E]">
            Story {handoff.targetStoryId} · IDML {handoff.sourceIdmlSha256.slice(0, 10)}…
          </div>
        </div>
        <div className="p-2.5 bg-white border border-[#F3DFC1] rounded">
          <div className="text-[11px] text-[#57534E]">İncelenen Öneri</div>
          <div className="font-semibold text-[#1C1917]">{alternativeLabel}</div>
          <div className="font-mono text-[11px] text-[#57534E]">
            Kaynak plan: v{handoff.planVersion} · Özet {handoff.planDigest.slice(0, 10)}…
          </div>
        </div>
        <div className="p-2.5 bg-white border border-[#F3DFC1] rounded">
          <div className="text-[11px] text-[#57534E]">Sezgisel Bütçe Etkisi</div>
          <div className="font-semibold text-[#1C1917]">
            Sayfa etkisi: {handoff.pageDelta > 0 ? '+' : ''}
            {handoff.pageDelta} · Üst sınır: {handoff.projectedTotalMaxPages}/{handoff.targetPageBudget}
          </div>
          <div className="text-[11px] text-[#92400E]">
            Gerçek taşma ölçülmedi · {handoff.nativeVerificationRequired ? 'InDesign doğrulaması gerekiyor' : 'Çevrimdışı inceleme'}
          </div>
        </div>
      </div>

      {isStalePlan && (
        <p role="status" className="text-xs font-medium text-[#991B1B]">
          Uyarı: Aktif sayı planı (v{currentPlan.version}) bu önerinin hesaplandığı plan sürümünden (v{handoff.planVersion}) farklıdır.
        </p>
      )}
    </section>
  );
};
