import React, { useEffect, useRef } from 'react';
import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../lib/api.ts';

export interface StagedContinuationDraft {
  proposalId: string;
  planId: string;
  planVersion: number;
  articleId: string;
  articleTitle: string;
  targetStoryId: string;
  sourceFileId: string;
  pageDelta: number;
  projectedTotalMaxPages: number;
  targetPageBudget: number;
  kind: 'preserve-existing-threading' | 'review-required-continuation-page';
}

export function buildStagedContinuationArticles(
  items: readonly IssuePlanArticleItem[],
  draft: StagedContinuationDraft
): IssuePlanArticleItem[] {
  if (draft.pageDelta <= 0) return [...items];
  return items.map((item) =>
    item.articleId === draft.articleId
      ? {
          ...item,
          estimatedPages: {
            ...item.estimatedPages,
            min: item.estimatedPages.min + draft.pageDelta,
            max: item.estimatedPages.max + draft.pageDelta,
            source: 'heuristic-unmeasured' as const,
            rationale: `${item.estimatedPages.rationale} (Salt-okunur devam taslağı önizlemesi: +${draft.pageDelta} s.)`,
          },
        }
      : item
  );
}

export function useStagedContinuationPreview(options: {
  draft: StagedContinuationDraft | null | undefined;
  plan: VersionedIssuePlan | null;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  items: readonly IssuePlanArticleItem[];
  sectionConstraints: readonly IssueSectionConstraint[];
  onPreviewOptimization?: (
    payload: IssuePlanOptimizePreviewPayload
  ) => Promise<IssuePlanOptimizePreviewResponse>;
  onStart: () => void;
  onSuccess: (result: IssuePlanOptimizePreviewResponse) => void;
  onError: (message: string) => void;
  onFinish: () => void;
}): void {
  const {
    draft,
    plan,
    issueTitle,
    issueNumber,
    targetPageBudget,
    items,
    sectionConstraints,
    onPreviewOptimization,
    onStart,
    onSuccess,
    onError,
    onFinish,
  } = options;
  const triggeredKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!draft || !plan || !onPreviewOptimization || draft.planId !== plan.planId) {
      if (!draft) triggeredKeyRef.current = null;
      return;
    }
    const triggerKey = `${draft.proposalId}:${plan.planId}:${plan.version}`;
    if (triggeredKeyRef.current === triggerKey) return;
    triggeredKeyRef.current = triggerKey;

    let cancelled = false;
    onStart();
    void onPreviewOptimization({
      planId: plan.planId,
      expectedVersion: plan.version,
      issueTitle: issueTitle || plan.issueTitle,
      issueNumber: issueNumber || plan.issueNumber,
      targetPageBudget,
      articles: buildStagedContinuationArticles(items, draft),
      ...(sectionConstraints.length > 0 ? { sectionConstraints: [...sectionConstraints] } : {}),
    })
      .then((result) => {
        if (!cancelled) onSuccess(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) onError(error instanceof Error ? error.message : 'Devam taslağı önizlemesi hesaplanamadı.');
      })
      .finally(() => {
        if (!cancelled) onFinish();
      });

    return () => {
      cancelled = true;
    };
  }, [draft, plan, issueTitle, issueNumber, targetPageBudget, items, sectionConstraints, onPreviewOptimization]);
}

interface ContinuationStagingBannerProps {
  draft: StagedContinuationDraft;
  isPreviewing: boolean;
  onRerunPreview?: () => void;
  onDismiss: () => void;
}

export const ContinuationStagingBanner: React.FC<ContinuationStagingBannerProps> = ({
  draft,
  isPreviewing,
  onRerunPreview,
  onDismiss,
}) => {
  const deltaText = draft.pageDelta > 0 ? `+${draft.pageDelta} sayfa` : '0 sayfa (mevcut zincir)';

  return (
    <section
      aria-labelledby="staged-continuation-draft-heading"
      role="region"
      className="p-4 rounded-md border border-[#D97706] bg-[#FFFBEB] text-xs text-[#7C2D12] space-y-2"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 id="staged-continuation-draft-heading" className="text-sm font-semibold text-[#7C2D12]">
            Öykü Akışı Devam Taslağı — Salt-Okunur Bütçe Önizlemesi
          </h2>
          <p className="text-[#92400E]">
            <strong>{draft.articleTitle}</strong> (Story <code className="font-mono">{draft.targetStoryId}</code>) için{' '}
            <strong>{deltaText}</strong> devam önerisi sahnelendi. Sezgisel üst sınır tahmini:{' '}
            <strong>
              {draft.projectedTotalMaxPages}/{draft.targetPageBudget}
            </strong>{' '}
            sayfa.
          </p>
          <p className="text-[11px] text-[#78350F]">
            Bu sahneleme yalnızca salt-okunur bütçe ve sayfa ritmi önizlemesi çalıştırır; siz açıkça{' '}
            <strong>Doğrula ve Kaydet</strong> düğmesine basana kadar kayıtlı sayı planında hiçbir değişiklik yapılmaz.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onRerunPreview && (
            <button
              type="button"
              disabled={isPreviewing}
              onClick={onRerunPreview}
              className="px-3 py-1.5 rounded border border-[#D97706] bg-white text-[#7C2D12] font-medium hover:bg-[#FEF3C7] disabled:opacity-50"
            >
              {isPreviewing ? 'Önizleniyor…' : 'Bütçe önizlemesini yenile'}
            </button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            className="px-3 py-1.5 rounded border border-[#D6CEBE] bg-white text-[#57534E] hover:bg-[#F3EFE6]"
          >
            Devam taslağını kapat
          </button>
        </div>
      </div>
    </section>
  );
};
