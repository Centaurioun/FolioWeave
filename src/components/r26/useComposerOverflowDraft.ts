import { useEffect, useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  type CompositionProfileRef,
  type IdmlStyleRecord,
  type IdmlTextFrameRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  applyOverflowHandoffToMappings,
  type ComposerOverflowHandoff,
  resolvePreferredOverflowProfileId,
  useComposerOverflowProfiles,
} from '../ComposerOverflowControls.tsx';
import {
  type ComposerArticleMappings,
  evaluateOverflowPreflight,
} from '../composerModel.ts';
import {
  type ArticleReadinessWithCompiled,
  type ComposerMode,
} from './composerTypes.ts';

export interface UseComposerOverflowDraftParams {
  plan: VersionedIssuePlan;
  mode: ComposerMode;
  articleReadiness: ArticleReadinessWithCompiled[];
  articleMappings: ComposerArticleMappings;
  styles: IdmlStyleRecord[];
  textFrames: IdmlTextFrameRecord[];
  onBindCompositionProfile?: (profileRef: CompositionProfileRef | null) => Promise<void> | void;
  overflowHandoff: ComposerOverflowHandoff | null;
  setMode: Dispatch<SetStateAction<ComposerMode>>;
  setSelectedArticleIds: Dispatch<SetStateAction<string[]>>;
  setViewArticleId: Dispatch<SetStateAction<string>>;
  setArticleMappings: Dispatch<SetStateAction<ComposerArticleMappings>>;
}

export interface ComposerOverflowDraftState {
  overflowProfiles: ReturnType<typeof useComposerOverflowProfiles>;
  overflowPreflight: ReturnType<typeof evaluateOverflowPreflight>;
  panelSectionRef: MutableRefObject<HTMLElement | null>;
  overflowProfileReady: boolean;
}

function useOverflowHandoffSync(params: {
  overflowHandoff: ComposerOverflowHandoff | null;
  overflowProfiles: ReturnType<typeof useComposerOverflowProfiles>;
  panelSectionRef: MutableRefObject<HTMLElement | null>;
  setMode: Dispatch<SetStateAction<ComposerMode>>;
  setSelectedArticleIds: Dispatch<SetStateAction<string[]>>;
  setViewArticleId: Dispatch<SetStateAction<string>>;
  setArticleMappings: Dispatch<SetStateAction<ComposerArticleMappings>>;
}) {
  const {
    overflowHandoff,
    overflowProfiles,
    panelSectionRef,
    setMode,
    setSelectedArticleIds,
    setViewArticleId,
    setArticleMappings,
  } = params;
  const lastHandledHandoffIdRef = useRef<number>(0);

  useEffect(() => {
    if (!overflowHandoff || overflowHandoff.requestId === lastHandledHandoffIdRef.current) return;
    lastHandledHandoffIdRef.current = overflowHandoff.requestId;
    setMode('single');
    setSelectedArticleIds([overflowHandoff.articleId]);
    setViewArticleId(overflowHandoff.articleId);
    setArticleMappings((previous) => applyOverflowHandoffToMappings(previous, overflowHandoff));
    overflowProfiles.setSelectedProducerOption(
      resolvePreferredOverflowProfileId(overflowHandoff, overflowProfiles.availableProfiles)
    );
    overflowProfiles.setBindingProfileError(null);
    panelSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [
    overflowHandoff,
    overflowProfiles,
    panelSectionRef,
    setMode,
    setSelectedArticleIds,
    setViewArticleId,
    setArticleMappings,
  ]);
}

export function useComposerOverflowDraft(
  params: UseComposerOverflowDraftParams
): ComposerOverflowDraftState {
  const {
    plan,
    mode,
    articleReadiness,
    articleMappings,
    styles,
    textFrames,
    onBindCompositionProfile,
    overflowHandoff,
    setMode,
    setSelectedArticleIds,
    setViewArticleId,
    setArticleMappings,
  } = params;

  const overflowProfiles = useComposerOverflowProfiles(
    plan.compositionProfileRef?.profileId,
    onBindCompositionProfile
  );
  const panelSectionRef = useRef<HTMLElement | null>(null);

  const overflowPreflight = useMemo(
    () =>
      evaluateOverflowPreflight({
        producer: overflowProfiles.selectedProducer,
        selectedProfile: overflowProfiles.selectedProfile,
        plan,
        mode,
        articleReadiness: articleReadiness.map((item) => ({
          ...item,
          lossReportSummary: item.compiledEntry?.lossReport.summary ?? null,
        })),
        articleMappings,
        styles,
        textFrames,
      }),
    [
      overflowProfiles.selectedProducer,
      overflowProfiles.selectedProfile,
      plan,
      mode,
      articleReadiness,
      articleMappings,
      styles,
      textFrames,
    ]
  );

  useOverflowHandoffSync({
    overflowHandoff,
    overflowProfiles,
    panelSectionRef,
    setMode,
    setSelectedArticleIds,
    setViewArticleId,
    setArticleMappings,
  });

  const overflowProfileReady =
    overflowProfiles.selectedProducer === 'existing-story-v1' ||
    Boolean(overflowProfiles.selectedProfile && overflowPreflight.eligible);

  return {
    overflowProfiles,
    overflowPreflight,
    panelSectionRef,
    overflowProfileReady,
  };
}
