import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  applyBulkRoleStyleToArticle,
  applyBulkStoryToArticle,
  buildComposerProposalInputsKey,
  buildOtherArticleStoryIds,
  type ComposerMapping,
  copyRoleStylesFromArticle,
  extractArticleRoleStyles,
  filterComposerBlocks,
  getActiveEditableStories,
  getSortedArticleBlocks,
  indexMappingsByArticleAndBlock,
  indexStoriesById,
  indexStylesById,
  paginateItems,
  seedMappingsFromPlan,
  updateMappingWithSync,
} from '../lib/issue-composer.ts';
import type { EnrichedArticleReadinessItem } from './ComposerReviewColumn.tsx';
import type { ArticleComposerMappingState } from './composerEmphasisPalette.ts';
import type { EditableIssueComposerPanelProps } from './EditableIssueComposerPanel.tsx';
import {
  collectAllReviewRoles,
  countPlannedSeedableStories,
  indexArticlesById,
  isComposerReadinessComplete,
  resolveDefaultArticleIds,
  toggleSelectedArticleList,
} from './composerPanelHelpers.ts';
import {
  matchesInspectedBlockContext,
  useAutoPlanSeeding,
  useBulkToolbarState,
  useCompiledManuscriptReports,
  useComposerFilterPagination,
  useComposerReadinessData,
  useEmphasisPaletteState,
  useProposalConfirmation,
} from './useComposerSubHooks.ts';

const REVIEW_ARTICLES_PER_PAGE = 4;

function useComposerMappingsState(params: {
  plan: VersionedIssuePlan;
  plannedRealArticles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  controlledMappings: ComposerMapping[] | undefined;
  controlledOnMappingsChange: ((next: ComposerMapping[]) => void) | undefined;
}) {
  const [internalMappings, setInternalMappings] = useState<ComposerMapping[]>(() =>
    params.controlledMappings !== undefined
      ? params.controlledMappings
      : seedMappingsFromPlan({
          plan: params.plan,
          articles: params.plannedRealArticles,
          activeEditableStories: getActiveEditableStories(params.activeStories),
          existingMappings: [],
        })
  );
  const mappings = params.controlledMappings ?? internalMappings;
  const onMappingsChange = useCallback(
    (next: ComposerMapping[]) => {
      if (params.controlledOnMappingsChange) params.controlledOnMappingsChange(next);
      else setInternalMappings(next);
    },
    [params.controlledOnMappingsChange]
  );
  return { mappings, onMappingsChange };
}

function useComposerSelectionState(
  plannedRealArticles: StructuredArticle[],
  defaultArticleIds: string[]
) {
  const [mode, setMode] = useState<'single' | 'issue'>('issue');
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(defaultArticleIds);
  const [viewArticleId, setViewArticleId] = useState(defaultArticleIds[0] ?? '');

  useEffect(() => {
    const allowed = new Set(plannedRealArticles.map((article) => article.articleId));
    setSelectedArticleIds((previous) => {
      const next = previous.filter((articleId) => allowed.has(articleId));
      const unchanged =
        next.length === previous.length && next.every((id, idx) => id === previous[idx]);
      return unchanged ? previous : next;
    });
  }, [plannedRealArticles]);

  const toggleArticle = (articleId: string, checked: boolean) => {
    const next = toggleSelectedArticleList(selectedArticleIds, articleId, checked);
    setSelectedArticleIds(next);
    if (!next.includes(viewArticleId)) setViewArticleId(next[0] ?? '');
  };

  const selectSingleMode = () => {
    setMode('single');
    setSelectedArticleIds((ids) => ids.slice(0, 1));
  };

  return {
    mode,
    setMode,
    selectSingleMode,
    selectedArticleIds,
    viewArticleId,
    setViewArticleId,
    toggleArticle,
  };
}

function useComposerCatalogIndexes(params: {
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  mappings: ComposerMapping[];
  selectedArticleIdSet: Set<string>;
  currentArticle: StructuredArticle | undefined;
}) {
  const { activeStories, styles, mappings, selectedArticleIdSet, currentArticle } = params;
  const activeEditableStories = useMemo(
    () => getActiveEditableStories(activeStories),
    [activeStories]
  );
  const storiesById = useMemo(() => indexStoriesById(activeStories), [activeStories]);
  const stylesById = useMemo(() => indexStylesById(styles), [styles]);
  const paragraphStyles = useMemo(
    () => styles.filter((style) => style.kind === 'paragraph'),
    [styles]
  );
  const characterStyles = useMemo(
    () => styles.filter((style) => style.kind === 'character'),
    [styles]
  );
  const mappingsByArticleAndBlock = useMemo(
    () => indexMappingsByArticleAndBlock(mappings),
    [mappings]
  );
  const otherArticleStoryIds = useMemo(
    () =>
      currentArticle
        ? buildOtherArticleStoryIds(mappings, selectedArticleIdSet, currentArticle.articleId)
        : new Set<string>(),
    [currentArticle, mappings, selectedArticleIdSet]
  );
  const availableStoriesForCurrentArticle = useMemo(
    () => activeEditableStories.filter((story) => !otherArticleStoryIds.has(story.storyId)),
    [activeEditableStories, otherArticleStoryIds]
  );

  return {
    activeEditableStories,
    storiesById,
    stylesById,
    paragraphStyles,
    characterStyles,
    mappingsByArticleAndBlock,
    availableStoriesForCurrentArticle,
  };
}

function buildRoleSummaryMap(readiness: EnrichedArticleReadinessItem | undefined) {
  const map = new Map<string, EnrichedArticleReadinessItem['roleSummaries'][number]>();
  for (const summary of readiness?.roleSummaries ?? []) map.set(summary.role, summary);
  return map;
}

function countBlocksByRole(blocks: ContentSegment[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const block of blocks) counts.set(block.role, (counts.get(block.role) ?? 0) + 1);
  return counts;
}

function findCopyableSourceArticles(
  currentArticle: StructuredArticle | undefined,
  plannedRealArticles: StructuredArticle[],
  mappingsByArticleAndBlock: Map<string, ComposerMapping>
): StructuredArticle[] {
  if (!currentArticle) return [];
  return plannedRealArticles.filter(
    (article) =>
      article.articleId !== currentArticle.articleId &&
      extractArticleRoleStyles(mappingsByArticleAndBlock, article).size > 0
  );
}

function useCurrentArticleDerived(params: {
  currentArticle: StructuredArticle | undefined;
  currentReadiness: EnrichedArticleReadinessItem | undefined;
  currentBlocks: ContentSegment[];
  plannedRealArticles: StructuredArticle[];
  mappingsByArticleAndBlock: Map<string, ComposerMapping>;
  emphasisOverridesByArticleId: Record<
    string,
    { direct: Record<string, string | null>; characterStyles: Record<string, string | null> }
  >;
}) {
  const currentEmphasisRequirements = params.currentReadiness?.emphasisRequirements;
  const currentSanitizedEmphasis = params.currentReadiness?.resolvedEmphasis.mappings;
  const currentSkipPerBlockCharStyle = Boolean(
    currentEmphasisRequirements?.requiresEmphasisMappings
  );

  const currentArticleMappingForPalette = useMemo<ArticleComposerMappingState | undefined>(() => {
    if (!params.currentArticle) return undefined;
    const overrides = params.emphasisOverridesByArticleId[params.currentArticle.articleId];
    return {
      targetStoryId: params.currentReadiness?.targetStoryId ?? '',
      seededFromPlan: false,
      roleStyles: {},
      ...(overrides ? { emphasisOverrides: overrides } : {}),
    };
  }, [
    params.currentArticle,
    params.currentReadiness?.targetStoryId,
    params.emphasisOverridesByArticleId,
  ]);

  const currentMappingByBlockId = useMemo(
    () => params.currentReadiness?.mappingByBlockId ?? new Map<string, ComposerMapping>(),
    [params.currentReadiness]
  );
  const currentRoleSummaryByRole = useMemo(
    () => buildRoleSummaryMap(params.currentReadiness),
    [params.currentReadiness]
  );
  const currentRoleCounts = useMemo(
    () => countBlocksByRole(params.currentBlocks),
    [params.currentBlocks]
  );
  const currentRoles = useMemo(() => [...currentRoleCounts.keys()], [currentRoleCounts]);
  const copyableSourceArticles = useMemo(
    () =>
      findCopyableSourceArticles(
        params.currentArticle,
        params.plannedRealArticles,
        params.mappingsByArticleAndBlock
      ),
    [params.currentArticle, params.mappingsByArticleAndBlock, params.plannedRealArticles]
  );

  return {
    currentEmphasisRequirements,
    currentSanitizedEmphasis,
    currentSkipPerBlockCharStyle,
    currentArticleMappingForPalette,
    currentMappingByBlockId,
    currentRoleSummaryByRole,
    currentRoleCounts,
    currentRoles,
    copyableSourceArticles,
  };
}

interface ComposerActionParams {
  plan: VersionedIssuePlan;
  plannedRealArticles: StructuredArticle[];
  activeEditableStories: IdmlStoryRecord[];
  articlesById: Map<string, StructuredArticle>;
  currentArticle: StructuredArticle | undefined;
  mappings: ComposerMapping[];
  onMappingsChange: (next: ComposerMapping[]) => void;
  bulk: ReturnType<typeof useBulkToolbarState>;
}

function runBulkRoleStyleAction(params: ComposerActionParams): void {
  const { currentArticle, bulk, mappings, onMappingsChange } = params;
  if (!currentArticle || !bulk.bulkRole) return;
  if (!bulk.bulkParagraphStyleId) return;
  onMappingsChange(
    applyBulkRoleStyleToArticle({
      mappings,
      article: currentArticle,
      role: bulk.bulkRole,
      styleId: bulk.bulkParagraphStyleId,
      characterStyleId: bulk.bulkCharacterStyleId || null,
    })
  );
  bulk.setBulkFeedback(`"${bulk.bulkRole}" rolündeki tüm bloklara toplu stil uygulandı.`);
}

function runCopyRoleStylesAction(params: ComposerActionParams): void {
  const { currentArticle, bulk, articlesById, mappings, onMappingsChange } = params;
  if (!currentArticle || !bulk.copySourceArticleId) return;
  const sourceArticle = articlesById.get(bulk.copySourceArticleId);
  if (!sourceArticle) return;
  onMappingsChange(copyRoleStylesFromArticle(mappings, sourceArticle, currentArticle));
  bulk.setBulkFeedback(`"${sourceArticle.title}" rol stilleri bu makaleye kopyalandı.`);
}

function createComposerActionHandlers(params: ComposerActionParams) {
  const handleSeedFromPlan = () => {
    const seeded = seedMappingsFromPlan({
      plan: params.plan,
      articles: params.plannedRealArticles,
      activeEditableStories: params.activeEditableStories,
      existingMappings: params.mappings,
    });
    params.onMappingsChange(seeded);
    params.bulk.setBulkFeedback('Sayı planındaki etkin Story hedefleri uygulandı.');
  };

  const handleBulkApplyStory = () => {
    if (!params.currentArticle || !params.bulk.bulkStoryId) return;
    params.onMappingsChange(
      applyBulkStoryToArticle(params.mappings, params.currentArticle, params.bulk.bulkStoryId)
    );
    params.bulk.setBulkFeedback(
      `"${params.currentArticle.title}" makalesinin tüm bloklarına ${params.bulk.bulkStoryId} atandı.`
    );
  };

  const updateMapping = (
    article: StructuredArticle,
    block: ContentSegment,
    field: 'storyId' | 'styleId' | 'characterStyleId',
    value: string
  ) => {
    params.onMappingsChange(
      updateMappingWithSync({
        mappings: params.mappings,
        article,
        block,
        field,
        value,
        autoSync: params.bulk.autoSyncSiblings,
      })
    );
  };

  return {
    handleSeedFromPlan,
    handleBulkApplyStory,
    handleBulkApplyRoleStyle: () => runBulkRoleStyleAction(params),
    handleCopyRoleStyles: () => runCopyRoleStylesAction(params),
    updateMapping,
  };
}

function useComposerPaginationSlices(params: {
  projectId: string;
  sourceIdmlFileId: string;
  currentArticle: StructuredArticle | undefined;
  currentBlocks: ContentSegment[];
  currentMappingByBlockId: Map<string, ComposerMapping>;
  currentSkipPerBlockCharStyle: boolean;
  articleReadiness: EnrichedArticleReadinessItem[];
  filters: ReturnType<typeof useComposerFilterPagination>;
}) {
  const { filters } = params;
  const filteredCurrentBlocks = useMemo(
    () =>
      filterComposerBlocks(
        params.currentBlocks,
        params.currentMappingByBlockId,
        { role: filters.roleFilter, status: filters.statusFilter, search: filters.blockSearch },
        params.currentSkipPerBlockCharStyle
      ),
    [
      params.currentBlocks,
      params.currentMappingByBlockId,
      filters.roleFilter,
      filters.statusFilter,
      filters.blockSearch,
      params.currentSkipPerBlockCharStyle,
    ]
  );
  const col1Slice = useMemo(
    () => paginateItems(filteredCurrentBlocks, filters.col1Page, 50),
    [filteredCurrentBlocks, filters.col1Page]
  );
  const col2Slice = useMemo(
    () => paginateItems(filteredCurrentBlocks, filters.col2Page, filters.pageSize),
    [filteredCurrentBlocks, filters.col2Page, filters.pageSize]
  );
  const reviewArticleSlice = useMemo(
    () => paginateItems(params.articleReadiness, filters.reviewArticlePage, REVIEW_ARTICLES_PER_PAGE),
    [params.articleReadiness, filters.reviewArticlePage]
  );
  const totalSelectedBlocks = useMemo(
    () => params.articleReadiness.reduce((sum, item) => sum + item.blocks.length, 0),
    [params.articleReadiness]
  );
  const allReviewRoles = useMemo(
    () => collectAllReviewRoles(params.articleReadiness),
    [params.articleReadiness]
  );

  const inspectedMatched =
    Boolean(params.currentArticle) &&
    matchesInspectedBlockContext(filters.inspectedSourceBlock, {
      projectId: params.projectId,
      sourceIdmlFileId: params.sourceIdmlFileId,
      articleId: params.currentArticle?.articleId ?? '',
      blockSearch: filters.blockSearch,
      roleFilter: filters.roleFilter,
      statusFilter: filters.statusFilter,
    });
  const inspectedBlock = inspectedMatched
    ? filteredCurrentBlocks.find(
        (block) => block.sourceBlockId === filters.inspectedSourceBlock?.sourceBlockId
      ) ?? null
    : null;

  return {
    filteredCurrentBlocks,
    col1Slice,
    col2Slice,
    reviewArticleSlice,
    totalSelectedBlocks,
    allReviewRoles,
    inspectedBlock,
  };
}

function useComposerCoreSelection(props: EditableIssueComposerPanelProps) {
  const { plan, idmlSources, sourceIdmlFileId, articles, activeStories } = props;
  const plannedArticleIds = useMemo(
    () => new Set(plan.articles.map((item) => item.articleId)),
    [plan.articles]
  );
  const plannedRealArticles = useMemo(
    () =>
      articles.filter(
        (article) => !article.isSampleData && plannedArticleIds.has(article.articleId)
      ),
    [articles, plannedArticleIds]
  );
  const articlesById = useMemo(() => indexArticlesById(articles), [articles]);
  const defaultArticleIds = useMemo(
    () => resolveDefaultArticleIds(plan, articlesById),
    [articlesById, plan]
  );

  const { mappings, onMappingsChange } = useComposerMappingsState({
    plan,
    plannedRealArticles,
    activeStories,
    controlledMappings: props.mappings,
    controlledOnMappingsChange: props.onMappingsChange,
  });
  const selection = useComposerSelectionState(plannedRealArticles, defaultArticleIds);
  const sourceIdml = useMemo(
    () => idmlSources.find((file) => file.fileId === sourceIdmlFileId),
    [idmlSources, sourceIdmlFileId]
  );
  const selectedArticleIdSet = useMemo(
    () => new Set(selection.selectedArticleIds),
    [selection.selectedArticleIds]
  );
  const selectedArticles = useMemo(
    () =>
      selection.selectedArticleIds
        .map((id) => articlesById.get(id))
        .filter((article): article is StructuredArticle => Boolean(article)),
    [articlesById, selection.selectedArticleIds]
  );
  const currentArticle = useMemo(
    () =>
      selectedArticles.find((article) => article.articleId === selection.viewArticleId) ??
      selectedArticles[0],
    [selectedArticles, selection.viewArticleId]
  );
  const currentBlocks = useMemo(
    () => (currentArticle ? getSortedArticleBlocks(currentArticle) : []),
    [currentArticle]
  );

  return {
    plannedRealArticles,
    articlesById,
    mappings,
    onMappingsChange,
    selection,
    sourceIdml,
    selectedArticleIdSet,
    selectedArticles,
    currentArticle,
    currentBlocks,
  };
}

function useComposerProposalWiring(params: {
  props: EditableIssueComposerPanelProps;
  mode: 'single' | 'issue';
  selectedArticleIds: string[];
  selectedArticles: StructuredArticle[];
  selectedArticleIdSet: Set<string>;
  sourceIdml: UploadedFileRecord | undefined;
  mappings: ComposerMapping[];
  articleReadiness: EnrichedArticleReadinessItem[];
  activeEditableStories: IdmlStoryRecord[];
  emphasis: ReturnType<typeof useEmphasisPaletteState>;
}) {
  const { props, mode, selectedArticleIds, selectedArticles, selectedArticleIdSet, sourceIdml } =
    params;
  const proposalInputsKey = useMemo(
    () =>
      buildComposerProposalInputsKey({
        mode,
        selectedArticleIds,
        sourceIdmlFileId: props.sourceIdmlFileId,
        sourceHash: sourceIdml?.sha256,
        projectId: props.projectId,
        planId: props.plan.planId,
        planVersion: props.plan.version,
        articles: params.articleReadiness.map(
          ({ article, compiledEntry, blocks, resolvedEmphasis }) => ({
            article,
            lossReportDigest: compiledEntry?.lossReportDigest ?? null,
            blocks,
            resolvedEmphasis,
          })
        ),
        mappings: params.mappings,
        selectedArticleIdSet,
      }),
    [
      mode,
      selectedArticleIds,
      props.sourceIdmlFileId,
      sourceIdml?.sha256,
      props.projectId,
      props.plan.planId,
      props.plan.version,
      params.articleReadiness,
      params.mappings,
      selectedArticleIdSet,
    ]
  );

  const allTargetsDistinct = useMemo(
    () =>
      new Set(params.articleReadiness.map((item) => item.targetStoryId).filter(Boolean)).size ===
      params.articleReadiness.length,
    [params.articleReadiness]
  );
  const modeCountValid =
    mode === 'single' ? selectedArticles.length === 1 : selectedArticles.length >= 2;
  const allReady = isComposerReadinessComplete(params.articleReadiness, allTargetsDistinct);
  const busy = (props.status ?? 'idle') === 'loading';

  const confirmation = useProposalConfirmation({
    projectId: props.projectId,
    plan: props.plan,
    sourceIdml,
    mode,
    articleReadiness: params.articleReadiness,
    issueEmphasisPalette: params.emphasis.issueEmphasisPalette,
    emphasisOverridesByArticleId: params.emphasis.emphasisOverridesByArticleId,
    proposalInputsKey,
    modeCountValid,
    allReady,
    confirmed: props.confirmed,
    busy,
    disabled: props.disabled ?? false,
    onConfirmationChange: props.onConfirmationChange,
    onCompose: props.onCompose,
  });

  const plannedStorySeedCount = useMemo(
    () => countPlannedSeedableStories(props.plan, params.activeEditableStories),
    [params.activeEditableStories, props.plan]
  );

  return { allTargetsDistinct, modeCountValid, allReady, busy, confirmation, plannedStorySeedCount };
}

export function useEditableIssueComposer(props: EditableIssueComposerPanelProps) {
  const { projectId, plan, sourceIdmlFileId, activeStories, styles } = props;
  const core = useComposerCoreSelection(props);
  const { compiledReportsByKey, compiledErrorsByKey } = useCompiledManuscriptReports(
    projectId,
    core.selectedArticles
  );
  const emphasis = useEmphasisPaletteState();
  const catalog = useComposerCatalogIndexes({
    activeStories,
    styles,
    mappings: core.mappings,
    selectedArticleIdSet: core.selectedArticleIdSet,
    currentArticle: core.currentArticle,
  });
  const readiness = useComposerReadinessData({
    projectId,
    selectedArticles: core.selectedArticles,
    mappingsByArticleAndBlock: catalog.mappingsByArticleAndBlock,
    issueEmphasisPalette: emphasis.issueEmphasisPalette,
    emphasisOverridesByArticleId: emphasis.emphasisOverridesByArticleId,
    compiledReportsByKey,
    compiledErrorsByKey,
  });

  const currentReadiness = core.currentArticle
    ? readiness.readinessByArticleId.get(core.currentArticle.articleId)
    : undefined;
  const currentDerived = useCurrentArticleDerived({
    currentArticle: core.currentArticle,
    currentReadiness,
    currentBlocks: core.currentBlocks,
    plannedRealArticles: core.plannedRealArticles,
    mappingsByArticleAndBlock: catalog.mappingsByArticleAndBlock,
    emphasisOverridesByArticleId: emphasis.emphasisOverridesByArticleId,
  });
  const filters = useComposerFilterPagination(projectId, sourceIdmlFileId, core.currentArticle);
  const slices = useComposerPaginationSlices({
    projectId,
    sourceIdmlFileId,
    currentArticle: core.currentArticle,
    currentBlocks: core.currentBlocks,
    currentMappingByBlockId: currentDerived.currentMappingByBlockId,
    currentSkipPerBlockCharStyle: currentDerived.currentSkipPerBlockCharStyle,
    articleReadiness: readiness.articleReadiness,
    filters,
  });
  const bulk = useBulkToolbarState({
    currentArticle: core.currentArticle,
    existingStory: currentReadiness?.targetStoryId ?? '',
    availableStoriesForCurrentArticle: catalog.availableStoriesForCurrentArticle,
    currentRoles: currentDerived.currentRoles,
    paragraphStyles: catalog.paragraphStyles,
    copyableSourceArticles: currentDerived.copyableSourceArticles,
  });

  useAutoPlanSeeding({
    seedContextKey: `${projectId}:${sourceIdmlFileId}:${plan.planId}:${plan.version}`,
    mappingsLength: core.mappings.length,
    activeEditableStories: catalog.activeEditableStories,
    plannedRealArticles: core.plannedRealArticles,
    plan,
    onMappingsChange: core.onMappingsChange,
  });

  const proposal = useComposerProposalWiring({
    props,
    mode: core.selection.mode,
    selectedArticleIds: core.selection.selectedArticleIds,
    selectedArticles: core.selectedArticles,
    selectedArticleIdSet: core.selectedArticleIdSet,
    sourceIdml: core.sourceIdml,
    mappings: core.mappings,
    articleReadiness: readiness.articleReadiness,
    activeEditableStories: catalog.activeEditableStories,
    emphasis,
  });
  const actions = createComposerActionHandlers({
    plan,
    plannedRealArticles: core.plannedRealArticles,
    activeEditableStories: catalog.activeEditableStories,
    articlesById: core.articlesById,
    currentArticle: core.currentArticle,
    mappings: core.mappings,
    onMappingsChange: core.onMappingsChange,
    bulk,
  });

  return {
    ...core.selection,
    ...catalog,
    ...readiness,
    ...currentDerived,
    ...actions,
    ...slices,
    ...proposal,
    plannedRealArticles: core.plannedRealArticles,
    selectedArticles: core.selectedArticles,
    selectedArticleIdSet: core.selectedArticleIdSet,
    sourceIdml: core.sourceIdml,
    currentArticle: core.currentArticle,
    currentBlocks: core.currentBlocks,
    currentReadiness,
    filters,
    bulk,
    emphasis,
  };
}
