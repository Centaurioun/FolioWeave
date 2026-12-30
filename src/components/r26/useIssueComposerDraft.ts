import { useEffect, useMemo, useState } from 'react';
import { api, type CompiledManuscriptResponse } from '../../lib/api.ts';
import { useComposerProfileState } from '../ComposerProfileSelectorCard.tsx';
import {
  type CompiledManuscriptCompositionContract,
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  type BlockDirectEmphasisKey,
  buildProposalInputsKey,
  clearArticleCharacterStyleOverride,
  clearArticleDirectEmphasisOverride,
  COMPOSER_BLOCKS_PER_PAGE,
  type ComposerArticleMappings,
  computeOtherArticleStoryIds,
  createEmptyIssueEmphasisPalette,
  evaluateArticleReadiness,
  filterArticleBlocks,
  getActiveEditableStories,
  type IssueEmphasisPaletteState,
  seedArticleMappings,
  setArticleCharacterStyleOverride,
  setArticleDirectEmphasisOverride,
  summarizeArticleRoles,
  summarizeArticleStyleGroups,
  summarizeIssueEmphasisRequirements,
} from '../composerModel.ts';
import {
  type ArticleReadinessWithCompiled,
  type ComposerDeliveryStatus,
  type ComposerMode,
  type InspectedSourceBlockState,
} from './composerTypes.ts';
import {
  applyArticleStoryUpdate,
  applyRoleStyleUpdate,
  getInitialSelectedArticleIds,
  incrementExpandedArticleLimit,
  needsArticleMappingReseed,
  toggleExpandedArticleLimit,
} from './draftStateHelpers.ts';
import { useProposalConfirmation } from './useProposalConfirmation.ts';

export interface UseIssueComposerDraftParams {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  onPlanUpdated?: (plan: VersionedIssuePlan) => void;
  preferredProfileId?: string | null;
  handoffArticleId?: string | null;
  handoffNonce?: number;
  status: ComposerDeliveryStatus;
  disabled: boolean;
}

export function useIssueComposerDraft(params: UseIssueComposerDraftParams) {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    articles,
    activeStories,
    styles,
    confirmed,
    onConfirmationChange,
    onCompose,
    onPlanUpdated,
    preferredProfileId,
    handoffArticleId,
    handoffNonce = 0,
    status,
    disabled,
  } = params;

  const activeEditableStories = useMemo(() => getActiveEditableStories(activeStories), [activeStories]);
  const activeEditableStoryIds = useMemo(
    () => new Set(activeEditableStories.map((story) => story.storyId)),
    [activeEditableStories]
  );

  const plannedArticleIds = useMemo(
    () => new Set(plan.articles.map((item) => item.articleId)),
    [plan.articles]
  );
  const planByArticleId = useMemo(
    () => new Map(plan.articles.map((item) => [item.articleId, item])),
    [plan.articles]
  );
  const articlesById = useMemo(
    () => new Map(articles.map((article) => [article.articleId, article])),
    [articles]
  );
  const storiesById = useMemo(
    () => new Map(activeStories.map((story) => [story.storyId, story])),
    [activeStories]
  );
  const stylesById = useMemo(
    () => new Map(styles.map((style) => [style.styleId, style])),
    [styles]
  );
  const paragraphStyles = useMemo(
    () => styles.filter((style) => style.kind === 'paragraph'),
    [styles]
  );
  const characterStyles = useMemo(
    () => styles.filter((style) => style.kind === 'character'),
    [styles]
  );
  const plannedNonSampleArticles = useMemo(
    () => articles.filter((article) => !article.isSampleData && plannedArticleIds.has(article.articleId)),
    [articles, plannedArticleIds]
  );

  const [mode, setMode] = useState<ComposerMode>('issue');
  const profileState = useComposerProfileState({ projectId, plan, sourceIdmlFileId, onPlanUpdated });
  const { selectedProfileId, setSelectedProfileId, isOverflowDnaV3, isOverflowV1, activeProfileRef } = profileState;
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(() =>
    getInitialSelectedArticleIds(articles, plan)
  );
  const [viewArticleId, setViewArticleId] = useState<string>(() => selectedArticleIds[0] ?? '');
  const [articleMappings, setArticleMappings] = useState<ComposerArticleMappings>(() =>
    seedArticleMappings({
      selectedArticleIds,
      plan,
      sourceIdmlFileId,
      activeEditableStoryIds,
    })
  );
  const [issueEmphasisPalette, setIssueEmphasisPalette] = useState<IssueEmphasisPaletteState>(() =>
    createEmptyIssueEmphasisPalette()
  );

  // Column 1 block inspection filters & pagination
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [visibleBlockCount, setVisibleBlockCount] = useState(COMPOSER_BLOCKS_PER_PAGE);
  const [inspectedSourceBlock, setInspectedSourceBlock] = useState<InspectedSourceBlockState | null>(null);

  // Column 3 collapsible per-article block inspector pagination
  const [expandedArticleBlocks, setExpandedArticleBlocks] = useState<Record<string, number>>({});

  // Compiled manuscript & loss accounting reports cache
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<Record<string, CompiledManuscriptResponse>>({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});

  // Keep selectedArticleIds constrained to non-sample planned articles when plan or articles update.
  useEffect(() => {
    const allowed = new Set(plannedNonSampleArticles.map((article) => article.articleId));
    setSelectedArticleIds((previous) => {
      const filtered = previous.filter((articleId) => allowed.has(articleId));
      return filtered.length === previous.length ? previous : filtered;
    });
  }, [plannedNonSampleArticles]);

  // Seed newly selected articles or prune stories that are no longer active/editable.
  useEffect(() => {
    setArticleMappings((previous) => {
      if (!needsArticleMappingReseed(selectedArticleIds, previous, activeEditableStoryIds)) {
        return previous;
      }
      return seedArticleMappings({
        selectedArticleIds,
        plan,
        sourceIdmlFileId,
        activeEditableStoryIds,
        existingMappings: previous,
      });
    });
  }, [selectedArticleIds, plan, sourceIdmlFileId, activeEditableStoryIds]);

  const sourceIdml = useMemo(
    () => idmlSources.find((file) => file.fileId === sourceIdmlFileId),
    [idmlSources, sourceIdmlFileId]
  );

  const selectedArticles = useMemo(
    () =>
      selectedArticleIds
        .map((id) => articlesById.get(id))
        .filter((article): article is StructuredArticle => Boolean(article)),
    [selectedArticleIds, articlesById]
  );

  const selectedArticleKeys = useMemo(
    () =>
      selectedArticles
        .map((article) => `${projectId}:${article.articleId}:${article.sourceSha256}`)
        .join('|'),
    [projectId, selectedArticles]
  );

  useEffect(() => {
    let cancelled = false;
    const missing = selectedArticles.filter(
      (article) => !compiledReportsByKey[`${projectId}:${article.articleId}:${article.sourceSha256}`]
    );
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (article) => {
        const cacheKey = `${projectId}:${article.articleId}:${article.sourceSha256}`;
        try {
          const compiled = await api.getCompiledManuscript(projectId, article.articleId);
          return { cacheKey, compiled, error: null as string | null };
        } catch (err) {
          return {
            cacheKey,
            compiled: null as CompiledManuscriptResponse | null,
            error: err instanceof Error ? err.message : 'Kayıp muhasebesi raporu alınamadı.',
          };
        }
      })
    ).then((results) => {
      if (cancelled) return;
      setCompiledReportsByKey((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const item of results) {
          if (item.compiled) {
            next[item.cacheKey] = item.compiled;
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      setCompiledErrorsByKey((previous) => {
        const next = { ...previous };
        for (const item of results) {
          if (item.compiled) {
            delete next[item.cacheKey];
          } else if (item.error) {
            next[item.cacheKey] = item.error;
          }
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedArticleKeys]);

  const currentArticle = useMemo(
    () => selectedArticles.find((article) => article.articleId === viewArticleId) ?? selectedArticles[0],
    [selectedArticles, viewArticleId]
  );

  const sortedBlocksByArticleId = useMemo(() => {
    const map = new Map<string, ContentSegment[]>();
    for (const article of selectedArticles) {
      map.set(
        article.articleId,
        [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex)
      );
    }
    return map;
  }, [selectedArticles]);

  // Apply StoryFlowReviewPanel handoff when triggered by editor.
  useEffect(() => {
    if (!handoffNonce) return;
    if (preferredProfileId) {
      setSelectedProfileId(preferredProfileId);
    }
    if (handoffArticleId && plannedNonSampleArticles.some((article) => article.articleId === handoffArticleId)) {
      setSelectedArticleIds((previous) =>
        previous.includes(handoffArticleId) ? previous : [handoffArticleId, ...previous]
      );
      setViewArticleId(handoffArticleId);
    }
  }, [handoffNonce, preferredProfileId, handoffArticleId, plannedNonSampleArticles, setSelectedProfileId]);

  useEffect(() => {
    if (isOverflowV1 && mode !== 'single') {
      setMode('single');
      setSelectedArticleIds((ids) => ids.slice(0, 1));
    }
  }, [isOverflowV1, mode]);

  const roleSummariesByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleRoles>>();
    for (const article of selectedArticles) {
      const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
      map.set(article.articleId, summarizeArticleRoles(blocks, { allowStructuredTablesAndEndnotes: isOverflowDnaV3 }));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId, isOverflowDnaV3]);

  const styleGroupsByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleStyleGroups>>();
    for (const article of selectedArticles) {
      const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
      map.set(article.articleId, summarizeArticleStyleGroups(blocks, { allowStructuredTablesAndEndnotes: isOverflowDnaV3 }));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId, isOverflowDnaV3]);

  const currentBlocks = useMemo(
    () => (currentArticle ? sortedBlocksByArticleId.get(currentArticle.articleId) ?? [] : []),
    [currentArticle, sortedBlocksByArticleId]
  );

  const currentRoleSummaries = useMemo(
    () => (currentArticle ? roleSummariesByArticleId.get(currentArticle.articleId) ?? [] : []),
    [currentArticle, roleSummariesByArticleId]
  );

  const currentStyleGroups = useMemo(
    () => (currentArticle ? styleGroupsByArticleId.get(currentArticle.articleId) ?? [] : []),
    [currentArticle, styleGroupsByArticleId]
  );

  const currentBlockedCount = useMemo(
    () => currentRoleSummaries.reduce((sum, item) => sum + item.blockedCount, 0),
    [currentRoleSummaries]
  );

  const filteredCurrentBlocks = useMemo(
    () =>
      filterArticleBlocks(currentBlocks, {
        searchQuery: blockSearch,
        roleFilter,
        blockedOnly,
        allowStructuredTablesAndEndnotes: isOverflowDnaV3,
      }),
    [currentBlocks, blockSearch, roleFilter, blockedOnly, isOverflowDnaV3]
  );

  const visibleCurrentBlocks = useMemo(
    () => filteredCurrentBlocks.slice(0, visibleBlockCount),
    [filteredCurrentBlocks, visibleBlockCount]
  );

  const inspectedBlock =
    inspectedSourceBlock?.projectId === projectId &&
    inspectedSourceBlock.sourceIdmlFileId === sourceIdmlFileId &&
    inspectedSourceBlock.articleId === currentArticle?.articleId &&
    inspectedSourceBlock.blockSearch === blockSearch &&
    inspectedSourceBlock.roleFilter === roleFilter &&
    inspectedSourceBlock.blockedOnly === blockedOnly
      ? filteredCurrentBlocks.find((block) => block.sourceBlockId === inspectedSourceBlock.sourceBlockId) ?? null
      : null;

  const openBlockForInspection = (sourceBlockId: string) => {
    setInspectedSourceBlock({
      projectId,
      sourceIdmlFileId,
      articleId: currentArticle!.articleId,
      sourceBlockId,
      blockSearch,
      roleFilter,
      blockedOnly,
    });
  };

  const closeBlockInspection = () => setInspectedSourceBlock(null);
  const loadMoreVisibleBlocks = () => setVisibleBlockCount((count) => count + COMPOSER_BLOCKS_PER_PAGE);

  // Reset pagination when switching active article or changing Column 1 filters.
  useEffect(() => {
    setVisibleBlockCount(COMPOSER_BLOCKS_PER_PAGE);
  }, [currentArticle?.articleId, blockSearch, roleFilter, blockedOnly]);

  // Reset roleFilter if the active article does not contain the currently selected role.
  useEffect(() => {
    if (roleFilter !== 'all' && !currentRoleSummaries.some((summary) => summary.role === roleFilter)) {
      setRoleFilter('all');
    }
  }, [currentRoleSummaries, roleFilter]);

  const otherArticleStoryIds = useMemo(
    () => computeOtherArticleStoryIds(selectedArticleIds, currentArticle?.articleId, articleMappings),
    [selectedArticleIds, currentArticle?.articleId, articleMappings]
  );

  const availableStoriesForCurrentArticle = useMemo(
    () => activeEditableStories.filter((story) => !otherArticleStoryIds.has(story.storyId)),
    [activeEditableStories, otherArticleStoryIds]
  );

  const compiledContractsByArticleId = useMemo(() => {
    const map = new Map<string, CompiledManuscriptCompositionContract | null>();
    for (const article of selectedArticles) {
      const cacheKey = `${projectId}:${article.articleId}:${article.sourceSha256}`;
      map.set(article.articleId, compiledReportsByKey[cacheKey]?.contract ?? null);
    }
    return map;
  }, [selectedArticles, projectId, compiledReportsByKey]);

  const issueEmphasisRequirements = useMemo(
    () =>
      summarizeIssueEmphasisRequirements({
        selectedArticles,
        sortedBlocksByArticleId,
        styleGroupsByArticleId,
        compiledContractsByArticleId,
      }),
    [selectedArticles, sortedBlocksByArticleId, styleGroupsByArticleId, compiledContractsByArticleId]
  );

  const articleReadiness: ArticleReadinessWithCompiled[] = useMemo(
    () =>
      evaluateArticleReadiness({
        selectedArticles,
        sortedBlocksByArticleId,
        roleSummariesByArticleId,
        styleGroupsByArticleId,
        compiledContractsByArticleId,
        issueEmphasisPalette,
        articleMappings,
        activeEditableStoryIds,
        allowStructuredTablesAndEndnotes: isOverflowDnaV3,
      }).map((item) => {
        const cacheKey = `${projectId}:${item.article.articleId}:${item.article.sourceSha256}`;
        const compiledEntry = compiledReportsByKey[cacheKey] ?? null;
        const compiledError = compiledErrorsByKey[cacheKey] ?? null;
        const lossReportUnsupported = compiledEntry?.lossReport.overallDisposition === 'unsupported';
        return {
          ...item,
          compiledEntry,
          compiledError,
          lossReportUnsupported,
          ready: item.ready && !lossReportUnsupported && Boolean(compiledEntry),
        };
      }),
    [
      selectedArticles,
      sortedBlocksByArticleId,
      roleSummariesByArticleId,
      styleGroupsByArticleId,
      compiledContractsByArticleId,
      issueEmphasisPalette,
      articleMappings,
      activeEditableStoryIds,
      projectId,
      compiledReportsByKey,
      compiledErrorsByKey,
      isOverflowDnaV3,
    ]
  );

  const totalSelectedBlocks = useMemo(
    () => articleReadiness.reduce((sum, item) => sum + item.blocks.length, 0),
    [articleReadiness]
  );

  const readyArticleCount = useMemo(
    () => articleReadiness.filter((item) => item.ready).length,
    [articleReadiness]
  );

  const allTargetsDistinct = useMemo(
    () => new Set(articleReadiness.map((item) => item.targetStoryId).filter(Boolean)).size === articleReadiness.length,
    [articleReadiness]
  );

  const modeCountValid = mode === 'single' ? selectedArticles.length === 1 : selectedArticles.length >= 2;
  const allLossReportsLoaded =
    articleReadiness.length > 0 && articleReadiness.every((item) => Boolean(item.compiledEntry));
  const allReady =
    articleReadiness.length > 0 &&
    readyArticleCount === articleReadiness.length &&
    allTargetsDistinct &&
    allLossReportsLoaded;
  const busy = status === 'loading';

  const proposalInputsKey = useMemo(
    () =>
      buildProposalInputsKey({
        mode,
        selectedProfileId,
        activeProfileSha: activeProfileRef?.profileContentSha256 ?? null,
        selectedArticleIds,
        sourceIdmlFileId,
        sourceHash: sourceIdml?.sha256,
        projectId,
        planId: plan.planId,
        planVersion: plan.version,
        articles: articleReadiness.map(
          ({ article, compiledEntry, blocks, styleGroups, targetStoryId, resolvedEmphasis }) => ({
            article,
            lossReportDigest: compiledEntry?.lossReportDigest ?? null,
            blocks,
            styleGroups,
            targetStoryId,
            resolvedEmphasis,
          })
        ),
        articleMappings,
      }),
    [
      mode,
      selectedProfileId,
      activeProfileRef?.profileContentSha256,
      selectedArticleIds,
      sourceIdmlFileId,
      sourceIdml?.sha256,
      projectId,
      plan.planId,
      plan.version,
      articleReadiness,
      articleMappings,
    ]
  );

  const confirmation = useProposalConfirmation({
    projectId,
    plan,
    sourceIdml,
    mode,
    articleReadiness,
    articleMappings,
    issueEmphasisPalette,
    compiledContractsByArticleId,
    proposalInputsKey,
    ensurePlanBoundForSigning: profileState.ensurePlanBoundForSigning,
    requestProfileOptions: profileState.requestProfileOptions,
    modeCountValid,
    allReady,
    confirmed,
    onConfirmationChange,
    onCompose,
    busy,
    disabled,
  });

  const selectMode = (nextMode: ComposerMode) => {
    setMode(nextMode);
    if (nextMode === 'single') {
      setSelectedArticleIds((ids) => ids.slice(0, 1));
    }
  };

  const updateArticleStory = (articleId: string, targetStoryId: string) => {
    setArticleMappings((previous) =>
      applyArticleStoryUpdate(previous, articleId, targetStoryId, planByArticleId)
    );
  };

  const updateIssueDirectEmphasis = (key: BlockDirectEmphasisKey, value: string) => {
    setIssueEmphasisPalette((previous) => ({
      ...previous,
      direct: { ...previous.direct, [key]: value || null },
    }));
  };

  const updateIssueCharacterStyleEmphasis = (styleName: string, value: string) => {
    setIssueEmphasisPalette((previous) => ({
      ...previous,
      characterStyles: { ...previous.characterStyles, [styleName]: value || null },
    }));
  };

  const toggleArticleDirectEmphasisOverride = (
    articleId: string,
    key: BlockDirectEmphasisKey,
    enabled: boolean
  ) => {
    setArticleMappings((previous) =>
      enabled
        ? setArticleDirectEmphasisOverride(previous, articleId, key, issueEmphasisPalette.direct[key] ?? null)
        : clearArticleDirectEmphasisOverride(previous, articleId, key)
    );
  };

  const updateArticleDirectEmphasisOverride = (
    articleId: string,
    key: BlockDirectEmphasisKey,
    value: string
  ) => {
    setArticleMappings((previous) =>
      setArticleDirectEmphasisOverride(previous, articleId, key, value || null)
    );
  };

  const toggleArticleCharacterStyleOverride = (
    articleId: string,
    styleName: string,
    enabled: boolean
  ) => {
    setArticleMappings((previous) =>
      enabled
        ? setArticleCharacterStyleOverride(
            previous,
            articleId,
            styleName,
            issueEmphasisPalette.characterStyles[styleName] ?? null
          )
        : clearArticleCharacterStyleOverride(previous, articleId, styleName)
    );
  };

  const updateArticleCharacterStyleOverride = (
    articleId: string,
    styleName: string,
    value: string
  ) => {
    setArticleMappings((previous) =>
      setArticleCharacterStyleOverride(previous, articleId, styleName, value || null)
    );
  };

  const updateRoleStyle = (
    articleId: string,
    role: string,
    field: 'paragraphStyleId' | 'characterStyleId',
    value: string
  ) => {
    setArticleMappings((previous) => applyRoleStyleUpdate(previous, articleId, role, field, value));
  };

  const toggleArticle = (articleId: string, checked: boolean) => {
    const next = checked
      ? selectedArticleIds.includes(articleId)
        ? selectedArticleIds
        : [...selectedArticleIds, articleId]
      : selectedArticleIds.filter((id) => id !== articleId);
    setSelectedArticleIds(next);
    if (!next.includes(viewArticleId)) {
      setViewArticleId(next[0] ?? '');
    }
  };

  const toggleExpandedArticleBlocks = (articleId: string) => {
    setExpandedArticleBlocks((previous) => toggleExpandedArticleLimit(previous, articleId));
  };

  const loadMoreExpandedArticleBlocks = (articleId: string) => {
    setExpandedArticleBlocks((previous) => incrementExpandedArticleLimit(previous, articleId));
  };

  const currentArticleMapping = currentArticle ? articleMappings[currentArticle.articleId] : undefined;
  const currentArticleReadiness = useMemo(
    () =>
      currentArticle
        ? articleReadiness.find((item) => item.article.articleId === currentArticle.articleId)
        : undefined,
    [articleReadiness, currentArticle]
  );
  const currentArticleEmphasisRequirements = currentArticle
    ? issueEmphasisRequirements.byArticleId.get(currentArticle.articleId)
    : undefined;
  const hasIssueEmphasisRequirements =
    issueEmphasisRequirements.directEmphasisKeys.length > 0 ||
    issueEmphasisRequirements.characterStyles.length > 0;
  const currentTargetStoryId =
    currentArticleMapping?.targetStoryId && activeEditableStoryIds.has(currentArticleMapping.targetStoryId)
      ? currentArticleMapping.targetStoryId
      : '';

  return {
    activeEditableStories,
    planByArticleId,
    storiesById,
    stylesById,
    paragraphStyles,
    characterStyles,
    plannedNonSampleArticles,
    mode,
    selectedArticleIds,
    articleMappings,
    issueEmphasisPalette,
    blockSearch,
    setBlockSearch,
    roleFilter,
    setRoleFilter,
    blockedOnly,
    setBlockedOnly,
    expandedArticleBlocks,
    proposalDigest: confirmation.proposalDigest,
    digestPending: confirmation.digestPending,
    sourceIdml,
    selectedArticles,
    currentArticle,
    setViewArticleId,
    currentBlocks,
    currentRoleSummaries,
    currentStyleGroups,
    currentBlockedCount,
    filteredCurrentBlocks,
    visibleCurrentBlocks,
    inspectedBlock,
    openBlockForInspection,
    closeBlockInspection,
    loadMoreVisibleBlocks,
    availableStoriesForCurrentArticle,
    issueEmphasisRequirements,
    articleReadiness,
    totalSelectedBlocks,
    readyArticleCount,
    allTargetsDistinct,
    modeCountValid,
    allReady,
    busy,
    canCompose: confirmation.canCompose,
    selectMode,
    updateArticleStory,
    updateIssueDirectEmphasis,
    updateIssueCharacterStyleEmphasis,
    toggleArticleDirectEmphasisOverride,
    updateArticleDirectEmphasisOverride,
    toggleArticleCharacterStyleOverride,
    updateArticleCharacterStyleOverride,
    updateRoleStyle,
    toggleArticle,
    toggleExpandedArticleBlocks,
    loadMoreExpandedArticleBlocks,
    handleConfirm: confirmation.handleConfirm,
    buildProposal: confirmation.buildProposal,
    currentArticleMapping,
    currentArticleReadiness,
    currentArticleEmphasisRequirements,
    hasIssueEmphasisRequirements,
    currentTargetStoryId,
    profileState,
    isOverflowDnaV3,
  };
}
