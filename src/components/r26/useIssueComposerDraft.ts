import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { api, type CompiledManuscriptResponse } from '../../lib/api.ts';
import {
  type CompiledManuscriptCompositionContract,
  type CompositionProfileRef,
  type ContentSegment,
  type IdmlInspectionReport,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type IssuePlanArticleItem,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  type ArticleRoleSummary,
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
import {
  type OverflowComposerHandoff,
  useOverflowSafeComposerState,
} from '../useOverflowSafeComposerState.ts';

export interface UseIssueComposerDraftParams {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  textFrames?: ReadonlyArray<IdmlInspectionReport['textFrames'][number]>;
  styles: IdmlStyleRecord[];
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  onBindCompositionProfile?: (
    planId: string,
    expectedVersion: number,
    profileRef: CompositionProfileRef | null,
  ) => Promise<VersionedIssuePlan | void>;
  overflowHandoff?: OverflowComposerHandoff | null;
  status: ComposerDeliveryStatus;
  disabled: boolean;
}

type CompiledFetchOutcome = {
  cacheKey: string;
  compiled: CompiledManuscriptResponse | null;
  error: string | null;
};

function compiledCacheKey(projectId: string, article: StructuredArticle): string {
  return `${projectId}:${article.articleId}:${article.sourceSha256}`;
}

async function fetchCompiledArticleReport(
  projectId: string,
  article: StructuredArticle
): Promise<CompiledFetchOutcome> {
  const cacheKey = compiledCacheKey(projectId, article);
  try {
    const compiled = await api.getCompiledManuscript(projectId, article.articleId);
    return { cacheKey, compiled, error: null };
  } catch (err) {
    return {
      cacheKey,
      compiled: null,
      error: err instanceof Error ? err.message : 'Kayıp muhasebesi raporu alınamadı.',
    };
  }
}

function mergeCompiledReports(
  previous: Record<string, CompiledManuscriptResponse>,
  results: readonly CompiledFetchOutcome[]
): Record<string, CompiledManuscriptResponse> {
  let changed = false;
  const next = { ...previous };
  for (const item of results) {
    if (item.compiled) {
      next[item.cacheKey] = item.compiled;
      changed = true;
    }
  }
  return changed ? next : previous;
}

function mergeCompiledErrors(
  previous: Record<string, string>,
  results: readonly CompiledFetchOutcome[]
): Record<string, string> {
  const next = { ...previous };
  for (const item of results) {
    if (item.compiled) delete next[item.cacheKey];
    else if (item.error) next[item.cacheKey] = item.error;
  }
  return next;
}

function useCompiledManuscriptCache(projectId: string, selectedArticles: StructuredArticle[]) {
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<
    Record<string, CompiledManuscriptResponse>
  >({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});

  const selectedArticleKeys = useMemo(
    () => selectedArticles.map((article) => compiledCacheKey(projectId, article)).join('|'),
    [projectId, selectedArticles]
  );

  useEffect(() => {
    let cancelled = false;
    const missing = selectedArticles.filter(
      (article) => !compiledReportsByKey[compiledCacheKey(projectId, article)]
    );
    if (missing.length === 0) return;
    void Promise.all(missing.map((article) => fetchCompiledArticleReport(projectId, article))).then(
      (results) => {
        if (cancelled) return;
        setCompiledReportsByKey((previous) => mergeCompiledReports(previous, results));
        setCompiledErrorsByKey((previous) => mergeCompiledErrors(previous, results));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedArticleKeys]);

  return { compiledReportsByKey, compiledErrorsByKey };
}

function useComposerIndexes(params: Pick<
  UseIssueComposerDraftParams,
  'plan' | 'idmlSources' | 'sourceIdmlFileId' | 'articles' | 'activeStories' | 'styles'
>) {
  const { plan, idmlSources, sourceIdmlFileId, articles, activeStories, styles } = params;
  const activeEditableStories = useMemo(() => getActiveEditableStories(activeStories), [activeStories]);
  const activeEditableStoryIds = useMemo(
    () => new Set(activeEditableStories.map((story) => story.storyId)),
    [activeEditableStories]
  );
  const plannedArticleIds = useMemo(() => new Set(plan.articles.map((item) => item.articleId)), [plan.articles]);
  const planByArticleId = useMemo(
    () => new Map(plan.articles.map((item) => [item.articleId, item])),
    [plan.articles]
  );
  const articlesById = useMemo(() => new Map(articles.map((article) => [article.articleId, article])), [articles]);
  const storiesById = useMemo(() => new Map(activeStories.map((story) => [story.storyId, story])), [activeStories]);
  const stylesById = useMemo(() => new Map(styles.map((style) => [style.styleId, style])), [styles]);
  const paragraphStyles = useMemo(() => styles.filter((style) => style.kind === 'paragraph'), [styles]);
  const characterStyles = useMemo(() => styles.filter((style) => style.kind === 'character'), [styles]);
  const plannedNonSampleArticles = useMemo(
    () => articles.filter((article) => !article.isSampleData && plannedArticleIds.has(article.articleId)),
    [articles, plannedArticleIds]
  );
  const sourceIdml = useMemo(
    () => idmlSources.find((file) => file.fileId === sourceIdmlFileId),
    [idmlSources, sourceIdmlFileId]
  );
  return {
    activeEditableStories,
    activeEditableStoryIds,
    plannedArticleIds,
    planByArticleId,
    articlesById,
    storiesById,
    stylesById,
    paragraphStyles,
    characterStyles,
    plannedNonSampleArticles,
    sourceIdml,
  };
}

function useArticleBlockSummaries(selectedArticles: StructuredArticle[]) {
  const sortedBlocksByArticleId = useMemo(() => {
    const map = new Map<string, ContentSegment[]>();
    for (const article of selectedArticles) {
      map.set(article.articleId, [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex));
    }
    return map;
  }, [selectedArticles]);

  const roleSummariesByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleRoles>>();
    for (const article of selectedArticles) {
      map.set(article.articleId, summarizeArticleRoles(sortedBlocksByArticleId.get(article.articleId) ?? []));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId]);

  const styleGroupsByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleStyleGroups>>();
    for (const article of selectedArticles) {
      map.set(article.articleId, summarizeArticleStyleGroups(sortedBlocksByArticleId.get(article.articleId) ?? []));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId]);

  return { sortedBlocksByArticleId, roleSummariesByArticleId, styleGroupsByArticleId };
}

interface BlockInspectionContext {
  projectId: string;
  sourceIdmlFileId: string;
  articleId: string | undefined;
  blockSearch: string;
  roleFilter: string;
  blockedOnly: boolean;
}

function isMatchingInspectedBlock(
  inspected: InspectedSourceBlockState | null,
  ctx: BlockInspectionContext
): inspected is InspectedSourceBlockState {
  if (!inspected) return false;
  if (inspected.projectId !== ctx.projectId || inspected.sourceIdmlFileId !== ctx.sourceIdmlFileId) return false;
  if (inspected.articleId !== ctx.articleId) return false;
  return (
    inspected.blockSearch === ctx.blockSearch &&
    inspected.roleFilter === ctx.roleFilter &&
    inspected.blockedOnly === ctx.blockedOnly
  );
}

interface UseBlockInspectionParams {
  projectId: string;
  sourceIdmlFileId: string;
  currentArticle: StructuredArticle | undefined;
  currentBlocks: ContentSegment[];
  currentRoleSummaries: ArticleRoleSummary[];
}

function useComposerBlockInspection(params: UseBlockInspectionParams) {
  const { projectId, sourceIdmlFileId, currentArticle, currentBlocks, currentRoleSummaries } = params;
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [visibleBlockCount, setVisibleBlockCount] = useState(COMPOSER_BLOCKS_PER_PAGE);
  const [inspectedSourceBlock, setInspectedSourceBlock] = useState<InspectedSourceBlockState | null>(null);

  const filteredCurrentBlocks = useMemo(
    () => filterArticleBlocks(currentBlocks, { searchQuery: blockSearch, roleFilter, blockedOnly }),
    [currentBlocks, blockSearch, roleFilter, blockedOnly]
  );
  const visibleCurrentBlocks = useMemo(
    () => filteredCurrentBlocks.slice(0, visibleBlockCount),
    [filteredCurrentBlocks, visibleBlockCount]
  );
  const matchesInspected = isMatchingInspectedBlock(inspectedSourceBlock, {
    projectId,
    sourceIdmlFileId,
    articleId: currentArticle?.articleId,
    blockSearch,
    roleFilter,
    blockedOnly,
  });
  const inspectedBlock = matchesInspected
    ? filteredCurrentBlocks.find((block) => block.sourceBlockId === inspectedSourceBlock.sourceBlockId) ?? null
    : null;

  useEffect(() => {
    setVisibleBlockCount(COMPOSER_BLOCKS_PER_PAGE);
  }, [currentArticle?.articleId, blockSearch, roleFilter, blockedOnly]);

  useEffect(() => {
    if (roleFilter !== 'all' && !currentRoleSummaries.some((summary) => summary.role === roleFilter)) {
      setRoleFilter('all');
    }
  }, [currentRoleSummaries, roleFilter]);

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

  return {
    blockSearch,
    setBlockSearch,
    roleFilter,
    setRoleFilter,
    blockedOnly,
    setBlockedOnly,
    filteredCurrentBlocks,
    visibleCurrentBlocks,
    inspectedBlock,
    openBlockForInspection,
    closeBlockInspection: () => setInspectedSourceBlock(null),
    loadMoreVisibleBlocks: () => setVisibleBlockCount((count) => count + COMPOSER_BLOCKS_PER_PAGE),
  };
}

function attachCompiledReadiness(
  item: ReturnType<typeof evaluateArticleReadiness>[number],
  projectId: string,
  compiledReportsByKey: Record<string, CompiledManuscriptResponse>,
  compiledErrorsByKey: Record<string, string>
): ArticleReadinessWithCompiled {
  const cacheKey = compiledCacheKey(projectId, item.article);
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
}

function summarizeReadinessTotals(articleReadiness: readonly ArticleReadinessWithCompiled[]) {
  const totalSelectedBlocks = articleReadiness.reduce((sum, item) => sum + item.blocks.length, 0);
  const readyArticleCount = articleReadiness.filter((item) => item.ready).length;
  const distinctTargets = new Set(articleReadiness.map((item) => item.targetStoryId).filter(Boolean)).size;
  const allTargetsDistinct = distinctTargets === articleReadiness.length;
  const allLossReportsLoaded =
    articleReadiness.length > 0 && articleReadiness.every((item) => Boolean(item.compiledEntry));
  const allReady =
    articleReadiness.length > 0 &&
    readyArticleCount === articleReadiness.length &&
    allTargetsDistinct &&
    allLossReportsLoaded;
  return { totalSelectedBlocks, readyArticleCount, allTargetsDistinct, allReady };
}

interface UseArticleReadinessParams {
  projectId: string;
  selectedArticles: StructuredArticle[];
  sortedBlocksByArticleId: Map<string, ContentSegment[]>;
  roleSummariesByArticleId: Map<string, ReturnType<typeof summarizeArticleRoles>>;
  styleGroupsByArticleId: Map<string, ReturnType<typeof summarizeArticleStyleGroups>>;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  articleMappings: ComposerArticleMappings;
  activeEditableStoryIds: ReadonlySet<string>;
  compiledReportsByKey: Record<string, CompiledManuscriptResponse>;
  compiledErrorsByKey: Record<string, string>;
}

function useArticleReadinessState(params: UseArticleReadinessParams) {
  const compiledContractsByArticleId = useMemo(() => {
    const map = new Map<string, CompiledManuscriptCompositionContract | null>();
    for (const article of params.selectedArticles) {
      const entry = params.compiledReportsByKey[compiledCacheKey(params.projectId, article)];
      map.set(article.articleId, entry?.contract ?? null);
    }
    return map;
  }, [params.selectedArticles, params.projectId, params.compiledReportsByKey]);

  const issueEmphasisRequirements = useMemo(
    () =>
      summarizeIssueEmphasisRequirements({
        selectedArticles: params.selectedArticles,
        sortedBlocksByArticleId: params.sortedBlocksByArticleId,
        styleGroupsByArticleId: params.styleGroupsByArticleId,
        compiledContractsByArticleId,
      }),
    [
      params.selectedArticles,
      params.sortedBlocksByArticleId,
      params.styleGroupsByArticleId,
      compiledContractsByArticleId,
    ]
  );

  const articleReadiness = useMemo(
    () =>
      evaluateArticleReadiness({
        selectedArticles: params.selectedArticles,
        sortedBlocksByArticleId: params.sortedBlocksByArticleId,
        roleSummariesByArticleId: params.roleSummariesByArticleId,
        styleGroupsByArticleId: params.styleGroupsByArticleId,
        compiledContractsByArticleId,
        issueEmphasisPalette: params.issueEmphasisPalette,
        articleMappings: params.articleMappings,
        activeEditableStoryIds: params.activeEditableStoryIds,
      }).map((item) =>
        attachCompiledReadiness(item, params.projectId, params.compiledReportsByKey, params.compiledErrorsByKey)
      ),
    [params, compiledContractsByArticleId]
  );

  const totals = useMemo(() => summarizeReadinessTotals(articleReadiness), [articleReadiness]);
  return { compiledContractsByArticleId, issueEmphasisRequirements, articleReadiness, ...totals };
}

interface EmphasisMutationContext {
  issueEmphasisPalette: IssueEmphasisPaletteState;
  setArticleMappings: Dispatch<SetStateAction<ComposerArticleMappings>>;
  setIssueEmphasisPalette: Dispatch<SetStateAction<IssueEmphasisPaletteState>>;
}

function createDirectEmphasisHandlers(ctx: EmphasisMutationContext) {
  return {
    updateIssueDirectEmphasis: (key: BlockDirectEmphasisKey, value: string) => {
      ctx.setIssueEmphasisPalette((previous) => ({
        ...previous,
        direct: { ...previous.direct, [key]: value || null },
      }));
    },
    toggleArticleDirectEmphasisOverride: (articleId: string, key: BlockDirectEmphasisKey, enabled: boolean) => {
      ctx.setArticleMappings((previous) =>
        enabled
          ? setArticleDirectEmphasisOverride(previous, articleId, key, ctx.issueEmphasisPalette.direct[key] ?? null)
          : clearArticleDirectEmphasisOverride(previous, articleId, key)
      );
    },
    updateArticleDirectEmphasisOverride: (articleId: string, key: BlockDirectEmphasisKey, value: string) => {
      ctx.setArticleMappings((previous) =>
        setArticleDirectEmphasisOverride(previous, articleId, key, value || null)
      );
    },
  };
}

function createCharacterStyleEmphasisHandlers(ctx: EmphasisMutationContext) {
  return {
    updateIssueCharacterStyleEmphasis: (styleName: string, value: string) => {
      ctx.setIssueEmphasisPalette((previous) => ({
        ...previous,
        characterStyles: { ...previous.characterStyles, [styleName]: value || null },
      }));
    },
    toggleArticleCharacterStyleOverride: (articleId: string, styleName: string, enabled: boolean) => {
      ctx.setArticleMappings((previous) =>
        enabled
          ? setArticleCharacterStyleOverride(
              previous,
              articleId,
              styleName,
              ctx.issueEmphasisPalette.characterStyles[styleName] ?? null
            )
          : clearArticleCharacterStyleOverride(previous, articleId, styleName)
      );
    },
    updateArticleCharacterStyleOverride: (articleId: string, styleName: string, value: string) => {
      ctx.setArticleMappings((previous) =>
        setArticleCharacterStyleOverride(previous, articleId, styleName, value || null)
      );
    },
  };
}

function createEmphasisMutationHandlers(ctx: EmphasisMutationContext) {
  return {
    ...createDirectEmphasisHandlers(ctx),
    ...createCharacterStyleEmphasisHandlers(ctx),
  };
}

interface SelectionMutationContext {
  selectedArticleIds: string[];
  viewArticleId: string;
  planByArticleId: ReadonlyMap<string, IssuePlanArticleItem>;
  setMode: Dispatch<SetStateAction<ComposerMode>>;
  setSelectedArticleIds: Dispatch<SetStateAction<string[]>>;
  setViewArticleId: Dispatch<SetStateAction<string>>;
  setArticleMappings: Dispatch<SetStateAction<ComposerArticleMappings>>;
  setExpandedArticleBlocks: Dispatch<SetStateAction<Record<string, number>>>;
}

function createSelectionMutationHandlers(ctx: SelectionMutationContext) {
  return {
    selectMode: (nextMode: ComposerMode) => {
      ctx.setMode(nextMode);
      if (nextMode === 'single') ctx.setSelectedArticleIds((ids) => ids.slice(0, 1));
    },
    updateArticleStory: (articleId: string, targetStoryId: string) => {
      ctx.setArticleMappings((previous) =>
        applyArticleStoryUpdate(previous, articleId, targetStoryId, ctx.planByArticleId)
      );
    },
    updateRoleStyle: (
      articleId: string,
      role: string,
      field: 'paragraphStyleId' | 'characterStyleId',
      value: string
    ) => {
      ctx.setArticleMappings((previous) => applyRoleStyleUpdate(previous, articleId, role, field, value));
    },
    toggleArticle: (articleId: string, checked: boolean) => {
      const next = checked
        ? ctx.selectedArticleIds.includes(articleId)
          ? ctx.selectedArticleIds
          : [...ctx.selectedArticleIds, articleId]
        : ctx.selectedArticleIds.filter((id) => id !== articleId);
      ctx.setSelectedArticleIds(next);
      if (!next.includes(ctx.viewArticleId)) ctx.setViewArticleId(next[0] ?? '');
    },
    toggleExpandedArticleBlocks: (articleId: string) => {
      ctx.setExpandedArticleBlocks((previous) => toggleExpandedArticleLimit(previous, articleId));
    },
    loadMoreExpandedArticleBlocks: (articleId: string) => {
      ctx.setExpandedArticleBlocks((previous) => incrementExpandedArticleLimit(previous, articleId));
    },
  };
}

function useArticleSelectionSync(params: {
  plannedNonSampleArticles: StructuredArticle[];
  selectedArticleIds: string[];
  plan: VersionedIssuePlan;
  sourceIdmlFileId: string;
  activeEditableStoryIds: ReadonlySet<string>;
  setSelectedArticleIds: Dispatch<SetStateAction<string[]>>;
  setArticleMappings: Dispatch<SetStateAction<ComposerArticleMappings>>;
}) {
  const {
    plannedNonSampleArticles,
    selectedArticleIds,
    plan,
    sourceIdmlFileId,
    activeEditableStoryIds,
    setSelectedArticleIds,
    setArticleMappings,
  } = params;

  useEffect(() => {
    const allowed = new Set(plannedNonSampleArticles.map((article) => article.articleId));
    setSelectedArticleIds((previous) => {
      const filtered = previous.filter((articleId) => allowed.has(articleId));
      return filtered.length === previous.length ? previous : filtered;
    });
  }, [plannedNonSampleArticles, setSelectedArticleIds]);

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
  }, [selectedArticleIds, plan, sourceIdmlFileId, activeEditableStoryIds, setArticleMappings]);
}

function lookupMapArray<T>(id: string | undefined, map: ReadonlyMap<string, T[]>): T[] {
  if (!id) return [];
  return map.get(id) ?? [];
}

function useCurrentArticleContext(params: {
  selectedArticles: StructuredArticle[];
  selectedArticleIds: string[];
  viewArticleId: string;
  activeEditableStories: IdmlStoryRecord[];
  articleMappings: ComposerArticleMappings;
  summaries: ReturnType<typeof useArticleBlockSummaries>;
}) {
  const { selectedArticles, selectedArticleIds, viewArticleId, activeEditableStories, articleMappings, summaries } =
    params;
  const currentArticle = useMemo(
    () => selectedArticles.find((article) => article.articleId === viewArticleId) ?? selectedArticles[0],
    [selectedArticles, viewArticleId]
  );
  const currentId = currentArticle?.articleId;
  const currentBlocks = useMemo(
    () => lookupMapArray(currentId, summaries.sortedBlocksByArticleId),
    [currentId, summaries.sortedBlocksByArticleId]
  );
  const currentRoleSummaries = useMemo(
    () => lookupMapArray(currentId, summaries.roleSummariesByArticleId),
    [currentId, summaries.roleSummariesByArticleId]
  );
  const currentStyleGroups = useMemo(
    () => lookupMapArray(currentId, summaries.styleGroupsByArticleId),
    [currentId, summaries.styleGroupsByArticleId]
  );
  const currentBlockedCount = useMemo(
    () => currentRoleSummaries.reduce((sum, item) => sum + item.blockedCount, 0),
    [currentRoleSummaries]
  );
  const otherArticleStoryIds = useMemo(
    () => computeOtherArticleStoryIds(selectedArticleIds, currentId, articleMappings),
    [selectedArticleIds, currentId, articleMappings]
  );
  const availableStoriesForCurrentArticle = useMemo(
    () => activeEditableStories.filter((story) => !otherArticleStoryIds.has(story.storyId)),
    [activeEditableStories, otherArticleStoryIds]
  );
  return {
    currentArticle,
    currentBlocks,
    currentRoleSummaries,
    currentStyleGroups,
    currentBlockedCount,
    availableStoriesForCurrentArticle,
  };
}

function useComposerProposalKey(params: {
  mode: ComposerMode;
  producer: ReturnType<typeof useOverflowSafeComposerState>['producer'];
  selectedProfileRef: CompositionProfileRef | null;
  selectedArticleIds: string[];
  sourceIdmlFileId: string;
  sourceHash: string | undefined;
  projectId: string;
  plan: VersionedIssuePlan;
  articleReadiness: ArticleReadinessWithCompiled[];
  articleMappings: ComposerArticleMappings;
}) {
  return useMemo(
    () =>
      buildProposalInputsKey({
        mode: params.mode,
        producer: params.producer,
        selectedProfileRef: params.producer === 'overflow-safe-v1' ? params.selectedProfileRef : null,
        planCompositionProfileRef: params.plan.compositionProfileRef ?? null,
        selectedArticleIds: params.selectedArticleIds,
        sourceIdmlFileId: params.sourceIdmlFileId,
        sourceHash: params.sourceHash,
        projectId: params.projectId,
        planId: params.plan.planId,
        planVersion: params.plan.version,
        articles: params.articleReadiness.map(
          ({ article, compiledEntry, blocks, styleGroups, targetStoryId, resolvedEmphasis }) => ({
            article,
            lossReportDigest: compiledEntry?.lossReportDigest ?? null,
            blocks,
            styleGroups,
            targetStoryId,
            resolvedEmphasis,
          })
        ),
        articleMappings: params.articleMappings,
      }),
    [params]
  );
}

function resolveCurrentTargetStoryId(
  mapping: ComposerArticleMappings[string] | undefined,
  activeEditableStoryIds: ReadonlySet<string>
): string {
  const mappedStoryId = mapping?.targetStoryId;
  if (!mappedStoryId || !activeEditableStoryIds.has(mappedStoryId)) return '';
  return mappedStoryId;
}

function deriveCurrentArticleStatus(params: {
  currentArticle: StructuredArticle | undefined;
  articleMappings: ComposerArticleMappings;
  articleReadiness: readonly ArticleReadinessWithCompiled[];
  issueEmphasisRequirements: ReturnType<typeof summarizeIssueEmphasisRequirements>;
  activeEditableStoryIds: ReadonlySet<string>;
}) {
  const { currentArticle, articleMappings, articleReadiness, issueEmphasisRequirements, activeEditableStoryIds } =
    params;
  const currentId = currentArticle?.articleId;
  const currentArticleMapping = currentId ? articleMappings[currentId] : undefined;
  const currentArticleReadiness = currentId
    ? articleReadiness.find((item) => item.article.articleId === currentId)
    : undefined;
  const currentArticleEmphasisRequirements = currentId
    ? issueEmphasisRequirements.byArticleId.get(currentId)
    : undefined;
  const hasIssueEmphasisRequirements =
    issueEmphasisRequirements.directEmphasisKeys.length > 0 ||
    issueEmphasisRequirements.characterStyles.length > 0;
  return {
    currentArticleMapping,
    currentArticleReadiness,
    currentArticleEmphasisRequirements,
    hasIssueEmphasisRequirements,
    currentTargetStoryId: resolveCurrentTargetStoryId(currentArticleMapping, activeEditableStoryIds),
  };
}

function useComposerCoreState(params: {
  articles: StructuredArticle[];
  plan: VersionedIssuePlan;
  sourceIdmlFileId: string;
  activeEditableStoryIds: ReadonlySet<string>;
}) {
  const [mode, setMode] = useState<ComposerMode>('issue');
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(() =>
    getInitialSelectedArticleIds(params.articles, params.plan)
  );
  const [viewArticleId, setViewArticleId] = useState<string>(() => selectedArticleIds[0] ?? '');
  const [articleMappings, setArticleMappings] = useState<ComposerArticleMappings>(() =>
    seedArticleMappings({
      selectedArticleIds,
      plan: params.plan,
      sourceIdmlFileId: params.sourceIdmlFileId,
      activeEditableStoryIds: params.activeEditableStoryIds,
    })
  );
  const [issueEmphasisPalette, setIssueEmphasisPalette] = useState<IssueEmphasisPaletteState>(() =>
    createEmptyIssueEmphasisPalette()
  );
  const [expandedArticleBlocks, setExpandedArticleBlocks] = useState<Record<string, number>>({});
  return {
    mode,
    setMode,
    selectedArticleIds,
    setSelectedArticleIds,
    viewArticleId,
    setViewArticleId,
    articleMappings,
    setArticleMappings,
    issueEmphasisPalette,
    setIssueEmphasisPalette,
    expandedArticleBlocks,
    setExpandedArticleBlocks,
  };
}

function useComposerDraftOrchestration(
  params: UseIssueComposerDraftParams,
  indexes: ReturnType<typeof useComposerIndexes>,
  core: ReturnType<typeof useComposerCoreState>
) {
  const selectedArticles = useMemo(
    () =>
      core.selectedArticleIds
        .map((id) => indexes.articlesById.get(id))
        .filter((article): article is StructuredArticle => Boolean(article)),
    [core.selectedArticleIds, indexes.articlesById]
  );
  const cache = useCompiledManuscriptCache(params.projectId, selectedArticles);
  const summaries = useArticleBlockSummaries(selectedArticles);
  const current = useCurrentArticleContext({
    selectedArticles,
    selectedArticleIds: core.selectedArticleIds,
    viewArticleId: core.viewArticleId,
    activeEditableStories: indexes.activeEditableStories,
    articleMappings: core.articleMappings,
    summaries,
  });
  const inspection = useComposerBlockInspection({
    projectId: params.projectId,
    sourceIdmlFileId: params.sourceIdmlFileId,
    currentArticle: current.currentArticle,
    currentBlocks: current.currentBlocks,
    currentRoleSummaries: current.currentRoleSummaries,
  });
  const readiness = useArticleReadinessState({
    projectId: params.projectId,
    selectedArticles,
    ...summaries,
    issueEmphasisPalette: core.issueEmphasisPalette,
    articleMappings: core.articleMappings,
    activeEditableStoryIds: indexes.activeEditableStoryIds,
    ...cache,
  });
  return { selectedArticles, compiledReportsByKey: cache.compiledReportsByKey, current, inspection, readiness };
}

function useOverflowHandoffSelection(core: ReturnType<typeof useComposerCoreState>) {
  const { setMode, setSelectedArticleIds, setViewArticleId, setArticleMappings } = core;
  return useCallback(
    (articleId: string, storyId: string | null) => {
      setMode('single');
      if (!articleId) return;
      setSelectedArticleIds([articleId]);
      setViewArticleId(articleId);
      if (!storyId) return;
      setArticleMappings((previous) => {
        const current = previous[articleId];
        return {
          ...previous,
          [articleId]: {
            ...current,
            targetStoryId: storyId,
            seededFromPlan: current?.seededFromPlan ?? true,
            roleStyles: current?.roleStyles ?? {},
          },
        };
      });
    },
    [setMode, setSelectedArticleIds, setViewArticleId, setArticleMappings]
  );
}

function buildComposerDraftReturn(parts: {
  indexes: ReturnType<typeof useComposerIndexes>;
  core: ReturnType<typeof useComposerCoreState>;
  orchestration: ReturnType<typeof useComposerDraftOrchestration>;
  confirmation: ReturnType<typeof useProposalConfirmation>;
  overflow: ReturnType<typeof useOverflowSafeComposerState>;
  modeCountValid: boolean;
  busy: boolean;
}) {
  const { indexes, core, orchestration, confirmation, overflow, modeCountValid, busy } = parts;
  const { selectedArticles, current, inspection, readiness } = orchestration;
  const emphasisMutations = createEmphasisMutationHandlers({
    issueEmphasisPalette: core.issueEmphasisPalette,
    setArticleMappings: core.setArticleMappings,
    setIssueEmphasisPalette: core.setIssueEmphasisPalette,
  });
  const selectionMutations = createSelectionMutationHandlers({
    selectedArticleIds: core.selectedArticleIds,
    viewArticleId: core.viewArticleId,
    planByArticleId: indexes.planByArticleId,
    setMode: core.setMode,
    setSelectedArticleIds: core.setSelectedArticleIds,
    setViewArticleId: core.setViewArticleId,
    setArticleMappings: core.setArticleMappings,
    setExpandedArticleBlocks: core.setExpandedArticleBlocks,
  });
  const derivedStatus = deriveCurrentArticleStatus({
    currentArticle: current.currentArticle,
    articleMappings: core.articleMappings,
    articleReadiness: readiness.articleReadiness,
    issueEmphasisRequirements: readiness.issueEmphasisRequirements,
    activeEditableStoryIds: indexes.activeEditableStoryIds,
  });
  return {
    activeEditableStories: indexes.activeEditableStories,
    planByArticleId: indexes.planByArticleId,
    storiesById: indexes.storiesById,
    stylesById: indexes.stylesById,
    paragraphStyles: indexes.paragraphStyles,
    characterStyles: indexes.characterStyles,
    plannedNonSampleArticles: indexes.plannedNonSampleArticles,
    mode: core.mode,
    selectedArticleIds: core.selectedArticleIds,
    articleMappings: core.articleMappings,
    issueEmphasisPalette: core.issueEmphasisPalette,
    expandedArticleBlocks: core.expandedArticleBlocks,
    proposalDigest: confirmation.proposalDigest,
    digestPending: confirmation.digestPending,
    sourceIdml: indexes.sourceIdml,
    selectedArticles,
    setViewArticleId: core.setViewArticleId,
    ...current,
    ...inspection,
    issueEmphasisRequirements: readiness.issueEmphasisRequirements,
    articleReadiness: readiness.articleReadiness,
    totalSelectedBlocks: readiness.totalSelectedBlocks,
    readyArticleCount: readiness.readyArticleCount,
    allTargetsDistinct: readiness.allTargetsDistinct,
    modeCountValid,
    allReady: readiness.allReady,
    busy,
    canCompose: confirmation.canCompose,
    ...emphasisMutations,
    ...selectionMutations,
    handleConfirm: confirmation.handleConfirm,
    buildProposal: confirmation.buildProposal,
    ...derivedStatus,
    overflow,
  };
}

export function useIssueComposerDraft(params: UseIssueComposerDraftParams) {
  const { projectId, plan, sourceIdmlFileId, articles, confirmed, onConfirmationChange, onCompose, status, disabled } =
    params;
  const indexes = useComposerIndexes(params);
  const core = useComposerCoreState({
    articles,
    plan,
    sourceIdmlFileId,
    activeEditableStoryIds: indexes.activeEditableStoryIds,
  });
  useArticleSelectionSync({
    plannedNonSampleArticles: indexes.plannedNonSampleArticles,
    selectedArticleIds: core.selectedArticleIds,
    plan,
    sourceIdmlFileId,
    activeEditableStoryIds: indexes.activeEditableStoryIds,
    setSelectedArticleIds: core.setSelectedArticleIds,
    setArticleMappings: core.setArticleMappings,
  });
  const orchestration = useComposerDraftOrchestration(params, indexes, core);
  const handleApplyHandoffSelection = useOverflowHandoffSelection(core);
  const overflow = useOverflowSafeComposerState({
    projectId,
    plan,
    mode: core.mode,
    selectedArticles: orchestration.selectedArticles,
    articleMappings: core.articleMappings,
    storiesById: indexes.storiesById,
    textFrames: params.textFrames,
    compiledReportsByKey: orchestration.compiledReportsByKey,
    plannedArticleIds: indexes.plannedArticleIds,
    activeEditableStoryIds: indexes.activeEditableStoryIds,
    overflowHandoff: params.overflowHandoff,
    onBindCompositionProfile: params.onBindCompositionProfile,
    onApplyHandoffSelection: handleApplyHandoffSelection,
  });
  const modeCountValid =
    core.mode === 'single' ? orchestration.selectedArticles.length === 1 : orchestration.selectedArticles.length >= 2;
  const busy = status === 'loading';
  const proposalInputsKey = useComposerProposalKey({
    mode: core.mode,
    producer: overflow.producer,
    selectedProfileRef: overflow.selectedProfileRef,
    selectedArticleIds: core.selectedArticleIds,
    sourceIdmlFileId,
    sourceHash: indexes.sourceIdml?.sha256,
    projectId,
    plan,
    articleReadiness: orchestration.readiness.articleReadiness,
    articleMappings: core.articleMappings,
  });
  const confirmation = useProposalConfirmation({
    projectId,
    plan,
    sourceIdml: indexes.sourceIdml,
    mode: core.mode,
    producer: overflow.producer,
    selectedProfileRef: overflow.selectedProfileRef,
    overflowProducerReady: overflow.overflowProducerReady,
    articleReadiness: orchestration.readiness.articleReadiness,
    articleMappings: core.articleMappings,
    issueEmphasisPalette: core.issueEmphasisPalette,
    compiledContractsByArticleId: orchestration.readiness.compiledContractsByArticleId,
    proposalInputsKey,
    modeCountValid,
    allReady: orchestration.readiness.allReady,
    confirmed,
    onConfirmationChange,
    onCompose,
    busy,
    disabled,
  });
  return buildComposerDraftReturn({ indexes, core, orchestration, confirmation, overflow, modeCountValid, busy });
}
