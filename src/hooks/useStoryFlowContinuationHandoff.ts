import { useCallback, useEffect, useState } from 'react';
import type { StoryFlowContinuationHandoffContext } from '../components/StoryFlowContinuationBanner.tsx';
import type { NavSectionId } from './useFolioWeaveWorkbench.ts';

export function useStoryFlowContinuationHandoff(
  selectedProjectId: string | null,
  setSelectedArticleId: (articleId: string | null) => void,
  requestNavigation: (target: NavSectionId) => void
) {
  const [continuationHandoff, setContinuationHandoff] =
    useState<StoryFlowContinuationHandoffContext | null>(null);

  useEffect(() => {
    setContinuationHandoff(null);
  }, [selectedProjectId]);

  const dismissContinuationHandoff = useCallback(() => {
    setContinuationHandoff(null);
  }, []);

  const openIssuePlannerFromContinuation = useCallback(
    (context: StoryFlowContinuationHandoffContext) => {
      setSelectedArticleId(context.articleId);
      setContinuationHandoff(context);
      requestNavigation('sayi-planlayici');
    },
    [requestNavigation, setSelectedArticleId]
  );

  return {
    continuationHandoff,
    dismissContinuationHandoff,
    openIssuePlannerFromContinuation,
  };
}
