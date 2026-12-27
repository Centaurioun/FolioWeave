import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type CompiledManuscriptResponse,
  type CompositionProfileCatalogItem,
} from '../lib/api.ts';
import type {
  CompositionProfileRef,
  IdmlInspectionReport,
  IdmlStoryRecord,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { ComposerArticleMappings } from './composerModel.ts';
import {
  type ComposerProducer,
  evaluateOverflowSafeEligibility,
  isSameCompositionProfileRef,
} from './overflowComposerModel.ts';

export interface OverflowComposerHandoff {
  articleId: string;
  storyId: string;
  nonce: number;
}

export function useOverflowSafeComposerState(input: {
  projectId: string;
  plan: VersionedIssuePlan;
  mode: 'single' | 'issue';
  selectedArticles: StructuredArticle[];
  articleMappings: ComposerArticleMappings;
  storiesById: ReadonlyMap<string, IdmlStoryRecord>;
  textFrames?: ReadonlyArray<IdmlInspectionReport['textFrames'][number]>;
  compiledReportsByKey: Record<string, CompiledManuscriptResponse>;
  plannedArticleIds: ReadonlySet<string>;
  activeEditableStoryIds: ReadonlySet<string>;
  overflowHandoff?: OverflowComposerHandoff | null;
  onBindCompositionProfile?: (
    planId: string,
    expectedVersion: number,
    profileRef: CompositionProfileRef | null,
  ) => Promise<VersionedIssuePlan | void>;
  onApplyHandoffSelection: (articleId: string, storyId: string | null) => void;
}) {
  const {
    projectId,
    plan,
    mode,
    selectedArticles,
    articleMappings,
    storiesById,
    textFrames,
    compiledReportsByKey,
    plannedArticleIds,
    activeEditableStoryIds,
    overflowHandoff,
    onBindCompositionProfile,
    onApplyHandoffSelection,
  } = input;

  const [producer, setProducer] = useState<ComposerProducer>('existing-story-v1');
  const [profileCatalog, setProfileCatalog] = useState<CompositionProfileCatalogItem[]>([]);
  const [profileCatalogLoading, setProfileCatalogLoading] = useState(false);
  const [profileCatalogError, setProfileCatalogError] = useState<string | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    () => plan.compositionProfileRef?.profileId ?? ''
  );
  const [bindingProfile, setBindingProfile] = useState(false);
  const [bindingProfileError, setBindingProfileError] = useState<string | null>(null);
  const lastHandledHandoffNonceRef = useRef<number>(0);

  // Fetch immutable server-owned overflow presets once on mount / plan profile change.
  useEffect(() => {
    const controller = new AbortController();
    setProfileCatalogLoading(true);
    setProfileCatalogError(null);
    void api
      .listCompositionProfiles(controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setProfileCatalog(response.profiles);
        setSelectedProfileId((current) => {
          if (current && response.profiles.some((entry) => entry.profileRef.profileId === current)) {
            return current;
          }
          const planProfileId = plan.compositionProfileRef?.profileId;
          if (planProfileId && response.profiles.some((entry) => entry.profileRef.profileId === planProfileId)) {
            return planProfileId;
          }
          const preferred =
            response.profiles.find((entry) => !entry.isLegacyDefault && entry.geometry.columnGutterPt > 0) ??
            response.profiles[0];
          return preferred?.profileRef.profileId ?? '';
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setProfileCatalogError(
          error instanceof Error ? error.message : 'Sunucu tipografi ön ayarları alınamadı.'
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setProfileCatalogLoading(false);
        }
      });
    return () => controller.abort();
  }, [plan.compositionProfileRef?.profileId]);

  // Apply StoryFlowReviewPanel handoff into single-article overflow-safe mode.
  useEffect(() => {
    if (!overflowHandoff || overflowHandoff.nonce === lastHandledHandoffNonceRef.current) return;
    lastHandledHandoffNonceRef.current = overflowHandoff.nonce;
    setProducer('overflow-safe-v1');
    setBindingProfileError(null);
    const articleId = plannedArticleIds.has(overflowHandoff.articleId) ? overflowHandoff.articleId : '';
    const storyId = articleId && activeEditableStoryIds.has(overflowHandoff.storyId) ? overflowHandoff.storyId : null;
    onApplyHandoffSelection(articleId, storyId);
  }, [overflowHandoff, plannedArticleIds, activeEditableStoryIds, onApplyHandoffSelection]);

  const selectedProfileEntry = useMemo(
    () =>
      profileCatalog.find((entry) => entry.profileRef.profileId === selectedProfileId) ??
      profileCatalog[0] ??
      null,
    [profileCatalog, selectedProfileId]
  );
  const selectedProfileRef = selectedProfileEntry?.profileRef ?? null;
  const isProfileBoundToPlan = useMemo(
    () => isSameCompositionProfileRef(plan.compositionProfileRef, selectedProfileRef),
    [plan.compositionProfileRef, selectedProfileRef]
  );

  const primarySingleArticle = selectedArticles.length === 1 ? selectedArticles[0] : null;
  const primarySingleTargetStoryId = primarySingleArticle
    ? articleMappings[primarySingleArticle.articleId]?.targetStoryId ?? ''
    : '';
  const primarySingleTargetStory = primarySingleTargetStoryId
    ? storiesById.get(primarySingleTargetStoryId) ?? null
    : null;
  const primarySingleCompiledEntry = primarySingleArticle
    ? compiledReportsByKey[
        `${projectId}:${primarySingleArticle.articleId}:${primarySingleArticle.sourceSha256}`
      ] ?? null
    : null;

  const overflowEligibility = useMemo(
    () =>
      evaluateOverflowSafeEligibility({
        mode,
        selectedArticles,
        targetStory: primarySingleTargetStory,
        textFrames,
        lossReport: primarySingleCompiledEntry?.lossReport ?? null,
      }),
    [mode, selectedArticles, primarySingleTargetStory, textFrames, primarySingleCompiledEntry]
  );

  const overflowProducerReady =
    producer !== 'overflow-safe-v1' ||
    (overflowEligibility.eligible && Boolean(selectedProfileRef) && isProfileBoundToPlan);

  const handleBindSelectedProfile = async () => {
    if (!onBindCompositionProfile || !selectedProfileRef || !overflowEligibility.eligible || bindingProfile) {
      return;
    }
    setBindingProfile(true);
    setBindingProfileError(null);
    try {
      await onBindCompositionProfile(plan.planId, plan.version, selectedProfileRef);
    } catch (error) {
      setBindingProfileError(
        error instanceof Error ? error.message : 'Tipografi profili sayı planına bağlanamadı.'
      );
    } finally {
      setBindingProfile(false);
    }
  };

  return {
    producer,
    setProducer,
    profileCatalog,
    profileCatalogLoading,
    profileCatalogError,
    selectedProfileEntry,
    selectedProfileRef,
    setSelectedProfileId,
    isProfileBoundToPlan,
    bindingProfile,
    bindingProfileError,
    setBindingProfileError,
    overflowEligibility,
    overflowProducerReady,
    handleBindSelectedProfile,
  };
}
