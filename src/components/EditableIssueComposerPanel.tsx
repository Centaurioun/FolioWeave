import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileText,
  Layers,
  Loader2,
  Search,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  api,
  type CompiledManuscriptResponse,
  type CompositionProfileCatalogItem,
} from '../lib/api.ts';
import {
  type CompiledManuscriptCompositionContract,
  type CompositionProfileRef,
  type ContentSegment,
  type IdmlInspectionReport,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  type BlockDirectEmphasisKey,
  blockIsBlocked,
  buildProposalInputsKey,
  COMPOSER_BLOCKS_PER_PAGE,
  type ComposerArticleMappings,
  type ComposerProducer,
  computeOtherArticleStoryIds,
  createSignedIssueCompositionRequest,
  evaluateArticleReadiness,
  evaluateOverflowSafeEligibility,
  filterArticleBlocks,
  formatDirectEmphasisLabel,
  formatEditorialRoleLabel,
  getActiveEditableStories,
  getMappingForStyleGroup,
  getStyleGroupKey,
  isSameCompositionProfileRef,
  isStyleGroupAmbiguityCoveredByEmphasisMappings,
  resolveBlockStyleMapping,
  sanitizeEmphasisStyleMappings,
  seedArticleMappings,
  summarizeArticleRoles,
  summarizeArticleStyleGroups,
} from './composerModel.ts';

export interface OverflowComposerHandoff {
  articleId: string;
  storyId: string;
  nonce: number;
}

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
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
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

const inputClass =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const panelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

function getInitialSelectedArticleIds(articles: StructuredArticle[], plan: VersionedIssuePlan): string[] {
  const nonSampleIds = new Set(articles.filter((article) => !article.isSampleData).map((article) => article.articleId));
  const planned = plan.articles
    .filter((item) => !item.reviewRequired && nonSampleIds.has(item.articleId))
    .map((item) => item.articleId);
  if (planned.length > 0) return planned;
  return plan.articles
    .map((item) => item.articleId)
    .filter((id) => nonSampleIds.has(id))
    .slice(0, 1);
}

const EditableIssueComposerPanelInner: React.FC<EditableIssueComposerPanelProps> = (props) => {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    onSourceIdmlFileIdChange,
    articles,
    activeStories,
    textFrames,
    styles,
    confirmed,
    onConfirmationChange,
    onCompose,
    onBindCompositionProfile,
    overflowHandoff,
    status = 'idle',
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    disabled = false,
  } = props;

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

  const [mode, setMode] = useState<'single' | 'issue'>('issue');
  const [producer, setProducer] = useState<ComposerProducer>('existing-story-v1');
  const [profileCatalog, setProfileCatalog] = useState<CompositionProfileCatalogItem[]>([]);
  const [profileCatalogLoading, setProfileCatalogLoading] = useState(false);
  const [profileCatalogError, setProfileCatalogError] = useState<string | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    () => plan.compositionProfileRef?.profileId ?? ''
  );
  const [bindingProfile, setBindingProfile] = useState(false);
  const [bindingProfileError, setBindingProfileError] = useState<string | null>(null);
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

  // Column 1 block inspection filters & pagination
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [visibleBlockCount, setVisibleBlockCount] = useState(COMPOSER_BLOCKS_PER_PAGE);
  const [inspectedSourceBlock, setInspectedSourceBlock] = useState<{
    projectId: string;
    sourceIdmlFileId: string;
    articleId: string;
    sourceBlockId: string;
    blockSearch: string;
    roleFilter: string;
    blockedOnly: boolean;
  } | null>(null);

  // Column 3 collapsible per-article block inspector pagination
  const [expandedArticleBlocks, setExpandedArticleBlocks] = useState<Record<string, number>>({});

  // Proposal confirmation state
  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<Record<string, CompiledManuscriptResponse>>({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});

  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;
  const previousContextKeyRef = useRef(`${projectId}::${sourceIdmlFileId}`);
  const lastHandledHandoffNonceRef = useRef<number>(0);

  // Fetch immutable server-owned overflow presets once on mount.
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
    setMode('single');
    setProducer('overflow-safe-v1');
    setBindingProfileError(null);
    if (plannedArticleIds.has(overflowHandoff.articleId)) {
      setSelectedArticleIds([overflowHandoff.articleId]);
      setViewArticleId(overflowHandoff.articleId);
      if (activeEditableStoryIds.has(overflowHandoff.storyId)) {
        setArticleMappings((previous) => {
          const current = previous[overflowHandoff.articleId];
          return {
            ...previous,
            [overflowHandoff.articleId]: {
              targetStoryId: overflowHandoff.storyId,
              seededFromPlan: current?.seededFromPlan ?? true,
              roleStyles: current?.roleStyles ?? {},
            },
          };
        });
      }
    }
  }, [overflowHandoff, plannedArticleIds, activeEditableStoryIds]);

  // Cleanly reset local mapping state on (projectId, sourceIdmlFileId) changes and re-seed from plan.articles.
  useEffect(() => {
    const nextContextKey = `${projectId}::${sourceIdmlFileId}`;
    if (previousContextKeyRef.current === nextContextKey) return;
    previousContextKeyRef.current = nextContextKey;

    const nextSelected = getInitialSelectedArticleIds(articles, plan);
    setSelectedArticleIds(nextSelected);
    setViewArticleId(nextSelected[0] ?? '');
    setArticleMappings(
      seedArticleMappings({
        selectedArticleIds: nextSelected,
        plan,
        sourceIdmlFileId,
        activeEditableStoryIds,
      })
    );
    setBlockSearch('');
    setRoleFilter('all');
    setBlockedOnly(false);
    setVisibleBlockCount(COMPOSER_BLOCKS_PER_PAGE);
    setExpandedArticleBlocks({});
  }, [projectId, sourceIdmlFileId, articles, plan, activeEditableStoryIds]);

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
      let needsUpdate = false;
      for (const articleId of selectedArticleIds) {
        const entry = previous[articleId];
        if (!entry) {
          needsUpdate = true;
          break;
        }
        if (entry.targetStoryId && !activeEditableStoryIds.has(entry.targetStoryId)) {
          needsUpdate = true;
          break;
        }
      }
      if (!needsUpdate) return previous;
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

  const roleSummariesByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleRoles>>();
    for (const article of selectedArticles) {
      const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
      map.set(article.articleId, summarizeArticleRoles(blocks));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId]);

  const styleGroupsByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleStyleGroups>>();
    for (const article of selectedArticles) {
      const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
      map.set(article.articleId, summarizeArticleStyleGroups(blocks));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId]);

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
    () => filterArticleBlocks(currentBlocks, { searchQuery: blockSearch, roleFilter, blockedOnly }),
    [currentBlocks, blockSearch, roleFilter, blockedOnly]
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

  const handleDetailScrollKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    const pageStep = Math.max(1, element.clientHeight - 32);
    if (event.key === 'PageDown' || event.key === 'PageUp' || event.key === 'Home' || event.key === 'End' || event.key === ' ') {
      event.preventDefault();
      if (event.key === 'Home') element.scrollTop = 0;
      else if (event.key === 'End') element.scrollTop = element.scrollHeight;
      else {
        const direction = event.key === 'PageUp' || (event.key === ' ' && event.shiftKey) ? -1 : 1;
        element.scrollTop += direction * pageStep;
      }
    }
  };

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

  const articleReadiness = useMemo(
    () =>
      evaluateArticleReadiness({
        selectedArticles,
        sortedBlocksByArticleId,
        roleSummariesByArticleId,
        styleGroupsByArticleId,
        compiledContractsByArticleId,
        articleMappings,
        activeEditableStoryIds,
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
      articleMappings,
      activeEditableStoryIds,
      projectId,
      compiledReportsByKey,
      compiledErrorsByKey,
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
        producer,
        selectedProfileRef: producer === 'overflow-safe-v1' ? selectedProfileRef : null,
        planCompositionProfileRef: plan.compositionProfileRef ?? null,
        selectedArticleIds,
        sourceIdmlFileId,
        sourceHash: sourceIdml?.sha256,
        projectId,
        planId: plan.planId,
        planVersion: plan.version,
        articles: articleReadiness.map(({ article, compiledEntry, blocks, styleGroups, targetStoryId }) => ({
          article,
          lossReportDigest: compiledEntry?.lossReportDigest ?? null,
          blocks,
          styleGroups,
          targetStoryId,
        })),
        articleMappings,
      }),
    [
      mode,
      producer,
      selectedProfileRef,
      plan.compositionProfileRef,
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

  useEffect(() => {
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    if (confirmedRef.current) {
      onConfirmationChange(false);
    }
  }, [proposalInputsKey, onConfirmationChange]);

  const canCompose = Boolean(
    sourceIdml &&
      modeCountValid &&
      allReady &&
      overflowProducerReady &&
      confirmed &&
      proposalDigest &&
      confirmedProposalInputsKey === proposalInputsKey &&
      !digestPending &&
      !busy &&
      !disabled
  );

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

  const updateArticleStory = (articleId: string, targetStoryId: string) => {
    const planStoryId = planByArticleId.get(articleId)?.targetStoryId ?? '';
    setArticleMappings((previous) => {
      const current = previous[articleId];
      return {
        ...previous,
        [articleId]: {
          targetStoryId,
          seededFromPlan: Boolean(targetStoryId && targetStoryId === planStoryId && current?.seededFromPlan),
          roleStyles: current?.roleStyles ?? {},
          ...(current?.emphasisStyleMappings ? { emphasisStyleMappings: current.emphasisStyleMappings } : {}),
        },
      };
    });
  };

  const updateEmphasisDirectStyle = (
    articleId: string,
    emphasisKey: BlockDirectEmphasisKey,
    value: string
  ) => {
    setArticleMappings((previous) => {
      const current = previous[articleId] ?? {
        targetStoryId: '',
        seededFromPlan: false,
        roleStyles: {},
      };
      return {
        ...previous,
        [articleId]: {
          ...current,
          emphasisStyleMappings: {
            ...current.emphasisStyleMappings,
            [emphasisKey]: value || null,
          },
        },
      };
    });
  };

  const updateEmphasisNamedCharacterStyle = (
    articleId: string,
    styleName: string,
    value: string
  ) => {
    setArticleMappings((previous) => {
      const current = previous[articleId] ?? {
        targetStoryId: '',
        seededFromPlan: false,
        roleStyles: {},
      };
      return {
        ...previous,
        [articleId]: {
          ...current,
          emphasisStyleMappings: {
            ...current.emphasisStyleMappings,
            characterStyles: {
              ...(current.emphasisStyleMappings?.characterStyles ?? {}),
              [styleName]: value || null,
            },
          },
        },
      };
    });
  };

  const updateRoleStyle = (
    articleId: string,
    role: string,
    field: 'paragraphStyleId' | 'characterStyleId',
    value: string
  ) => {
    setArticleMappings((previous) => {
      const current = previous[articleId] ?? {
        targetStoryId: '',
        seededFromPlan: false,
        roleStyles: {},
      };
      const currentRole = current.roleStyles[role] ?? {
        paragraphStyleId: null,
        characterStyleId: null,
      };
      return {
        ...previous,
        [articleId]: {
          ...current,
          roleStyles: {
            ...current.roleStyles,
            [role]: {
              ...currentRole,
              [field]: value || null,
            },
          },
        },
      };
    });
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
    setExpandedArticleBlocks((previous) => {
      if (previous[articleId]) {
        const next = { ...previous };
        delete next[articleId];
        return next;
      }
      return {
        ...previous,
        [articleId]: COMPOSER_BLOCKS_PER_PAGE,
      };
    });
  };

  const loadMoreExpandedArticleBlocks = (articleId: string) => {
    setExpandedArticleBlocks((previous) => ({
      ...previous,
      [articleId]: (previous[articleId] ?? COMPOSER_BLOCKS_PER_PAGE) + COMPOSER_BLOCKS_PER_PAGE,
    }));
  };

  const handleConfirm = async (checked: boolean) => {
    if (!checked) {
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
      return;
    }
    if (!sourceIdml || !modeCountValid || !allReady || !overflowProducerReady) return;
    setDigestPending(true);
    try {
      // Bind strictly to the exact lossReportDigest already displayed for user review;
      // never silently fetch an unseen digest during confirmation.
      const lossReportDigestsByArticleId = new Map<string, string>();
      for (const { article, compiledEntry } of articleReadiness) {
        if (!compiledEntry?.lossReportDigest) {
          throw new Error('Kayıp muhasebesi raporu görüntülenmeden onaylanamaz.');
        }
        lossReportDigestsByArticleId.set(article.articleId, compiledEntry.lossReportDigest);
      }
      const created = await createSignedIssueCompositionRequest({
        projectId,
        sourceIdml,
        plan,
        mode,
        ...(producer === 'overflow-safe-v1' && selectedProfileRef
          ? { producer: 'overflow-safe-v1' as const, profileRef: selectedProfileRef }
          : {}),
        articleReadiness,
        articleMappings,
        lossReportDigestsByArticleId,
      });
      setConfirmedProposal(created.request);
      setConfirmedProposalInputsKey(proposalInputsKey);
      setProposalDigest(created.digest);
      onConfirmationChange(true);
    } catch {
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
    } finally {
      setDigestPending(false);
    }
  };

  const buildProposal = async () => {
    if (
      !canCompose ||
      !confirmedProposal ||
      confirmedProposal.proposalDigest !== proposalDigest ||
      confirmedProposalInputsKey !== proposalInputsKey
    ) {
      return;
    }
    await onCompose(confirmedProposal);
  };

  const currentArticleMapping = currentArticle ? articleMappings[currentArticle.articleId] : undefined;
  const currentArticleReadiness = currentArticle
    ? articleReadiness.find((item) => item.article.articleId === currentArticle.articleId)
    : undefined;
  const currentEmphasisRequirements = currentArticleReadiness?.emphasisRequirements;
  const currentSanitizedEmphasis = sanitizeEmphasisStyleMappings(currentArticleMapping?.emphasisStyleMappings);
  const currentTargetStoryId =
    currentArticleMapping?.targetStoryId && activeEditableStoryIds.has(currentArticleMapping.targetStoryId)
      ? currentArticleMapping.targetStoryId
      : '';
  const statusIsSuccess = status === 'success';

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#625C56]">Düzenlenebilir sayı oluşturucu</p>
          <h2 id="editable-composer-title" className="font-serif-editorial text-xl font-semibold text-[#1C1917]">
            Tek kaynak IDML içinde çoklu makale eşlemesi
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">
            Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story&apos;ye atanır; her editoryal rol tek kez stillendirilir.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">
            Yaklaşık yapısal IDML · Adobe InDesign renderı değildir
          </span>
          <span className="rounded border border-[#F59E0B] bg-[#FFFBEB] px-2.5 py-1.5 font-mono-tabular font-medium text-[#92400E]">
            Native InDesign: {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
        {/* COLUMN 1: 1. KAYNAK SEÇİMİ */}
        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-source-heading">
          <div className="flex items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
            <h3 id="composer-source-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]">
              <FileText className="h-4 w-4 text-[#9A3412]" />
              1. Kaynak seçimi
            </h3>
            <span className="font-mono-tabular text-xs text-[#625C56]">
              {selectedArticles.length} makale · {totalSelectedBlocks} blok
            </span>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-idml">
              Tek kaynak IDML
            </label>
            <select
              id="composer-idml"
              className={inputClass}
              value={sourceIdmlFileId}
              onChange={(event) => onSourceIdmlFileIdChange(event.target.value)}
              disabled={busy || disabled}
            >
              {idmlSources.map((file) => (
                <option key={file.fileId} value={file.fileId}>
                  {file.originalName} · {file.sha256.slice(0, 12)}
                </option>
              ))}
            </select>
            <p className="break-all text-xs text-[#625C56]">
              Kaynak SHA-256: <code className="font-mono-tabular">{sourceIdml?.sha256 ?? 'kaynak seçilmedi'}</code>
            </p>
          </div>

          <fieldset className="space-y-2" disabled={busy || disabled}>
            <legend className="mb-1.5 text-xs font-semibold text-[#57534E]">Oluşturma kapsamı</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label
                className={`flex cursor-pointer items-center gap-2 rounded border p-2 text-xs text-[#1C1917] ${
                  mode === 'single' ? 'border-[#9A3412] bg-white font-semibold' : 'border-[#E7E2D8] bg-white'
                }`}
              >
                <input
                  type="radio"
                  name="composer-mode"
                  checked={mode === 'single'}
                  onChange={() => {
                    setMode('single');
                    setSelectedArticleIds((ids) => ids.slice(0, 1));
                  }}
                  className="accent-[#9A3412]"
                />
                Tek makale
              </label>
              <label
                className={`flex cursor-pointer items-center gap-2 rounded border p-2 text-xs text-[#1C1917] ${
                  mode === 'issue' ? 'border-[#9A3412] bg-white font-semibold' : 'border-[#E7E2D8] bg-white'
                }`}
              >
                <input
                  type="radio"
                  name="composer-mode"
                  checked={mode === 'issue'}
                  onChange={() => setMode('issue')}
                  className="accent-[#9A3412]"
                />
                Sayı oluşturma (en az iki makale)
              </label>
            </div>
          </fieldset>

          <fieldset
            className="space-y-2.5 rounded border border-[#E7E2D8] bg-white p-3"
            disabled={busy || disabled}
          >
            <legend className="px-1 text-xs font-semibold text-[#57534E]">
              Üretici ve taşma profili
            </legend>
            <div className="grid grid-cols-1 gap-2">
              <label
                className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-xs text-[#1C1917] ${
                  producer === 'existing-story-v1'
                    ? 'border-[#9A3412] bg-[#FBF9F5] font-semibold'
                    : 'border-[#E7E2D8] bg-white'
                }`}
              >
                <input
                  type="radio"
                  name="composer-producer"
                  checked={producer === 'existing-story-v1'}
                  onChange={() => {
                    setProducer('existing-story-v1');
                    setBindingProfileError(null);
                  }}
                  className="mt-0.5 accent-[#9A3412]"
                />
                <span>
                  Mevcut Story akışı (<code className="font-mono-tabular">existing-story-v1</code>)
                  <span className="mt-0.5 block font-normal text-[#57534E]">
                    Tek veya çoklu makale; kaynak çerçeveleri değiştirmez.
                  </span>
                </span>
              </label>
              <label
                className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-xs text-[#1C1917] ${
                  producer === 'overflow-safe-v1'
                    ? 'border-[#9A3412] bg-[#FBF9F5] font-semibold'
                    : 'border-[#E7E2D8] bg-white'
                }`}
              >
                <input
                  type="radio"
                  name="composer-producer"
                  checked={producer === 'overflow-safe-v1'}
                  onChange={() => {
                    setProducer('overflow-safe-v1');
                    setBindingProfileError(null);
                  }}
                  className="mt-0.5 accent-[#9A3412]"
                />
                <span>
                  Taşma korumalı çoklu çerçeve (
                  <code className="font-mono-tabular">overflow-safe-v1</code>)
                  <span className="mt-0.5 block font-normal text-[#57534E]">
                    Sunucu tipografi ön ayarları ile devam sayfaları oluşturur.
                  </span>
                </span>
              </label>
            </div>

            {producer === 'overflow-safe-v1' && (
              <div
                className="space-y-2.5 border-t border-[#E7E2D8] pt-2.5"
                data-testid="overflow-safe-controls"
              >
                <div
                  className="flex flex-wrap gap-1.5"
                  role="list"
                  aria-label="Taşma korumalı ön kontrol uygunluğu"
                >
                  {overflowEligibility.badges.map((badge) => (
                    <span
                      key={badge.id}
                      role="listitem"
                      data-eligibility-badge={badge.id}
                      data-eligibility-status={badge.status}
                      title={badge.detail}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${
                        badge.status === 'pass'
                          ? 'border-[#86EFAC] bg-[#DCFCE7] text-[#15803D]'
                          : badge.status === 'fail'
                          ? 'border-[#FCA5A5] bg-[#FEF2F2] text-[#991B1B]'
                          : 'border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]'
                      }`}
                    >
                      {badge.status === 'pass' ? (
                        <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                      )}
                      {badge.label}
                    </span>
                  ))}
                </div>

                {!overflowEligibility.eligible && (
                  <div
                    role="alert"
                    className="space-y-1.5 rounded border border-[#FCA5A5] bg-[#FEF2F2] p-2.5 text-xs text-[#991B1B]"
                  >
                    <p className="font-semibold">
                      Taşma korumalı ön ayar bu seçim için devre dışı:
                    </p>
                    <ul className="list-disc space-y-1 pl-4">
                      {overflowEligibility.blockingReasons.map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                    <button
                      type="button"
                      onClick={() => setProducer('existing-story-v1')}
                      className="mt-1 rounded border border-[#991B1B] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#991B1B] hover:bg-[#FEE2E2]"
                    >
                      existing-story-v1 üreticisine geç
                    </button>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label
                    htmlFor="composer-overflow-profile"
                    className="block text-xs font-semibold text-[#57534E]"
                  >
                    Sunucu tipografi ön ayarı
                  </label>
                  {profileCatalogError ? (
                    <p role="alert" className="text-xs text-[#991B1B]">
                      Ön ayar kataloğu yüklenemedi: {profileCatalogError}
                    </p>
                  ) : (
                    <select
                      id="composer-overflow-profile"
                      className={inputClass}
                      value={selectedProfileEntry?.profileRef.profileId ?? ''}
                      onChange={(event) => {
                        setSelectedProfileId(event.target.value);
                        setBindingProfileError(null);
                      }}
                      disabled={
                        busy ||
                        disabled ||
                        profileCatalogLoading ||
                        profileCatalog.length === 0 ||
                        !overflowEligibility.eligible
                      }
                    >
                      {profileCatalog.length === 0 ? (
                        <option value="">
                          {profileCatalogLoading
                            ? 'Sunucu profilleri yükleniyor…'
                            : 'Kullanılabilir sunucu profili yok'}
                        </option>
                      ) : (
                        profileCatalog.map((entry) => (
                          <option
                            key={entry.profileRef.profileId}
                            value={entry.profileRef.profileId}
                          >
                            {entry.label}
                          </option>
                        ))
                      )}
                    </select>
                  )}

                  {selectedProfileEntry && (
                    <div className="space-y-1 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5 text-[11px] text-[#57534E]">
                      <p className="text-[#1C1917]">{selectedProfileEntry.description}</p>
                      <p className="font-mono-tabular">
                        Tipografi: {selectedProfileEntry.typography.fontSizePt}pt /{' '}
                        {selectedProfileEntry.typography.leadingPt}pt · paragraf sonrası{' '}
                        {selectedProfileEntry.typography.paragraphSpaceAfterPt}pt · kenar{' '}
                        {selectedProfileEntry.typography.marginsPt.top}pt
                      </p>
                      <p className="font-mono-tabular">
                        Geometri: sütun boşluğu {selectedProfileEntry.geometry.columnGutterPt}pt ·
                        en fazla {selectedProfileEntry.geometry.maxContinuationPages} devam sayfası
                        (bütçe {selectedProfileEntry.geometry.targetPageBudget} sayfa)
                      </p>
                      <p className="break-all font-mono-tabular">
                        Profil SHA-256:{' '}
                        <code className="text-[#1C1917]">
                          {selectedProfileEntry.profileRef.profileContentSha256.slice(0, 16)}…
                        </code>
                      </p>
                    </div>
                  )}
                </div>

                {selectedProfileRef && (
                  <div
                    className={`space-y-2 rounded border p-2.5 text-xs ${
                      isProfileBoundToPlan
                        ? 'border-[#86EFAC] bg-[#DCFCE7] text-[#15803D]'
                        : 'border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]'
                    }`}
                  >
                    {isProfileBoundToPlan ? (
                      <p className="flex items-center gap-1.5 font-semibold">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          Profil sayı planına bağlı (v{plan.version} ·{' '}
                          <code className="font-mono-tabular">
                            {selectedProfileRef.profileId}
                          </code>
                          ).
                        </span>
                      </p>
                    ) : (
                      <>
                        <p className="font-medium">
                          Onaydan önce seçili sunucu profilini sayı planına (v{plan.version})
                          bağlayın.
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleBindSelectedProfile()}
                          disabled={
                            !onBindCompositionProfile ||
                            !overflowEligibility.eligible ||
                            bindingProfile ||
                            busy ||
                            disabled
                          }
                          className="rounded bg-[#9A3412] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {bindingProfile
                            ? 'Plan profili bağlanıyor…'
                            : 'Seçili profili plana bağla'}
                        </button>
                      </>
                    )}
                    {bindingProfileError && (
                      <p role="alert" className="text-[#991B1B]">
                        Bağlama hatası: {bindingProfileError}
                      </p>
                    )}
                  </div>
                )}

                <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] px-2.5 py-1.5 font-mono-tabular text-[11px] text-[#92400E]">
                  approximate-structural-idml · nativeLayoutVerified: false · overset: not-measured
                </p>
              </div>
            )}
          </fieldset>

          <fieldset
            className="space-y-1.5 rounded border border-[#E7E2D8] bg-white p-3"
            disabled={busy || disabled}
          >
            <div className="flex items-center justify-between gap-2">
              <legend className="px-1 text-xs font-semibold text-[#57534E]">Sayı planındaki makaleler</legend>
              <span className="font-mono-tabular text-xs font-medium text-[#9A3412]">
                {selectedArticleIds.length} / {plannedNonSampleArticles.length} seçili
              </span>
            </div>
            <div className="max-h-48 space-y-1 overflow-y-auto divide-y divide-[#E7E2D8]/60">
              {plannedNonSampleArticles.map((article) => {
                const assignedStoryId = articleMappings[article.articleId]?.targetStoryId;
                const plannedStoryId = planByArticleId.get(article.articleId)?.targetStoryId;
                const storyHint = assignedStoryId || plannedStoryId || 'Story atanmadı';
                return (
                  <label
                    key={article.articleId}
                    className="flex cursor-pointer items-start gap-2 py-1.5 text-sm text-[#1C1917]"
                  >
                    <input
                      type="checkbox"
                      className="mt-1 accent-[#9A3412]"
                      checked={selectedArticleIds.includes(article.articleId)}
                      onChange={(event) => toggleArticle(article.articleId, event.target.checked)}
                    />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="block font-medium text-[#1C1917]">{article.title}</span>
                      <span className="block font-mono-tabular text-xs text-[#625C56]">
                        {storyHint} · {article.segments.length} blok
                      </span>
                    </span>
                  </label>
                );
              })}
              {plannedNonSampleArticles.length === 0 && (
                <p className="py-1 text-sm text-[#625C56]">Sayı planında gerçek makale yok.</p>
              )}
            </div>
          </fieldset>

          {!modeCountValid && (
            <p className="text-sm font-medium text-[#9A3412]">
              {mode === 'issue'
                ? 'Sayı oluşturmak için en az iki makale seçin.'
                : 'Tek makale modunda bir makale seçin.'}
            </p>
          )}

          {selectedArticles.length > 0 && (
            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-current-article">
                Etkin makale
              </label>
              <select
                id="composer-current-article"
                className={inputClass}
                value={currentArticle?.articleId ?? ''}
                onChange={(event) => setViewArticleId(event.target.value)}
              >
                {selectedArticles.map((article) => (
                  <option key={article.articleId} value={article.articleId}>
                    {article.title}
                  </option>
                ))}
              </select>
            </div>
          )}

          {currentArticle && (
            <div
              className="overflow-hidden rounded-md border border-[#E7E2D8] bg-white"
              aria-label={`${currentArticle.title} kaynak blokları`}
            >
              <div className="space-y-2 border-b border-[#E7E2D8] bg-[#F7F4EE] p-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <div className="relative min-w-0 flex-1">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#625C56]"
                      aria-hidden="true"
                    />
                    <input
                      id="composer-block-search"
                      type="search"
                      value={blockSearch}
                      onChange={(event) => setBlockSearch(event.target.value)}
                      placeholder="Blok ara..."
                      aria-label="Blok ara"
                      className="w-full rounded border border-[#D6CEBE] bg-white py-1.5 pl-8 pr-2.5 text-xs text-[#1C1917] placeholder:text-[#625C56] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                    />
                  </div>
                  <select
                    id="composer-role-filter"
                    aria-label="Rol filtresi"
                    value={roleFilter}
                    onChange={(event) => setRoleFilter(event.target.value)}
                    className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                  >
                    <option value="all">Tüm roller</option>
                    {currentRoleSummaries.map((summary) => (
                      <option key={summary.role} value={summary.role}>
                        {summary.role} ({summary.blockCount})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[#57534E]">
                    <input
                      id="composer-blocked-only"
                      type="checkbox"
                      checked={blockedOnly}
                      onChange={(event) => setBlockedOnly(event.target.checked)}
                      className="accent-[#9A3412]"
                    />
                    <span>Yalnızca engelli</span>
                  </label>
                  <span
                    className={`rounded px-2 py-0.5 font-mono-tabular text-[11px] font-medium ${
                      currentBlockedCount > 0
                        ? 'border border-[#F59E0B] bg-[#FFFBEB] text-[#92400E]'
                        : 'bg-[#EBE6DF] text-[#57534E]'
                    }`}
                  >
                    {currentBlockedCount} engelli blok
                  </span>
                </div>
              </div>

              <div
                className="max-h-80 space-y-2 overflow-y-auto p-2.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                tabIndex={0}
                role="region"
                aria-label={`${currentArticle.title} filtrelenmiş kaynak blokları`}
              >
                {visibleCurrentBlocks.map((block) => {
                  const blocked = blockIsBlocked(block);
                  return (
                    <article
                      key={block.sourceBlockId}
                      className={`rounded border p-2.5 ${
                        blocked
                          ? 'border-[#F59E0B] border-l-4 bg-[#FFFBEB]'
                          : 'border-[#E7E2D8] bg-white'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <code className="font-mono-tabular text-xs font-medium text-[#57534E]">
                            {block.sourceBlockId}
                          </code>
                          {blocked && (
                            <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B] bg-[#FEF3C7] px-1.5 py-0.5 text-[11px] font-semibold text-[#92400E]">
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                              Engelli
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {block.styleName && (
                            <span className="rounded border border-[#E7E2D8] bg-[#FBF9F5] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[#625C56]">
                              {block.styleName}
                            </span>
                          )}
                          <span className="rounded bg-[#F3EFE6] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                            {block.role}
                          </span>
                          {(block.text.length > 280 || block.text.includes('\n')) && (
                            <button
                              type="button"
                              onClick={() => openBlockForInspection(block.sourceBlockId)}
                              aria-label={`Tam metni incele — ${block.sourceBlockId}`}
                              className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#9A3412] hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                            >
                              Tam metni incele
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-5 text-[#1C1917]">
                        {block.text || '(Boş kaynak bloğu)'}
                      </p>
                      {block.unsupportedFormattingFlags.length > 0 ||
                      block.revisions.length > 0 ||
                      block.referencedFootnoteIds.length > 0 ||
                      block.inlineFormatting.hasLinks ? (
                        <p className="mt-1.5 text-[11px] text-[#9A3412]">
                          Biçim bulguları: {block.unsupportedFormattingFlags.join(', ') || 'yok'} · değişiklik:{' '}
                          {block.revisions.length} · dipnot: {block.referencedFootnoteIds.length} · bağlantı:{' '}
                          {block.inlineFormatting.hasLinks ? 'var' : 'yok'}
                        </p>
                      ) : null}
                    </article>
                  );
                })}
                {visibleCurrentBlocks.length === 0 && (
                  <p className="py-6 text-center text-xs text-[#625C56]">
                    Seçili filtrelere uyan kaynak bloğu bulunamadı.
                  </p>
                )}
              </div>

              {inspectedBlock && currentArticle && (
                <section className="border-t border-[#E7E2D8] bg-[#FBF9F5] p-3" aria-label="Seçili kaynak bloğu">
                  <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h4 className="text-xs font-semibold text-[#1C1917]">
                        Tam kaynak bloğu · <code className="font-mono-tabular">{inspectedBlock.sourceBlockId}</code>
                      </h4>
                      <p className="mt-1 text-[11px] text-[#625C56]">
                        {inspectedBlock.role}{inspectedBlock.styleName ? ` · ${inspectedBlock.styleName}` : ''} · {inspectedBlock.text.length} karakter
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setInspectedSourceBlock(null)}
                      className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#57534E] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                    >
                      Kapat
                    </button>
                  </div>
                  <div
                    data-testid="selected-block-detail-scroll"
                    role="region"
                    aria-label={`${currentArticle.title} · ${inspectedBlock.sourceBlockId} tam blok metni`}
                    tabIndex={0}
                    onKeyDown={handleDetailScrollKeys}
                    className="max-h-60 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-3 text-sm leading-6 text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                  >
                    <p className="whitespace-pre-wrap break-words">{inspectedBlock.text || '(Boş kaynak bloğu)'}</p>
                  </div>
                </section>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E7E2D8] bg-[#F7F4EE] px-3 py-2 text-xs">
                <span className="font-mono-tabular text-[#57534E]">
                  {visibleCurrentBlocks.length} / {filteredCurrentBlocks.length} blok gösteriliyor
                </span>
                {visibleCurrentBlocks.length < filteredCurrentBlocks.length && (
                  <button
                    type="button"
                    onClick={() => setVisibleBlockCount((count) => count + COMPOSER_BLOCKS_PER_PAGE)}
                    className="font-semibold text-[#9A3412] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                  >
                    Daha fazla yükle
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        {/* COLUMN 2: 2. STORY VE STİL EŞLEMELERİ */}
        <section className={`${panelClass} space-y-4 p-4`} aria-labelledby="composer-mapping-heading">
          <div className="flex items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
            <h3 id="composer-mapping-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]">
              <Layers className="h-4 w-4 text-[#9A3412]" />
              2. Story ve stil eşlemeleri
            </h3>
            {currentArticle && (
              <span className="max-w-[12rem] truncate rounded bg-[#FFEDD5] px-2 py-0.5 text-xs font-semibold text-[#9A3412]">
                {currentArticle.title}
              </span>
            )}
          </div>

          <p className="text-xs leading-5 text-[#57534E]">
            Her makale tek bir etkin Story&apos;ye atanır; iki makale aynı Story&apos;yi paylaşamaz. Her benzersiz editoryal rol için stili bir kez seçin.
          </p>

          {currentArticle && (
            <>
              <div className="space-y-2 rounded-md border border-[#E7E2D8] bg-white p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    className="text-xs font-semibold text-[#1C1917]"
                    htmlFor={`story-${currentArticle.articleId}`}
                  >
                    Etkin Story
                  </label>
                  {currentArticleMapping?.seededFromPlan && currentTargetStoryId && (
                    <span className="inline-flex items-center gap-1 rounded bg-[#DCFCE7] px-2 py-0.5 text-[11px] font-semibold text-[#15803D]">
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      Plandan dolduruldu
                    </span>
                  )}
                </div>
                <select
                  id={`story-${currentArticle.articleId}`}
                  className={inputClass}
                  value={currentTargetStoryId}
                  onChange={(event) => updateArticleStory(currentArticle.articleId, event.target.value)}
                  disabled={busy || disabled}
                >
                  <option value="">Öykü seçin</option>
                  {availableStoriesForCurrentArticle.map((story) => (
                    <option key={story.storyId} value={story.storyId}>
                      {story.storyTitle || story.storyId} ({story.storyId})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-[#57534E]">
                  <span className="font-semibold">
                    {currentStyleGroups.length === currentRoleSummaries.length
                      ? `Rol bazlı stil eşlemesi (${currentRoleSummaries.length} benzersiz rol)`
                      : `Stil ve rol bazlı eşleme (${currentStyleGroups.length} kaynak stili · ${currentRoleSummaries.length} rol)`}
                  </span>
                  <span className="font-mono-tabular">{currentBlocks.length} blok</span>
                </div>

                {currentStyleGroups.map((styleGroup, groupIndex) => {
                  const groupMapping = getMappingForStyleGroup(currentArticleMapping, styleGroup);
                  const ambiguityCovered = currentEmphasisRequirements
                    ? isStyleGroupAmbiguityCoveredByEmphasisMappings(
                        styleGroup,
                        currentEmphasisRequirements,
                        currentSanitizedEmphasis
                      )
                    : !styleGroup.hasAmbiguousDirectEmphasis;
                  const hasBlocked =
                    styleGroup.blockedCount > 0 || (styleGroup.hasAmbiguousDirectEmphasis && !ambiguityCovered);
                  const controlSuffix = styleGroup.hasSiblingSourceStyles
                    ? `${styleGroup.role}-${groupIndex}`
                    : styleGroup.role;
                  return (
                    <fieldset
                      key={styleGroup.groupKey}
                      data-role={styleGroup.role}
                      data-source-style={styleGroup.sourceStyleName ?? ''}
                      className={`space-y-2.5 rounded-md border bg-white p-3.5 ${
                        hasBlocked
                          ? 'border-[#F59E0B] bg-[#FFFBEB]/40'
                          : styleGroup.needsCharacterStyle
                          ? 'border-[#9A3412]/50'
                          : 'border-[#E7E2D8]'
                      }`}
                      disabled={busy || disabled}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <legend className="text-sm font-semibold text-[#1C1917]">
                            {formatEditorialRoleLabel(styleGroup.role)}
                          </legend>
                          {styleGroup.hasSiblingSourceStyles ? (
                            <span className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-0.5 font-mono-tabular text-xs font-medium text-[#1C1917]">
                              Kaynak stili: {styleGroup.sourceStyleName ?? 'Adsız (varsayılan)'}
                            </span>
                          ) : styleGroup.sourceStyleName ? (
                            <span className="rounded bg-[#F3EFE6] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[#625C56]">
                              {styleGroup.sourceStyleName}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-[#F3EFE6] px-2 py-0.5 font-mono-tabular text-xs text-[#57534E]">
                            {styleGroup.blockCount} blok
                          </span>
                          {hasBlocked && (
                            <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B] bg-[#FEF3C7] px-2 py-0.5 font-mono-tabular text-xs font-semibold text-[#92400E]">
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                              {styleGroup.blockedCount} engelli
                            </span>
                          )}
                        </div>
                      </div>

                      <div>
                        <label
                          className="mb-1 block text-xs font-medium text-[#57534E]"
                          htmlFor={`style-${currentArticle.articleId}-${controlSuffix}`}
                        >
                          Mevcut paragraf stili
                        </label>
                        <select
                          id={`style-${currentArticle.articleId}-${controlSuffix}`}
                          data-role={styleGroup.role}
                          data-source-style={styleGroup.sourceStyleName ?? ''}
                          className={inputClass}
                          value={groupMapping?.paragraphStyleId ?? ''}
                          onChange={(event) =>
                            updateRoleStyle(
                              currentArticle.articleId,
                              styleGroup.groupKey,
                              'paragraphStyleId',
                              event.target.value
                            )
                          }
                        >
                          <option value="">Stil seçilmedi</option>
                          {paragraphStyles.map((style) => (
                            <option key={style.styleId} value={style.styleId}>
                              {style.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      {styleGroup.needsCharacterStyle &&
                        !styleGroup.hasAmbiguousDirectEmphasis &&
                        !currentEmphasisRequirements?.hasPartialInlineFormatting && (
                          <div className="border-t border-[#E7E2D8]/70 pt-2">
                            <label
                              className="mb-1 block text-xs font-medium text-[#57534E]"
                              htmlFor={`char-${currentArticle.articleId}-${controlSuffix}`}
                            >
                              {styleGroup.mixedCharacterStyleBlocks
                                ? `Mevcut karakter stili (yalnızca vurgulu ${styleGroup.characterStyleBlockCount}/${styleGroup.blockCount} blok)`
                                : 'Mevcut karakter stili (satır içi vurgu)'}
                            </label>
                            <select
                              id={`char-${currentArticle.articleId}-${controlSuffix}`}
                              data-role={styleGroup.role}
                              data-source-style={styleGroup.sourceStyleName ?? ''}
                              className={inputClass}
                              value={groupMapping?.characterStyleId ?? ''}
                              onChange={(event) =>
                                updateRoleStyle(
                                  currentArticle.articleId,
                                  styleGroup.groupKey,
                                  'characterStyleId',
                                  event.target.value
                                )
                              }
                            >
                              <option value="">Stil seçilmedi</option>
                              {characterStyles.map((style) => (
                                <option key={style.styleId} value={style.styleId}>
                                  {style.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}

                      {styleGroup.hasAmbiguousDirectEmphasis && !ambiguityCovered && (
                        <p className="text-xs font-medium text-[#9A3412]">
                          Aynı rol ve kaynak stilinde birden fazla farklı doğrudan vurgu (
                          {styleGroup.distinctEmphasisKeys.join(', ')}) tek karakter stiline eşlenemez. Aşağıdaki makale düzeyi vurgu eşlemesi kartından her vurguyu eşleyin.
                        </p>
                      )}

                      {styleGroup.hasAmbiguousDirectEmphasis && ambiguityCovered && (
                        <p className="text-xs font-medium text-[#15803D]">
                          Karışık doğrudan vurgular ({styleGroup.distinctEmphasisKeys.join(', ')}) makale düzeyi vurgu eşlemesiyle karşılandı.
                        </p>
                      )}

                      {styleGroup.blockedCount > 0 && (
                        <p className="text-xs font-medium text-[#9A3412]">
                          Bu rolde {styleGroup.blockedCount} desteklenmeyen veya inceleme bekleyen blok var. Oluşturma reddedilir.
                        </p>
                      )}
                    </fieldset>
                  );
                })}

                {currentEmphasisRequirements &&
                  (currentEmphasisRequirements.directEmphasis.length > 0 ||
                    currentEmphasisRequirements.namedCharacterStyles.length > 0) && (
                    <fieldset
                      data-testid="article-emphasis-mapping-card"
                      className={`space-y-3 rounded-md border bg-white p-3.5 ${
                        (currentArticleReadiness?.missingEmphasisCount ?? 0) > 0
                          ? 'border-[#9A3412]/70'
                          : 'border-[#E7E2D8]'
                      }`}
                      disabled={busy || disabled}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <legend className="text-sm font-semibold text-[#1C1917]">
                          Makale düzeyi satır içi vurgu ve karakter stilleri
                        </legend>
                        <span
                          className={`rounded px-2 py-0.5 font-mono-tabular text-xs font-semibold ${
                            (currentArticleReadiness?.missingEmphasisCount ?? 0) > 0
                              ? 'bg-[#FFEDD5] text-[#9A3412]'
                              : 'bg-[#DCFCE7] text-[#15803D]'
                          }`}
                        >
                          {(currentArticleReadiness?.missingEmphasisCount ?? 0) > 0
                            ? `${currentArticleReadiness?.missingEmphasisCount} eksik vurgu eşlemesi`
                            : 'Vurgu eşlemeleri hazır'}
                        </span>
                      </div>
                      <p className="text-xs leading-5 text-[#57534E]">
                        Derlenmiş DOCX koşularında gözlenen doğrudan vurgular ve adlandırılmış DOCX karakter stilleri her koşuya ayrı IDML karakter stili olarak uygulanır.
                      </p>

                      {currentEmphasisRequirements.directEmphasis.map((item) => {
                        const selectId = `emphasis-${currentArticle.articleId}-${item.key}`;
                        const selectedValue = currentArticleMapping?.emphasisStyleMappings?.[item.key] ?? '';
                        return (
                          <div key={item.key} className="space-y-1 border-t border-[#E7E2D8]/70 pt-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className="text-xs font-medium text-[#1C1917]" htmlFor={selectId}>
                                {formatDirectEmphasisLabel(item.key)}
                              </label>
                              <div className="flex items-center gap-1.5">
                                {item.hasPartialInlineBlocks && (
                                  <span className="rounded bg-[#FFEDD5] px-1.5 py-0.5 text-[11px] font-medium text-[#9A3412]">
                                    satır içi
                                  </span>
                                )}
                                <span className="rounded bg-[#F3EFE6] px-2 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                                  {item.blockCount} blok
                                </span>
                              </div>
                            </div>
                            <select
                              id={selectId}
                              data-emphasis-key={item.key}
                              className={inputClass}
                              value={selectedValue}
                              onChange={(event) =>
                                updateEmphasisDirectStyle(currentArticle.articleId, item.key, event.target.value)
                              }
                            >
                              <option value="">Karakter stili seçilmedi</option>
                              {characterStyles.map((style) => (
                                <option key={style.styleId} value={style.styleId}>
                                  {style.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })}

                      {currentEmphasisRequirements.namedCharacterStyles.map((item, styleIndex) => {
                        const selectId = `named-char-style-${currentArticle.articleId}-${styleIndex}`;
                        const selectedValue =
                          currentArticleMapping?.emphasisStyleMappings?.characterStyles?.[item.styleName] ?? '';
                        return (
                          <div key={item.styleName} className="space-y-1 border-t border-[#E7E2D8]/70 pt-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className="text-xs font-medium text-[#1C1917]" htmlFor={selectId}>
                                DOCX karakter stili: <code className="font-mono-tabular">{item.styleName}</code>
                              </label>
                              <span className="rounded bg-[#F3EFE6] px-2 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                                {item.blockCount} blok
                              </span>
                            </div>
                            <select
                              id={selectId}
                              data-docx-character-style={item.styleName}
                              className={inputClass}
                              value={selectedValue}
                              onChange={(event) =>
                                updateEmphasisNamedCharacterStyle(
                                  currentArticle.articleId,
                                  item.styleName,
                                  event.target.value
                                )
                              }
                            >
                              <option value="">Karakter stili seçilmedi</option>
                              {characterStyles.map((style) => (
                                <option key={style.styleId} value={style.styleId}>
                                  {style.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })}
                    </fieldset>
                  )}
              </div>
            </>
          )}

          {!activeEditableStories.length && (
            <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#57534E]">
              Etkin, güvenle düzenlenebilir Story bulunamadı.
            </p>
          )}
        </section>

        {/* COLUMN 3: 3. TAM TEKLİF İNCELEMESİ */}
        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-review-heading">
          <div className="flex items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
            <h3 id="composer-review-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]">
              <ShieldCheck className="h-4 w-4 text-[#9A3412]" />
              3. Tam teklif incelemesi
            </h3>
            <span
              className={`rounded px-2 py-0.5 font-mono-tabular text-xs font-semibold ${
                allReady ? 'bg-[#DCFCE7] text-[#15803D]' : 'bg-[#FFEDD5] text-[#9A3412]'
              }`}
            >
              {readyArticleCount} / {articleReadiness.length} hazır
            </span>
          </div>

          <p className="rounded border border-[#E7E2D8] bg-white p-3 text-xs leading-5 text-[#57534E]">
            {mode === 'single' ? 'Tek makale taslağı' : 'Sayı düzeyinde çoklu makale taslağı'} · plan sürümü{' '}
            {plan.version} · {selectedArticles.length} makale.
            {producer === 'overflow-safe-v1' && selectedProfileEntry ? (
              <>
                {' '}
                Üretici: <code className="font-mono-tabular text-[#1C1917]">overflow-safe-v1</code> · profil:{' '}
                <code className="font-mono-tabular text-[#1C1917]">
                  {selectedProfileEntry.profileRef.profileId}
                </code>{' '}
                ({selectedProfileEntry.typography.fontSizePt}pt/{selectedProfileEntry.typography.leadingPt}pt ·{' '}
                {selectedProfileEntry.geometry.columnGutterPt}pt sütun boşluğu · overset: not-measured ·
                nativeLayoutVerified: false).
              </>
            ) : (
              ' Her makalenin Story ve rol eşlemeleri aşağıda özetlenir.'
            )}
          </p>

          <div
            className="max-h-[34rem] space-y-3 overflow-y-auto"
            role="region"
            aria-label="Tüm blok ve stil eşlemeleri"
            tabIndex={0}
          >
            {articleReadiness.map(
              ({
                article,
                compiledEntry,
                compiledError,
                lossReportUnsupported,
                blocks,
                styleGroups,
                emphasisRequirements,
                targetStoryId,
                ready,
                blockedCount,
                missingRolesCount,
                missingEmphasisCount,
              }) => {
                const story = targetStoryId ? storiesById.get(targetStoryId) : undefined;
                const articleMapping = articleMappings[article.articleId];
                const sanitizedEmphasis = sanitizeEmphasisStyleMappings(articleMapping?.emphasisStyleMappings);
                const styleGroupByKey = new Map(styleGroups.map((group) => [group.groupKey, group]));
                const expandedLimit = expandedArticleBlocks[article.articleId] ?? 0;
                const isExpanded = expandedLimit > 0;
                const expandedBlocks = isExpanded ? blocks.slice(0, expandedLimit) : [];
                const lossReport = compiledEntry?.lossReport;
                const lossDigest = compiledEntry?.lossReportDigest;
                const hasEmphasisSummary =
                  emphasisRequirements.directEmphasis.length > 0 ||
                  emphasisRequirements.namedCharacterStyles.length > 0 ||
                  Boolean(sanitizedEmphasis);

                return (
                  <article
                    key={article.articleId}
                    className="space-y-2.5 rounded-md border border-[#E7E2D8] bg-white p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h4 className="truncate text-sm font-semibold text-[#1C1917]">{article.title}</h4>
                        <p className="mt-0.5 font-mono-tabular text-xs text-[#625C56]">
                          {story?.storyTitle || targetStoryId || 'Story seçilmedi'} · {blocks.length} blok
                        </p>
                      </div>
                      <span
                        className={`shrink-0 inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold ${
                          ready ? 'bg-[#DCFCE7] text-[#15803D]' : 'bg-[#FFEDD5] text-[#9A3412]'
                        }`}
                      >
                        {ready && <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
                        {ready
                          ? 'Eşleme hazır'
                          : lossReportUnsupported
                          ? 'Desteklenmeyen DOCX yapısı'
                          : !compiledEntry
                          ? 'Kayıp raporu bekleniyor'
                          : blockedCount > 0
                          ? `${blockedCount} engelli blok`
                          : missingRolesCount > 0 && missingEmphasisCount > 0
                          ? `${missingRolesCount} eksik rol · ${missingEmphasisCount} eksik vurgu`
                          : missingEmphasisCount > 0
                          ? `${missingEmphasisCount} eksik vurgu eşlemesi`
                          : `${missingRolesCount} eksik eşleme`}
                      </span>
                    </div>

                    <div
                      className={`rounded border p-2.5 text-xs ${
                        lossReportUnsupported || compiledError
                          ? 'border-[#F59E0B] bg-[#FFFBEB]'
                          : 'border-[#E7E2D8] bg-[#FBF9F5]'
                      }`}
                      aria-label={`${article.title} kayıp muhasebesi raporu`}
                    >
                      <p className="font-semibold text-[#1C1917]">Kayıp muhasebesi raporu</p>
                      {compiledError ? (
                        <p className="mt-1 text-[#9A3412]">Kayıp raporu yüklenemedi: {compiledError}</p>
                      ) : !lossReport || !lossDigest ? (
                        <p className="mt-1 text-[#57534E]">Derlenmiş kayıp muhasebesi raporu yükleniyor…</p>
                      ) : (
                        <>
                          <p className="mt-1 text-[#57534E]">
                            Genel durum:{' '}
                            <strong className="font-mono-tabular text-[#1C1917]">
                              {lossReport.overallDisposition}
                            </strong>
                            {' · '}Bloklar: {lossReport.summary.supportedBlocks}/
                            {lossReport.summary.totalSourceBlocks} desteklenen
                            {lossReport.summary.reviewRequiredBlocks > 0
                              ? `, ${lossReport.summary.reviewRequiredBlocks} inceleme gerekli`
                              : ''}
                            {lossReport.summary.unsupportedBlocks > 0
                              ? `, ${lossReport.summary.unsupportedBlocks} desteklenmeyen`
                              : ''}
                            {' · '}Karakterler: {lossReport.summary.preservedCharacters}/
                            {lossReport.summary.totalCharacters} korunan
                          </p>
                          <p className="mt-1 text-[#57534E]">
                            Yapılar: tablo {lossReport.summary.tableCount} · dipnot{' '}
                            {lossReport.summary.footnoteCount} · sonnot {lossReport.summary.endnoteCount} ·
                            medya {lossReport.summary.mediaAssetCount} · alan{' '}
                            {lossReport.summary.fieldReferenceCount}
                          </p>
                          <p className="mt-1 break-all text-[#57534E]">
                            Kayıp raporu SHA-256:{' '}
                            <code className="font-mono-tabular text-[#1C1917]">{lossDigest}</code>
                          </p>
                          {lossReport.findings.length === 0 ? (
                            <p className="mt-1 text-[#15803D]">Kayıp veya inceleme bulgusu yok (0 bulgu).</p>
                          ) : (
                            <ul className="mt-1.5 space-y-1 border-t border-[#E7E2D8] pt-1.5">
                              {lossReport.findings.map((finding, findingIndex) => (
                                <li
                                  key={`${finding.sourcePath}:${finding.blockId ?? 'doc'}:${finding.construct}:${findingIndex}`}
                                  className="text-[#57534E]"
                                >
                                  <span className="font-mono-tabular font-semibold text-[#9A3412]">
                                    [{finding.disposition}]
                                  </span>{' '}
                                  <code className="font-mono-tabular text-[#1C1917]">{finding.construct}</code>
                                  {finding.blockId ? ` (${finding.blockId})` : ''}: {finding.reason}
                                  {finding.evidenceText ? ` — "${finding.evidenceText}"` : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                        </>
                      )}
                    </div>

                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#E7E2D8] text-[#625C56]">
                          <th className="py-1 font-medium">Rol / Kaynak stili</th>
                          <th className="py-1 font-medium">Paragraf / Karakter stili</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8]/60 font-mono-tabular text-[#1C1917]">
                        {styleGroups.map((styleGroup) => {
                          const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
                          const paragraphStyle = mapped?.paragraphStyleId
                            ? stylesById.get(mapped.paragraphStyleId)
                            : undefined;
                          const characterStyle = mapped?.characterStyleId
                            ? stylesById.get(mapped.characterStyleId)
                            : undefined;
                          const ambiguityCovered = isStyleGroupAmbiguityCoveredByEmphasisMappings(
                            styleGroup,
                            emphasisRequirements,
                            sanitizedEmphasis
                          );
                          const styleSummary = styleGroup.hasAmbiguousDirectEmphasis
                            ? ambiguityCovered
                              ? `${paragraphStyle?.name ?? 'atanmadı'} · makale vurgu eşlemesi (${styleGroup.distinctEmphasisKeys.join(', ')})`
                              : `${paragraphStyle?.name ?? 'atanmadı'} · desteklenmeyen karışık vurgu (${styleGroup.distinctEmphasisKeys.join(', ')})`
                            : emphasisRequirements.hasPartialInlineFormatting && styleGroup.needsCharacterStyle
                            ? `${paragraphStyle?.name ?? 'atanmadı'} · makale vurgu eşlemesi`
                            : styleGroup.mixedCharacterStyleBlocks
                            ? `${paragraphStyle?.name ?? 'atanmadı'} (düz ${styleGroup.blockCount - styleGroup.characterStyleBlockCount} · vurgulu ${styleGroup.characterStyleBlockCount}: + ${characterStyle?.name ?? 'atanmadı'})`
                            : styleGroup.needsCharacterStyle
                            ? `${paragraphStyle?.name ?? 'atanmadı'} + ${characterStyle?.name ?? 'atanmadı'}`
                            : paragraphStyle?.name ?? 'atanmadı';
                          const rowLabel = styleGroup.hasSiblingSourceStyles
                            ? `${styleGroup.role} · ${styleGroup.sourceStyleName ?? 'adsız'} (${styleGroup.blockCount})`
                            : `${styleGroup.role} (${styleGroup.blockCount})`;
                          return (
                            <tr key={styleGroup.groupKey}>
                              <td className="py-1.5 pr-2 text-[#57534E]">{rowLabel}</td>
                              <td className="py-1.5 break-words">{styleSummary}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>

                    {hasEmphasisSummary && (
                      <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
                        <p className="mb-1.5 text-xs font-semibold text-[#1C1917]">
                          Makale vurgu ve karakter stili eşlemeleri
                        </p>
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className="border-b border-[#E7E2D8] text-[#625C56]">
                              <th className="py-1 font-medium">Vurgu / DOCX karakter stili</th>
                              <th className="py-1 font-medium">IDML karakter stili</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E7E2D8]/60 font-mono-tabular text-[#1C1917]">
                            {emphasisRequirements.directEmphasis.map((item) => {
                              const mappedId = sanitizedEmphasis?.[item.key];
                              const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
                              return (
                                <tr key={`review-direct-${item.key}`}>
                                  <td className="py-1 pr-2 text-[#57534E]">
                                    {formatDirectEmphasisLabel(item.key)} ({item.blockCount} blok)
                                  </td>
                                  <td className="py-1 break-words">
                                    {mappedStyle?.name ?? mappedId ?? 'atanmadı'}
                                  </td>
                                </tr>
                              );
                            })}
                            {emphasisRequirements.namedCharacterStyles.map((item) => {
                              const mappedId = sanitizedEmphasis?.characterStyles?.[item.styleName];
                              const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
                              return (
                                <tr key={`review-named-${item.styleName}`}>
                                  <td className="py-1 pr-2 text-[#57534E]">
                                    DOCX: {item.styleName} ({item.blockCount} blok)
                                  </td>
                                  <td className="py-1 break-words">
                                    {mappedStyle?.name ?? mappedId ?? 'atanmadı'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => toggleExpandedArticleBlocks(article.articleId)}
                      className="flex w-full items-center justify-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-1.5 text-xs font-medium text-[#1C1917] transition-colors hover:bg-[#F3EFE6]"
                    >
                      {isExpanded ? (
                        <>
                          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Blokları daralt</span>
                        </>
                      ) : (
                        <>
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Blokları genişlet ({blocks.length})</span>
                        </>
                      )}
                    </button>

                    {isExpanded && (
                      <div className="space-y-2 border-t border-[#E7E2D8] pt-2">
                        <p className="break-all font-mono-tabular text-[11px] text-[#625C56]">
                          DOCX {article.sourceFileId} · SHA-256 {article.sourceSha256}
                        </p>
                        <ol
                          className="max-h-56 space-y-1.5 overflow-y-auto text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                          tabIndex={0}
                          aria-label={`${article.title} genişletilmiş blok listesi`}
                        >
                          {expandedBlocks.map((block) => {
                            const blockGroup = styleGroupByKey.get(getStyleGroupKey(block.role, block.styleName));
                            const mapped = blockGroup
                              ? getMappingForStyleGroup(articleMapping, blockGroup)
                              : undefined;
                            const blockStyle = resolveBlockStyleMapping(block, mapped);
                            const paragraphStyle = blockStyle.paragraphStyleId
                              ? stylesById.get(blockStyle.paragraphStyleId)
                              : undefined;
                            const characterStyle = blockStyle.characterStyleId
                              ? stylesById.get(blockStyle.characterStyleId)
                              : undefined;
                            const styleText = blockStyle.characterStyleId
                              ? `${paragraphStyle?.name ?? 'atanmadı'} + ${characterStyle?.name ?? 'atanmadı'}`
                              : paragraphStyle?.name ?? 'atanmadı';
                            const blocked = blockIsBlocked(block);
                            return (
                              <li
                                key={block.sourceBlockId}
                                className={`flex items-center justify-between gap-2 border-t border-[#E7E2D8]/60 pt-1.5 font-mono-tabular ${
                                  blocked ? 'text-[#92400E]' : 'text-[#57534E]'
                                }`}
                              >
                                <span className="min-w-0 truncate">
                                  {block.sourceBlockId} ({block.role}
                                  {blockGroup?.hasSiblingSourceStyles
                                    ? ` · ${block.styleName || 'adsız'}`
                                    : ''}
                                  ) → {styleText}
                                </span>
                                <span className="shrink-0 font-semibold">
                                  {blocked ? 'Engelli' : 'OK'}
                                </span>
                              </li>
                            );
                          })}
                        </ol>
                        {expandedBlocks.length < blocks.length && (
                          <div className="flex items-center justify-between pt-1 text-xs">
                            <span className="font-mono-tabular text-[#625C56]">
                              {expandedBlocks.length} / {blocks.length} blok
                            </span>
                            <button
                              type="button"
                              onClick={() => loadMoreExpandedArticleBlocks(article.articleId)}
                              className="font-semibold text-[#9A3412] underline-offset-2 hover:underline"
                            >
                              Daha fazla blok göster
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              }
            )}
          </div>

          {!allTargetsDistinct && articleReadiness.length > 1 && (
            <p className="text-sm font-medium text-[#9A3412]">
              Her makaleye farklı etkin Story atanmalıdır.
            </p>
          )}

          <label className="flex cursor-pointer items-start gap-2 rounded border border-[#E7E2D8] bg-white p-3 text-sm text-[#1C1917]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
              checked={confirmed}
              onChange={(event) => void handleConfirm(event.target.checked)}
              disabled={
                !allReady ||
                !modeCountValid ||
                !overflowProducerReady ||
                !sourceIdml ||
                disabled ||
                busy ||
                digestPending
              }
            />
            <span>
              {digestPending
                ? 'Teklif özeti hazırlanıyor…'
                : 'Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını ve SHA-256 özetlerini, sıralı blokları, Story ve stil eşlemelerini inceledim; tam teklifi onaylıyorum.'}
            </span>
          </label>

          {proposalDigest && confirmed && (
            <p className="break-all rounded border border-[#E7E2D8] bg-white px-3 py-2 text-xs text-[#57534E]">
              Onaylanan teklif SHA-256: <code className="font-mono-tabular">{proposalDigest}</code>
            </p>
          )}

          <button
            type="button"
            onClick={() => void buildProposal()}
            disabled={!canCompose}
            className="flex w-full items-center justify-center gap-2 rounded bg-[#1C1917] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#292524] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Layers className="h-4 w-4" aria-hidden="true" />
            )}
            {busy
              ? 'Tek yapısal çıktı hazırlanıyor…'
              : mode === 'single'
              ? 'Tek makale taslağı oluştur'
              : 'Tek sayı çıktısı oluştur'}
          </button>

          <div role="status" aria-live="polite" aria-busy={busy} className="min-h-6 text-sm [overflow-wrap:anywhere]">
            {status === 'loading' && (
              <span className="text-[#57534E]">Tek işlem ve tek yapısal çıktı hazırlanıyor.</span>
            )}
            {status === 'refused' && (
              <span className="flex gap-2 text-[#9A3412]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}
              </span>
            )}
            {status === 'error' && (
              <span className="flex gap-2 text-[#9A3412]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}
              </span>
            )}
            {statusIsSuccess && (
              <span className="flex gap-2 text-[#15803D]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                {mode === 'single' ? 'Tek makale yapısal taslağı' : 'Sayı düzeyinde yapısal taslak'} ve QC
                tamamlandı{statusMessage ? `: ${statusMessage}` : '.'} Native InDesign durumu: doğrulanmadı.
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {statusIsSuccess && structuralDownloadUrl && (
              <a
                className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                href={structuralDownloadUrl}
                download
              >
                <Download className="h-4 w-4" />
                Tek IDML çıktısını indir
              </a>
            )}
            {statusIsSuccess && qcDownloadUrl && (
              <a
                className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                href={qcDownloadUrl}
                download
              >
                Tek QC raporunu indir
              </a>
            )}
            {statusIsSuccess && nativeDownloadUrl && (
              <a
                className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                href={nativeDownloadUrl}
                download
              >
                Native çıktı indir
              </a>
            )}
          </div>
          {statusIsSuccess && !nativeDownloadUrl && (
            <p className="text-xs text-[#625C56]">
              Native InDesign renderı: NOT TESTED. İndirilebilir dosya yaklaşık yapısal IDML taslağıdır.
            </p>
          )}
        </section>
      </div>
    </section>
  );
};

export const EditableIssueComposerPanel = React.memo(EditableIssueComposerPanelInner);
