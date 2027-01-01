import React from 'react';
import type { StoryContinuationAlternative } from '../../packages/contracts/src/index.ts';

export interface StoryFlowContinuationHandoffContext {
  projectId: string;
  planId: string;
  planVersion: number;
  articleId: string;
  articleTitle: string;
  storyId: string;
  alternativeKind: StoryContinuationAlternative['kind'];
  pageDelta: number;
  projectedTotalMaxPages: number;
  targetPageBudget: number;
  fitsHeuristicMaximum: boolean;
  nativeVerificationRequired: boolean;
}

interface StoryFlowContinuationBannerProps {
  context: StoryFlowContinuationHandoffContext;
  onDismiss: () => void;
}

export const StoryFlowContinuationBanner: React.FC<StoryFlowContinuationBannerProps> = ({
  context,
  onDismiss,
}) => {
  const deltaLabel =
    context.pageDelta > 0 ? `+${context.pageDelta} sayfa` : `${context.pageDelta} sayfa`;

  return (
    <section
      role="region"
      aria-label="Öykü akışı devam önerisi inceleme bağlamı"
      data-testid="story-flow-continuation-banner"
      className="p-4 bg-[#FFFBEB] border border-[#D97706] rounded-md text-xs text-[#7C2D12] space-y-2"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="font-semibold text-[#1C1917]">
            Öykü Akışı Devam Önerisi — Salt Okunur İnceleme Bağlamı (v{context.planVersion})
          </div>
          <div>
            Makale: <strong>{context.articleTitle}</strong> · Story{' '}
            <code className="font-mono">{context.storyId}</code> · Önerilen fark:{' '}
            <strong className="font-mono">{deltaLabel}</strong> · Öngörülen sezgisel üst sınır:{' '}
            <strong className="font-mono">
              {context.projectedTotalMaxPages}/{context.targetPageBudget} s.
            </strong>{' '}
            ({context.fitsHeuristicMaximum ? 'bütçe içinde' : 'bütçe üst sınırı aşılabilir'})
          </div>
          <p className="text-[11px] text-[#92400E]">
            Bu aktarım salt okunurdur; sayı planı otomatik kaydedilmedi ve onaylanmadı. Gerçek dizgi,
            metin taşması ve devam sayfası yerleşimi yerel Adobe InDesign doğrulaması gerektirir.
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded border border-[#D97706] bg-white px-2.5 py-1 text-xs font-medium text-[#7C2D12] hover:bg-[#FEF3C7] whitespace-nowrap shrink-0"
        >
          Bağlamı Kapat
        </button>
      </div>
    </section>
  );
};
